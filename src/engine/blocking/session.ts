import { statSync } from 'node:fs'
import type { Cell, ColumnFilter } from '../../protocol'
import { buildFilterClause } from '../filters'
import { planStatements, type StatementPlan } from '../statements'
import type { ChildAnswer, ChildError, Table } from './protocol'
import { pageProjection, quoteIdent } from './projection'

/** One query's answer as the session reads it: a thin shape of an Arrow table. */
export interface QueryResult {
  columns: string[]
  types: string[]
  numRows: number
  get(row: number): Record<string, unknown>
}

/** What the session needs from the DuckDB bindings. */
export interface DuckBindings {
  instantiate(): Promise<unknown>
  open(config?: unknown): void
  getVersion(): string
  connect(): { query(sql: string): QueryResult }
}

interface StoredColumn {
  /** What the editor shows. */
  name: string
  /** What SQL must use: the name, or `dw_c<n>` after a clash. */
  internal: string
  type: string
  nullable?: string
  key?: string
  defaultValue?: string
}

interface StoredRun {
  table: string
  columns: StoredColumn[]
  rowCount: number
}

type RunAnswer = Extract<ChildAnswer, { op: 'run' }>
type PageAnswer = Extract<ChildAnswer, { op: 'page' }>

/** The stable row order every captured result is paged by. */
const ROW = '__dw_row'
const SOURCE = '__dw_source'
const PAGE = '__dw_page'
const RENAMED = 'dw_c'
/** Result tables kept per engine process; the oldest is dropped past this. */
const MAX_RESULTS = 12
const MAX_PAGE_ROWS = 10_000
const RUN_ID = /^[A-Za-z0-9_]{1,64}$/
const ZONE = /^[A-Za-z0-9_+\-/ :]{1,64}$/

export class SessionFailure extends Error implements ChildError {
  readonly kind: ChildError['kind']
  readonly hint?: string

  constructor(kind: ChildError['kind'], message: string, hint?: string) {
    super(message)
    this.name = 'SessionFailure'
    this.kind = kind
    this.hint = hint
  }
}

const badRequest = (message: string): SessionFailure => new SessionFailure('bad-request', message)

/** A SQL string literal: DuckDB reads a backslash in one as an escape, so both are doubled. */
const literal = (text: string): string => `'${text.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`

/** JSON cannot carry a bigint or a non-finite number; text can. */
const cell = (value: unknown): Cell => {
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'NaN'
    if (value === Number.POSITIVE_INFINITY) return 'Infinity'
    if (value === Number.NEGATIVE_INFINITY) return '-Infinity'
    return value
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  return JSON.stringify(value, (_key, inner) => (typeof inner === 'bigint' ? inner.toString() : inner)) ?? String(value)
}

const firstLine = (message: string): string => message.split('\n', 1)[0].trim()

/** DuckDB quotes the statement it rejected under `LINE n:` with a caret below; drop `prefix` from both. */
const withoutPrefix = (message: string, prefix: string): string => {
  const lines = message.split('\n')
  const quote = lines.findIndex((line) => /^LINE \d+: /.test(line))
  const caret = quote < 0 ? undefined : lines[quote + 1]
  if (quote < 0 || !lines[quote].includes(prefix)) return message
  lines[quote] = lines[quote].replace(prefix, '')
  if (caret !== undefined && /^\s*\^/.test(caret)) lines[quote + 1] = caret.slice(Math.min(prefix.length, caret.length - 1))
  return lines.join('\n')
}

/** One DuckDB connection in the child process: runs scripts, keeps result tables, pages them. */
export class DuckSession {
  private readonly runs = new Map<string, StoredRun>()
  private conn: { query(sql: string): QueryResult } | null = null

  constructor(
    private readonly duck: DuckBindings,
    private readonly log?: (message: string) => void
  ) {}

  async open(): Promise<{ op: 'open'; version: string }> {
    await this.duck.instantiate()
    // Left on, these casts would turn 64-bit integers and decimals into lossy doubles.
    this.duck.open({ query: { castBigIntToDouble: false, castDecimalToDouble: false, castTimestampToDate: false } })
    this.conn = this.duck.connect()
    // The wasm build's default zone is not reliable across an ICU load; every run sets its own.
    this.query(`SET TimeZone = 'UTC'`)
    // Make the advertised built-in limits explicit rather than relying on wasm defaults.
    this.query(`SET memory_limit = '3GiB'`)
    this.query('SET threads = 1')
    // Load the reader extensions now. Both are bundled in the wasm module, so `LOAD` needs no
    // network, and each pays a one-time initialisation: parquet ~170 ms on the first read of a
    // Parquet file, json ~100 ms on the first TO_JSON() (every page projects rows through it).
    // Paying them at startup keeps a fresh tab's first query and first page fast. A build that
    // lacks one still works: the statement that needs it loads it on demand and reports any error.
    for (const extension of ['parquet', 'json']) {
      try {
        this.query(`LOAD ${extension}`)
      } catch (error) {
        this.log?.(`could not preload the ${extension} extension: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return { op: 'open', version: this.duck.getVersion() }
  }

  private query(sql: string): QueryResult {
    if (!this.conn) throw new SessionFailure('engine', 'The query engine is not open.')
    try {
      return this.conn.query(sql)
    } catch (error) {
      throw this.failure(error)
    }
  }

  /** DuckDB's own message, with its kind, or the failure that was already classified. */
  private failure(error: unknown, quotedWithout: string = ''): SessionFailure {
    if (error instanceof SessionFailure) {
      if (!quotedWithout) return error
      return new SessionFailure(error.kind, withoutPrefix(error.message, quotedWithout), error.hint)
    }
    let message = String((error as Error)?.message ?? error).trim().slice(0, 4000)
    if (quotedWithout) message = withoutPrefix(message, quotedWithout)
    if (/out of memory/i.test(message)) {
      return new SessionFailure(
        'memory',
        message,
        'The built-in engine ran out of memory (about 3 GiB, single-threaded, no spill to disk). Narrow the query, or configure the DuckDB CLI in settings and switch the engine to it.'
      )
    }
    return new SessionFailure('sql', message)
  }

  private count(sql: string): number {
    const result = this.query(sql)
    return Number(result.get(0).n)
  }

  /** `PRAGMA table_info`: internal names, DuckDB types, nullability and defaults, the row number skipped. */
  private tableInfo(table: string): StoredColumn[] {
    const result = this.query(`PRAGMA table_info(${literal(table)})`)
    const columns: StoredColumn[] = []
    for (let at = 0; at < result.numRows; at++) {
      const row = result.get(at)
      const name = String(row.name)
      if (name === ROW) continue
      const notnull = row.notnull
      const nullable = notnull === true || notnull === 1 ? 'NO' : 'YES'
      const dflt = row.dflt_value === null || row.dflt_value === undefined ? undefined : String(row.dflt_value)
      const key = row.pk === true || row.pk === 1 ? 'PK' : undefined
      columns.push({
        name,
        internal: name,
        type: String(row.type),
        nullable,
        ...(key ? { key } : {}),
        ...(dflt !== undefined ? { defaultValue: dflt } : {})
      })
    }
    return columns
  }

  /** Binds a query without running it: its columns, or the error in the query itself. */
  private described(sql: string): { name: string; type: string; nullable?: string; key?: string; defaultValue?: string }[] {
    let result: QueryResult
    try {
      result = this.query(`DESCRIBE ${sql}`)
    } catch (error) {
      // The error quotes `DESCRIBE <query>`; the editor shows the query alone.
      throw this.failure(error, 'DESCRIBE ')
    }
    const columns: { name: string; type: string; nullable?: string; key?: string; defaultValue?: string }[] = []
    for (let at = 0; at < result.numRows; at++) {
      const row = result.get(at)
      const nullable = row.null === null || row.null === undefined ? undefined : String(row.null)
      const key = row.key === null || row.key === undefined || String(row.key) === '' ? undefined : String(row.key)
      const defaultValue = row.default === null || row.default === undefined || String(row.default) === '' ? undefined : String(row.default)
      columns.push({
        name: String(row.column_name),
        type: String(row.column_type),
        ...(nullable ? { nullable } : {}),
        ...(key ? { key } : {}),
        ...(defaultValue ? { defaultValue } : {})
      })
    }
    return columns
  }

  run(input: { runId: string; sql: string; autoLimit: number | null; safetyLimit?: number | null; offset?: number; timeZone: string; dateTimeFormat: string }): Promise<RunAnswer> {
    return Promise.resolve().then(() => {
      const runId = input.runId
      if (!RUN_ID.test(runId)) throw badRequest('Not a usable run id.')
      if (!ZONE.test(input.timeZone)) throw badRequest('Not a usable time zone.')
      const plan = planStatements(input.sql, { autoLimit: input.autoLimit, safetyLimit: input.safetyLimit, offset: input.offset })
      if (plan.empty) throw badRequest('Nothing to run: type a SQL statement first.')
      const started = Date.now()
      this.query(`SET TimeZone = ${literal(input.timeZone)}`)
      for (const statement of plan.pre) this.query(statement)
      if (plan.finalKind === 'exec') {
        this.query(plan.sql)
        return { op: 'run', rowCount: 0, columnCount: 0, columns: [], types: [], statements: 'executed', truncated: false, limitKind: 'none', elapsedMs: Date.now() - started }
      }
      const outcome = this.capture(runId, plan)
      if ('executed' in outcome) {
        return { op: 'run', rowCount: 0, columnCount: 0, columns: [], types: [], statements: 'executed', truncated: false, limitKind: 'none', elapsedMs: Date.now() - started }
      }
      const { stored, truncated } = outcome
      return {
        op: 'run',
        rowCount: stored.rowCount,
        columnCount: stored.columns.length,
        columns: stored.columns.map((column) => column.name),
        types: stored.columns.map((column) => column.type),
        statements: 'captured',
        truncated,
        ...(plan.appliedLimit !== undefined ? { appliedLimit: plan.appliedLimit } : {}),
        ...(plan.appliedOffset !== undefined ? { appliedOffset: plan.appliedOffset } : {}),
        limitKind: plan.limitKind,
        elapsedMs: Date.now() - started
      }
    })
  }

  /** Puts the query's rows in a numbered table so pages come back in a stable order, which is
   *  the order the query itself asked for. Uses `plan.probeSql` (+1 row) when limited so truncation
   *  is detected accurately without a separate full-table scan.
   *
   *  The numbering wraps the query in ONE CREATE TABLE ... AS, so the rows are copied once
   *  instead of twice (through an unnumbered staging table first). DuckDB keeps the query's own
   *  ORDER BY as the inner sort (measured with 1.4.3: top-N and multi-key ORDER BY both keep
   *  their order this way), and a repeated column name is renamed by DuckDB to `a_1`, `a_2`. */
  private capture(runId: string, plan: StatementPlan & { empty: false }): { stored: StoredRun; truncated: boolean } | { executed: true } {
    if (plan.finalKind !== 'query') throw badRequest('Not a query.')
    const table = `dw_${runId}`
    const captureSql = plan.limited ? plan.probeSql : plan.sql
    const numbered = (list: string, from: string): string => `CREATE TEMP TABLE ${table} AS SELECT row_number() OVER () AS "${ROW}", ${list} FROM ${from}`
    const wrapped = `(${captureSql}) AS "${SOURCE}"`

    let renamed: { name: string; type: string; nullable?: string; key?: string; defaultValue?: string }[] | null = null
    try {
      this.query(numbered('*', wrapped))
    } catch (error) {
      const message = String((error as Error).message)
      if (/out of memory/i.test(message)) throw error
      // The statement may be what DuckDB rejected. Binding the query on its own tells: if that
      // fails, the error is the query's own and points at the query text, not at the wrapper.
      const own = this.described(plan.sql)
      if (/duplicate column/i.test(message)) {
        // DuckDB renames the copies itself when asked, but a sort is lost this way: report the
        // names it gives, in the order the wrapped query produced them.
        renamed = own
        this.query(numbered(`COLUMNS(*) AS (c -> '${RENAMED}' || c.index)`, wrapped))
      } else if (/syntax error|parser error/i.test(message)) {
        // Not a statement a table can be created from as written (SHOW, DESCRIBE, PRAGMA): try
        // selecting from it instead, then fall back to running it for its effect.
        try {
          this.query(numbered('*', wrapped))
        } catch (wrapping) {
          if (!/syntax error|parser error/i.test(String((wrapping as Error).message))) throw wrapping
          // DuckDB cannot capture this statement shape at all: run it for its effect and say so.
          this.query(plan.sql)
          return { executed: true }
        }
      } else {
        throw error
      }
    }

    const columns = this.tableInfo(table)
    let rawCount = this.count(`SELECT CAST(count(*) AS DOUBLE) AS n FROM ${table}`)
    let truncated = false
    if (plan.limited && plan.appliedLimit !== undefined && rawCount > plan.appliedLimit) {
      truncated = true
      this.query(`DELETE FROM ${table} WHERE "${ROW}" > ${plan.appliedLimit}`)
      rawCount = plan.appliedLimit
    }

    const stored: StoredRun = {
      table,
      columns: renamed
        ? columns.map((column, at) => ({
            ...column,
            name: renamed?.[at]?.name ?? column.internal,
            ...(renamed?.[at]?.nullable ? { nullable: renamed[at].nullable } : {}),
            ...(renamed?.[at]?.key ? { key: renamed[at].key } : {}),
            ...(renamed?.[at]?.defaultValue ? { defaultValue: renamed[at].defaultValue } : {})
          }))
        : columns,
      rowCount: rawCount
    }
    if (stored.columns.length === 0) {
      this.query(`DROP TABLE IF EXISTS ${table}`)
      throw new SessionFailure('bad-request', 'The statement returned no columns.')
    }
    this.runs.set(runId, stored)
    while (this.runs.size > MAX_RESULTS) {
      const oldest = this.runs.keys().next().value
      if (oldest === undefined) break
      this.forget(oldest)
    }
    return { stored, truncated }
  }

  /** Sorts by the column's name as the editor shows it; the table may store it under another. */
  private orderClause(sort: { column: string; direction: 'asc' | 'desc' }[] | undefined, stored: StoredRun): string {
    // ASC is spelled out: left off, DuckDB takes `default_order`, and a script that set it would
    // silently turn every page, and every export, upside down.
    const order = [`"${ROW}" ASC`]
    for (const { column, direction } of sort ?? []) {
      const known = stored.columns.find((candidate) => candidate.name === column) ?? stored.columns.find((candidate) => candidate.internal === column)
      if (!known) throw badRequest(`Cannot sort by unknown column ${column}.`)
      if (direction !== 'asc' && direction !== 'desc') throw badRequest('A sort direction is asc or desc.')
      order.unshift(`${quoteIdent(known.internal)} ${direction.toUpperCase()}`)
    }
    return `ORDER BY ${order.join(', ')}`
  }

  page(input: {
    runId: string
    offset: number
    limit: number
    budgetBytes: number
    dateTimeFormat: string
    sort?: { column: string; direction: 'asc' | 'desc' }[]
    search?: string
    filters?: ColumnFilter[]
  }): Promise<PageAnswer> {
    return Promise.resolve().then(() => this.pageNow(input))
  }

  private pageNow(input: {
    runId: string
    offset: number
    limit: number
    budgetBytes: number
    dateTimeFormat: string
    sort?: { column: string; direction: 'asc' | 'desc' }[]
    search?: string
    filters?: ColumnFilter[]
  }): PageAnswer {
    const stored = this.runs.get(input.runId)
    if (!stored) throw badRequest(`unknown run ${input.runId}`)
    if (!Number.isInteger(input.offset) || input.offset < 0) throw badRequest('A page offset is a whole number, 0 or more.')
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > MAX_PAGE_ROWS) {
      throw badRequest(`A page holds 1 to ${MAX_PAGE_ROWS} rows.`)
    }
    const order = this.orderClause(input.sort, stored)
    let where = ''
    try {
      where = buildFilterClause({
        columns: stored.columns.map((c) => c.name),
        types: stored.columns.map((c) => c.type),
        search: input.search,
        filters: input.filters,
        dialect: 'duckdb',
        reference: (_name, at) => quoteIdent(stored.columns[at].internal)
      })
    } catch (error) {
      throw badRequest(error instanceof Error ? error.message : String(error))
    }
    const list = pageProjection(stored.columns.map((column) => ({ name: column.internal, type: column.type })), {
      dateTimeFormat: input.dateTimeFormat
    })
    const rowCount = where !== '' ? this.count(`SELECT CAST(count(*) AS DOUBLE) AS n FROM ${stored.table} ${where}`) : stored.rowCount
    // Order and filter on the stored columns in a subquery. In one SELECT, `ORDER BY "id"` would
    // resolve to the output column aliased "id", which holds text, and sort "99" after "249".
    const result = this.query(
      `SELECT CAST("${ROW}" AS INTEGER) AS "${ROW}", ${list.join(', ')} FROM (SELECT * FROM ${stored.table} ${where} ${order} LIMIT ${input.limit} OFFSET ${input.offset}) AS "${PAGE}"`
    )
    const names = [ROW, ...stored.columns.map((column) => column.internal)]
    const rows: Cell[][] = []
    let bytes = 0
    for (let at = 0; at < result.numRows; at++) {
      const row = result.get(at)
      const cells = names.map((name) => cell(row[name]))
      const size = JSON.stringify(cells).length + 1
      // Always answer at least one row, however wide, so the editor has something to show.
      if (rows.length > 0 && bytes + size > input.budgetBytes) break
      bytes += size
      rows.push(cells)
    }
    return {
      op: 'page',
      columns: stored.columns.map((column) => column.name),
      types: stored.columns.map((column) => column.type),
      rows,
      rowCount,
      returned: rows.length,
      shortened: rows.length < result.numRows
    }
  }

  describe(runId: string): Promise<Extract<ChildAnswer, { op: 'describe' }>> {
    return Promise.resolve().then(() => {
      const stored = this.runs.get(runId)
      if (!stored) throw badRequest(`unknown run ${runId}`)
      return {
        op: 'describe',
        columns: stored.columns.map(({ name, type, nullable, key, defaultValue }) => ({
          name,
          type,
          ...(nullable ? { nullable } : {}),
          ...(key ? { key } : {}),
          ...(defaultValue !== undefined ? { defaultValue } : {})
        }))
      }
    })
  }

  /** Lightweight per-column summary statistics over the stored (already capped) result table. */
  summarize(runId: string): Promise<Extract<ChildAnswer, { op: 'summarize' }>> {
    return Promise.resolve().then(() => {
      const stored = this.runs.get(runId)
      if (!stored) throw badRequest(`unknown run ${runId}`)
      const columns = stored.columns.map((column) =>
        column.internal === column.name ? quoteIdent(column.internal) : `${quoteIdent(column.internal)} AS ${quoteIdent(column.name)}`
      )
      const table = this.table('Summary Statistics', `SUMMARIZE SELECT ${columns.join(', ')} FROM ${stored.table}`, 5000)
      return { op: 'summarize' as const, table }
    })
  }

  /** The shape of a data file, and for a Parquet/DuckDB file what its lightweight metadata records. */
  inspect(file: string): Promise<Extract<ChildAnswer, { op: 'inspect' }>> {
    return Promise.resolve().then(() => {
      const path = literal(file)
      if (/\.(duckdb|ddb)$/i.test(file)) {
        const alias = '__dw_inspect_db'
        try {
          this.query(`ATTACH ${path} AS "${alias}" (READ_ONLY)`)
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error)
          throw new SessionFailure(
            'engine',
            `Cannot open DuckDB database file ${file} directly in the built-in WASM engine: ${msg}`,
            'Set the local DuckDB CLI path in plugin settings and switch the engine to DuckDB CLI (or query on an SSH remote host) to inspect and query .duckdb files in full.'
          )
        }
        try {
          const schema = this.table(
            'Columns',
            `SELECT table_schema, table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_catalog = '${alias}' ORDER BY table_schema, table_name, ordinal_position`,
            5000
          )
          const metadata = [
            this.table(
              'Tables',
              `SELECT schema_name, table_name, estimated_size, column_count FROM duckdb_tables() WHERE database_name = '${alias}' ORDER BY schema_name, table_name`,
              500
            )
          ]
          return { op: 'inspect' as const, schema, metadata }
        } finally {
          try {
            this.query(`DETACH "${alias}"`)
          } catch {
            // ignore detach cleanup error
          }
        }
      }
      const source = /\.avro$/i.test(file)
        ? `read_avro(${path})`
        : /\.(json|ndjson|jsonl)$/i.test(file)
          ? `read_json_auto(${path})`
          : /\.(csv|tsv)$/i.test(file)
            ? `read_csv_auto(${path})`
            : path
      const schema = this.table('Columns', `DESCRIBE SELECT * FROM ${source}`, 5000)
      const metadata: Table[] = []
      if (/\.(parquet|parq|pq)$/i.test(file)) {
        metadata.push(this.table('Parquet file', `SELECT * FROM parquet_file_metadata(${path})`, 20))
        metadata.push(this.table('Row groups', `SELECT * FROM parquet_metadata(${path})`, 200))
        metadata.push(this.table('Key-value metadata', `SELECT * FROM parquet_kv_metadata(${path})`, 50))
        metadata.push(this.table('Schema (physical)', `SELECT * FROM parquet_schema(${path})`, 200))
      }
      return { op: 'inspect' as const, schema, metadata }
    })
  }

  /** One inspection query as a table of text, with at most `limit` rows. */
  private table(title: string, sql: string, limit: number): Table {
    const result = this.query(sql)
    const columns = result.columns
    const rows: Cell[][] = []
    // The metadata functions may name a column twice; read by position so nothing is lost.
    for (let at = 0; at < result.numRows && rows.length < limit; at++) {
      const row = result.get(at)
      rows.push(columns.map((name) => cell(row[name])))
    }
    const more = result.numRows > rows.length ? result.numRows - rows.length : undefined
    return more === undefined ? { title, columns, rows } : { title, columns, rows, more }
  }

  /** Writes a finished run's whole result to a file, in the order the pages show it, with the
   *  types it was captured with: only pages are cast to text. `json` is one object per line. */
  exportRun(input: { runId: string; path: string; format: string }): Promise<Extract<ChildAnswer, { op: 'export' }>> {
    return Promise.resolve().then(() => {
      const stored = this.runs.get(input.runId)
      if (!stored) throw badRequest(`unknown run ${input.runId}`)
      if (input.format !== 'csv' && input.format !== 'parquet' && input.format !== 'json') throw badRequest('A result can be exported as csv, parquet or json.')
      if (!input.path) throw badRequest('An export needs a file to write to.')
      const columns = stored.columns.map((column) => quoteIdent(column.internal)).join(', ')
      const options = input.format === 'csv' ? ', HEADER true' : ''
      // ASC spelled out, as in `orderClause`: `default_order` must not turn the file around.
      this.query(`COPY (SELECT ${columns} FROM ${stored.table} ORDER BY "${ROW}" ASC) TO ${literal(input.path)} (FORMAT ${input.format}${options})`)
      return { op: 'export', bytes: statSync(input.path).size }
    })
  }

  /** Forgets a result and drops its table now; the eviction loop depends on that being synchronous. */
  private forget(runId: string): void {
    const stored = this.runs.get(runId)
    if (!stored) return
    this.runs.delete(runId)
    try {
      this.query(`DROP TABLE IF EXISTS ${stored.table}`)
    } catch (error) {
      this.log?.(`could not drop ${stored.table}: ${firstLine(String((error as Error).message))}`)
    }
  }

  release(runId: string): Promise<void> {
    return Promise.resolve().then(() => this.forget(runId))
  }
}
