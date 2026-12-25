// The DuckDB CLI engine: runs the query with the duckdb executable the person pointed at, so it
// gets every thread, all the memory the machine has, and extensions such as Avro. Nothing is
// downloaded, and without a configured path there is no CLI engine.
//
// The CLI prints text, so a page is read by running the query again inside a LIMIT/OFFSET wrapper,
// which keeps the worker's memory flat however large the result is and lets sorting and searching
// happen where the data is. The text is JSON of one object per row, not CSV, for four measured
// reasons: CSV prints NULL and the text NULL as the same `NULL` (with 2.0.1 the `.nullvalue`
// setting is the only way to tell, and that then hides an empty string); a `,` or a line break in
// a value needs quoting the reader has to undo; a wide integer or a decimal would be rounded the
// moment JSON.parse saw a number; and a result may name a column twice, which an object key
// cannot. So each value is projected the way the built-in engine projects it (wide numbers and
// dates as text, nesting as its own JSON) and keyed by position, and `#n` reads a column by where
// it is rather than by what it is called.
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { Cell } from '../../protocol'
import {
  EngineError,
  type ColumnMeta,
  type ExportTarget,
  type InspectTable,
  type PageData,
  type PageQuery,
  type RunOutcome,
  type RunSpec,
  type SqlEngine
} from '../types'
import { pageProjection } from '../blocking/projection'
import { buildFilterClause } from '../filters'
import { planStatements } from '../statements'

export interface CliEngineOptions {
  /** The duckdb executable; taken as given, never looked up in a package manager. */
  cliPath: string
  /** How long one statement may take. */
  timeoutMs?: number
  log?: (message: string) => void
}

/** A line of CSV split the way DuckDB writes it: commas outside quotes, doubled quotes inside. */
export function splitCsvLine(line: string): string[] {
  const cells: string[] = []
  let cell = ''
  let quoted = false
  for (let at = 0; at < line.length; at++) {
    const character = line[at]
    if (quoted) {
      if (character === '"') {
        if (line[at + 1] === '"') {
          cell += '"'
          at++
        } else {
          quoted = false
        }
      } else {
        cell += character
      }
      continue
    }
    if (character === '"' && cell === '') quoted = true
    else if (character === ',') {
      cells.push(cell)
      cell = ''
    } else cell += character
  }
  cells.push(cell)
  return cells
}

/** What the CLI printed with its header on: the names, then one row per line. Empty cells are
 *  DuckDB's NULL, which it writes as nothing. */
export function parseCsv(text: string): { columns: string[]; rows: string[][] } {
  const lines = text.split(/\r?\n/)
  // The last newline leaves an empty string; a line is a row, so only the trailing one is dropped.
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  if (lines.length === 0) return { columns: [], rows: [] }
  return { columns: splitCsvLine(lines[0]), rows: lines.slice(1).map(splitCsvLine) }
}

/** Turns the bare `NaN`, `Infinity` and `-Infinity` DuckDB writes into quoted text, so that an
 *  answer is JSON a parser accepts. Only text outside a string is touched, and only a whole word:
 *  `NaN` inside a value is the person's own text and stays as it is. */
export function quoteNonFinite(json: string): string {
  let out = ''
  let quoted = false
  for (let at = 0; at < json.length; at++) {
    const character = json[at]
    if (quoted) {
      out += character
      if (character === '\\') {
        // A JSON string's own escape: the character after it is its text, whatever it is.
        out += json[at + 1] ?? ''
        at++
      } else if (character === '"') quoted = false
      continue
    }
    if (character === '"') {
      quoted = true
      out += character
      continue
    }
    const bare = /^(-?Infinity|NaN)/.exec(json.slice(at))
    // A number's own token ends where another digit, dot or word character begins.
    if (bare !== null && !/[A-Za-z0-9_.]/.test(json[at - 1] ?? '')) {
      out += `"${bare[1]}"`
      at += bare[1].length - 1
      continue
    }
    out += character
  }
  return out
}

/** One row of a result: what the CLI wrote for it, read back. A line that is not JSON is skipped
 *  rather than guessed at, since a page is re-read on the next ask. */
export function parseRows(text: string): { row: unknown[]; keys: string[] }[] {
  const rows: { row: unknown[]; keys: string[] }[] = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === '' || !trimmed.startsWith('{')) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(quoteNonFinite(trimmed))
    } catch {
      continue
    }
    if (parsed === null || typeof parsed !== 'object') continue
    const entries = Object.entries(parsed as Record<string, unknown>).sort(([left], [right]) => Number(left.slice(1)) - Number(right.slice(1)))
    rows.push({ keys: entries.map(([key]) => key), row: entries.map(([, value]) => value) })
  }
  return rows
}

/** A cell as the editor takes it: DuckDB's text stays text, a JSON null is NULL, and a bare
 *  `NaN` that survived is text like the built-in engine's. */
export function cellOf(value: unknown): Cell {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value)
  // A nested value is handed on as its JSON text, which is how the built-in engine sends it too.
  return JSON.stringify(value) ?? String(value)
}

/** A projection of `n` columns keyed by position, read back as one object per row. */
export const rowObjectOf = (expressions: string[]): string =>
  `CAST(TO_JSON({${expressions.map((sql, at) => `'c${String(at)}': ${sql}`).join(', ')}}) AS VARCHAR) AS "__dw_row"`

/** `DESCRIBE <query>`, its name, type, nullability, key, and default read by position. */
export function describeRow(search: string): string {
  return `SELECT ${rowObjectOf(['#1', '#2', '#3', '#4', '#5'])} FROM (DESCRIBE ${search}) AS "__dw_described"`
}

/** Cuts a list of rows to fit `budgetBytes` of JSON, always keeping at least one row. */
export function trimRowsToBudget(rows: Cell[][], budgetBytes: number): { rows: Cell[][]; cut: boolean } {
  if (!Number.isFinite(budgetBytes) || budgetBytes <= 0 || rows.length <= 1) return { rows, cut: false }
  const kept: Cell[][] = []
  let bytes = 0
  for (const cells of rows) {
    const size = JSON.stringify(cells).length + 1
    if (kept.length > 0 && bytes + size > budgetBytes) return { rows: kept, cut: true }
    bytes += size
    kept.push(cells)
  }
  return { rows: kept, cut: false }
}

/** Reader expression for a data file path in DuckDB SQL. */
export function inspectSourceSql(file: string): string {
  const path = literal(file)
  if (/\.avro$/i.test(file)) return `read_avro(${path})`
  if (/\.(json|ndjson|jsonl)$/i.test(file)) return `read_json_auto(${path})`
  if (/\.(csv|tsv)$/i.test(file)) return `read_csv_auto(${path})`
  return path
}

/** How many rows the query has, read as one row. */
export function countRow(search: string, where = ''): string {
  return `SELECT ${rowObjectOf(['#1'])} FROM (SELECT count(*) FROM (${search}) AS "__dw_counted" ${where}) AS "__dw_count"`
}

/** One page of a stored query: its columns projected exactly as the built-in engine projects them,
 *  filtered and sorted by position, then cut to the page. */
export function pageRow(stored: { query: string; columns: string[]; types: string[] }, where: string, order: string, limit: string, offset: string): string {
  const expressions = pageProjection(
    stored.columns.map((name, at) => ({ name, type: stored.types[at] })),
    {
      // `#1`, `#2`, — a result may name a column twice, and a name cannot tell the two apart.
      reference: (_name, at) => `#${String(at + 1)}`,
      // Read by position, so nothing needs a name; a repeated one would only rename itself.
      alias: () => null
    }
  )
  return `SELECT ${rowObjectOf(expressions)} FROM (SELECT * FROM (${stored.query}) AS "__dw_source" ${where} ${order} LIMIT ${limit} OFFSET ${offset}) AS "__dw_page"`
}


const literal = (text: string): string => `'${text.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`
/** Cap stdout from one CLI script so a runaway result cannot grow the worker's memory without bound. */
const MAX_CLI_OUT_BYTES = 16 * 1024 * 1024
const ident = (name: string): string => `"${name.replace(/"/g, '""')}"`

/**
 * True for a wrapper script Node cannot start by itself. On Windows a `.cmd` or `.bat` is not an
 * executable and `spawn` refuses it (EINVAL), so it goes through the shell with every argument
 * quoted; anything else, on any platform, is started directly with its arguments as they are.
 */
export function needsShell(cliPath: string): boolean {
  return /\.(cmd|bat)$/i.test(cliPath)
}

interface Stored {
  /** The statements before the query, and the query itself, ready to run again per page. */
  prefix: string
  query: string
  columns: string[]
  types: string[]
  meta: ColumnMeta[]
  rowCount: number
}

/** The statements that ask the CLI for one row per line as JSON, with no header line. */
export const ROWS_MODE = ['.mode list', '.header off'].join('\n')

/** A row object keyed by position: `#1` is the first column whatever it is called. */
export interface RowShape {
  /** How many columns the query has, which decides the keys of its rows. */
  width: number
}

interface Process {
  child: ChildProcess
  stop: (error: EngineError) => void
}

/** One DuckDB CLI process per statement, run in the folder the query was asked in. */
export class CliEngine implements SqlEngine {
  readonly name = 'cli'
  private readonly cliPath: string
  private readonly timeoutMs: number
  private readonly log?: (message: string) => void
  private readonly runs = new Map<string, Stored>()
  private readonly owners = new Map<string, Stored>()
  private readonly live = new Map<string, Process>()
  /** The folder each owner's query ran in, for the pages that run again there. */
  private readonly folders = new Map<string, string>()
  /** Where the scripts handed to the CLI are written; they go as soon as they have run. */
  private readonly scripts: string
  private asked = 0

  constructor(options: CliEngineOptions) {
    this.cliPath = options.cliPath
    this.timeoutMs = options.timeoutMs ?? 180_000
    this.log = options.log
    this.scripts = path.join(tmpdir(), 'data-workbench-cli')
  }

  /** True when the configured executable is there; nothing is started to find out. */
  available(): boolean {
    try {
      return existsSync(this.cliPath)
    } catch {
      return false
    }
  }

  warm(): Promise<void> {
    // The CLI is a batch tool: a process per statement is already the cheap path.
    return Promise.resolve()
  }

  /** Runs one script and answers what it printed. `key` says which process a cancel stops.
   *  The script travels in a file, not on the command line: a script is multi-line, and a `.cmd`
   *  wrapper loses everything after the first line of an argument. */
  private async ask(key: string, cwd: string, script: string): Promise<string> {
    await mkdir(this.scripts, { recursive: true })
    const file = path.join(this.scripts, `${key.replace(/[^\w-]/g, '_')}-${++this.asked}.sql`)
    await writeFile(file, script, 'utf8')
    try {
      return await this.executeFile(file, key, cwd)
    } finally {
      await rm(file, { force: true }).catch(() => undefined)
    }
  }

  private executeFile(file: string, key: string, cwd: string): Promise<string> {
    return new Promise((resolve, reject) => {
      if (!this.available()) {
        reject(new EngineError('engine', `The DuckDB CLI is not at ${this.cliPath}. Set its path in the plugin's settings, or switch the engine back to Built-in.`))
        return
      }
      // Node refuses to start a .cmd or .bat directly on Windows; those go through cmd.exe with
      // every argument quoted explicitly (no `shell: true`, whose implicit concatenation warns and
      // is harder to reason about). The file path holds no newlines or quotes.
      const batch = needsShell(this.cliPath)
      // No `-csv`: every answer is read as JSON of one object per row, which is the only shape that
      // keeps a NULL apart from the text NULL and a wide number apart from a rounded double.
      const args = ['-batch', '-f', file]
      const quoted = (text: string): string => `"${text.replace(/"/g, '""')}"`
      const child = batch
        ? spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted(this.cliPath)} ${args.map(quoted).join(' ')}"`], {
            cwd,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsVerbatimArguments: true
          })
        : spawn(this.cliPath, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      let out = ''
      let outBytes = 0
      let err = ''
      let settled = false
      const stop = (error: EngineError): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        child.kill()
        reject(error)
      }
      const timer = setTimeout(() => stop(new EngineError('timeout', `The DuckDB CLI did not finish within ${Math.round(this.timeoutMs / 1000)} s.`)), this.timeoutMs)
      timer.unref?.()
      this.live.set(key, { child, stop })
      child.stdout?.on('data', (chunk: Buffer) => {
        if (outBytes + chunk.length > MAX_CLI_OUT_BYTES) {
          stop(new EngineError('engine', `The DuckDB CLI produced more than ${MAX_CLI_OUT_BYTES} bytes of output. Narrow the query or export the result instead.`))
          return
        }
        outBytes += chunk.length
        out += chunk.toString('utf8')
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        // DuckDB writes errors and notices alike here; only the end can be read.
        err = `${err}${chunk.toString('utf8')}`.slice(-4096)
      })
      child.on('error', (error) => {
        this.live.delete(key)
        stop(new EngineError('engine', `The DuckDB CLI could not be started: ${error.message}`))
      })
      child.on('close', (code) => {
        if (this.live.get(key)?.child === child) this.live.delete(key)
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (code === 0) {
          resolve(out)
          return
        }
        const message = err.trim() || `The DuckDB CLI stopped with exit code ${String(code)}.`
        reject(new EngineError(/out of memory/i.test(message) ? 'memory' : 'sql', message.split('\n').slice(-8).join('\n')))
      })
    })
  }

  async run(spec: RunSpec): Promise<RunOutcome> {
    const started = Date.now()
    this.folders.set(spec.owner, spec.cwd)
    const plan = planStatements(spec.sql, { autoLimit: spec.autoLimit, safetyLimit: spec.safetyLimit, offset: spec.offset })
    if (plan.empty) throw new EngineError('bad-request', 'Nothing to run: type a SQL statement first.')
    const prefix = [
      ...plan.pre.map((statement) => `${statement};`),
      // The zone is set for this process only, as in the built-in engine.
      `SET TimeZone = ${literal(spec.timeZone)};`
    ].join('\n')
    if (plan.finalKind === 'exec') {
      await this.ask(spec.owner, spec.cwd, `${prefix}\n${plan.sql};`)
      return { rowCount: 0, columnCount: 0, columns: [], types: [], statements: 'executed', truncated: false, limitKind: 'none', elapsedMs: Date.now() - started }
    }
    // Run `DESCRIBE` and `count(*)` in ONE CLI process separated by a sentinel so a single query
    // only pays one process spawn on Windows instead of two.
    const countTarget = plan.limited ? plan.probeSql : plan.sql
    const SEP = '__DW_RUN_SEP__'
    const combined = await this.ask(
      spec.owner,
      spec.cwd,
      `${prefix}\n${ROWS_MODE}\n${describeRow(plan.sql)};\nSELECT '${SEP}';\n${countRow(countTarget)};`
    )
    const splitAt = combined.indexOf(SEP)
    const descPart = splitAt >= 0 ? combined.slice(0, splitAt) : combined
    const countPart = splitAt >= 0 ? combined.slice(splitAt + SEP.length) : ''
    const described = parseRows(descPart)
    if (described.length === 0) throw new EngineError('sql', 'The query returned no columns.')
    const meta: ColumnMeta[] = described.map(({ row }) => {
      const nullable = row[2] === null || row[2] === undefined ? undefined : String(row[2])
      const key = row[3] === null || row[3] === undefined || String(row[3]) === '' ? undefined : String(row[3])
      const defaultValue = row[4] === null || row[4] === undefined || String(row[4]) === '' ? undefined : String(row[4])
      return {
        name: String(row[0] ?? ''),
        type: String(row[1] ?? 'VARCHAR'),
        ...(nullable ? { nullable } : {}),
        ...(key ? { key } : {}),
        ...(defaultValue !== undefined ? { defaultValue } : {})
      }
    })
    const columns = meta.map((c) => c.name)
    const types = meta.map((c) => c.type)
    const counted = parseRows(countPart)
    const rawCount = Number(counted[0]?.row[0] ?? 0)
    const truncated = plan.limited && plan.appliedLimit !== undefined && rawCount > plan.appliedLimit
    const rowCount = truncated && plan.appliedLimit !== undefined ? plan.appliedLimit : rawCount
    const stored: Stored = { prefix, query: plan.sql, columns, types, meta, rowCount }
    this.runs.set(spec.runId, stored)
    this.owners.set(spec.owner, stored)
    const result: RunOutcome = {
      rowCount,
      columnCount: columns.length,
      columns,
      types,
      statements: 'captured',
      truncated,
      ...(plan.appliedLimit !== undefined ? { appliedLimit: plan.appliedLimit } : {}),
      ...(plan.appliedOffset !== undefined ? { appliedOffset: plan.appliedOffset } : {}),
      limitKind: plan.limitKind,
      elapsedMs: Date.now() - started
    }
    return result
  }

  /** One page of a stored query, filtered and sorted by DuckDB itself. */
  async page(query: PageQuery): Promise<PageData> {
    const stored = this.runs.get(query.runId)
    if (!stored) throw new EngineError('unknown-run', 'This result is no longer available. Run the query again.')
    // A search and a sort name a column as the editor shows it; DuckDB is asked for its position.
    const positionOf = (name: string): number => {
      const at = stored.columns.indexOf(name)
      if (at < 0) throw new EngineError('bad-request', `Cannot sort by unknown column ${name}.`)
      return at + 1
    }
    const where = buildFilterClause({
      columns: stored.columns,
      types: stored.types,
      search: query.search,
      filters: query.filters,
      dialect: 'duckdb',
      reference: (_name, at) => `#${String(at + 1)}`
    })
    const order = query.sort?.length
      ? `ORDER BY ${query.sort.map((spec) => `#${String(positionOf(spec.column))} ${spec.direction === 'desc' ? 'DESC' : 'ASC'}`).join(', ')}`
      : ''
    const folder = this.folderOf(query.owner)
    // The page and the count travel in one script: the CLI is a process per script, so asking for
    // both together costs one start instead of two.
    const sql = [
      stored.prefix,
      ROWS_MODE,
      `${pageRow(stored, where, order, String(query.limit), String(query.offset))};`,
      `${countRow(stored.query, where)};`
    ].join('\n')
    const printed = parseRows(await this.ask(query.owner, folder, sql))
    // The count comes last, so the page is every row the script printed but that one.
    const counted = printed.length > 0 ? Number(printed[printed.length - 1].row[0] ?? 0) : 0
    const pageRows = printed.slice(0, -1)
    const allRows: PageData['rows'] = pageRows.map(({ row }, at) => [query.offset + at + 1, ...row.map(cellOf)])
    const trimmed = trimRowsToBudget(allRows, query.budgetBytes)
    const rowCount = where !== '' ? counted : stored.rowCount
    return {
      columns: stored.columns,
      types: stored.types,
      rows: trimmed.rows,
      rowCount,
      returned: trimmed.rows.length,
      shortened: trimmed.cut || (trimmed.rows.length < query.limit && query.offset + trimmed.rows.length < rowCount)
    }
  }

  private folderOf(owner: string): string {
    return this.folders.get(owner) ?? process.cwd()
  }

  describe(_owner: string, runId: string): Promise<ColumnMeta[]> {
    return Promise.resolve().then(() => {
      const stored = this.runs.get(runId)
      if (!stored) throw new EngineError('unknown-run', 'This result is no longer available. Run the query again.')
      return stored.meta
    })
  }

  async summarize(owner: string, runId: string): Promise<InspectTable> {
    const stored = this.runs.get(runId)
    if (!stored) throw new EngineError('unknown-run', 'This result is no longer available. Run the query again.')
    const folder = this.folderOf(owner)
    const sumSql = `SUMMARIZE SELECT * FROM (${stored.query}) AS "__dw_sum"`
    const shape = parseRows(await this.ask(owner, folder, `${stored.prefix}\n${ROWS_MODE}\nSELECT ${rowObjectOf(['#1'])} FROM (DESCRIBE ${sumSql}) AS "__dw_shape";`))
    const names = shape.map(({ row }) => String(row[0] ?? ''))
    if (names.length === 0) return { title: 'Summary Statistics', columns: [], rows: [] }
    const refs = names.map((_n, at) => `#${String(at + 1)}`)
    const printed = parseRows(await this.ask(owner, folder, `${stored.prefix}\n${ROWS_MODE}\nSELECT ${rowObjectOf(refs)} FROM (${sumSql}) AS "__dw_src" LIMIT 5000;`))
    return { title: 'Summary Statistics', columns: names, rows: printed.map(({ row }) => row.map(cellOf)) }
  }

  async exportRun(owner: string, runId: string, target: ExportTarget): Promise<{ bytes: number }> {
    const stored = this.runs.get(runId)
    if (!stored) throw new EngineError('unknown-run', 'This result is no longer available. Run the query again.')
    // The CLI writes the file itself. A result is exported in the order the pages show it, which is
    // the query's own order; a window function in ORDER BY would be an order of its own, so the
    // result is materialized once with its row number and then written in it.
    const options = target.format === 'csv' ? ', HEADER true' : ''
    await this.ask(
      owner,
      this.folderOf(owner),
      [
        stored.prefix,
        `CREATE TEMP TABLE "__dw_export" AS SELECT row_number() OVER () AS "__dw_row", * FROM (${stored.query}) AS "__dw_source";`,
        `COPY (SELECT * EXCLUDE ("__dw_row") FROM "__dw_export" ORDER BY "__dw_row" ASC) TO ${literal(target.path)} (FORMAT ${target.format}${options});`
      ].join('\n')
    )
    return { bytes: statSync(target.path).size }
  }

  async inspect(owner: string, cwd: string, file: string): Promise<{ schema: InspectTable; metadata: InspectTable[] }> {
    this.folders.set(owner, cwd)
    const SEP = '__DW_INSPECT_SEP__'
    const parseSection = (title: string, lines: string[], limit: number): InspectTable => {
      const objects: Record<string, unknown>[] = []
      const columns: string[] = []
      const seen = new Set<string>()
      for (const raw of lines) {
        const trimmed = raw.trim()
        if (!trimmed.startsWith('{')) continue
        let obj: unknown
        try {
          obj = JSON.parse(quoteNonFinite(trimmed))
        } catch {
          continue
        }
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue
        const rec = obj as Record<string, unknown>
        for (const k of Object.keys(rec)) {
          if (!seen.has(k)) {
            seen.add(k)
            columns.push(k)
          }
        }
        objects.push(rec)
      }
      const rows = objects.slice(0, limit).map((rec) => columns.map((c) => cellOf(rec[c] ?? null)))
      return objects.length > limit ? { title, columns, rows, more: objects.length - limit } : { title, columns, rows }
    }

    // Run all metadata queries in ONE DuckDB CLI process using TO_JSON(t) so inspect finishes in ~100ms
    // instead of spawning 10 sequential CLI processes (~2s on Windows).
    const runBatch = async (specs: Array<{ title: string; sql: string; limit: number }>, prefix = ''): Promise<InspectTable[]> => {
      const parts: string[] = []
      if (prefix) parts.push(prefix)
      parts.push(ROWS_MODE)
      specs.forEach((spec, idx) => {
        if (idx > 0) parts.push(`SELECT '${SEP}';`)
        parts.push(`SELECT CAST(TO_JSON("__dw_t") AS VARCHAR) FROM (${spec.sql}) AS "__dw_t" LIMIT ${String(spec.limit + 1)};`)
      })
      const printed = await this.ask(`${owner}:inspect`, cwd, parts.join('\n'))
      const buckets: string[][] = [[]]
      for (const line of printed.split(/\r?\n/)) {
        if (line.trim() === SEP) buckets.push([])
        else buckets[buckets.length - 1].push(line)
      }
      return specs.map((spec, idx) => parseSection(spec.title, buckets[idx] ?? [], spec.limit))
    }

    if (/\.(duckdb|ddb)$/i.test(file)) {
      const attach = `ATTACH ${literal(file)} AS "__dw_inspect_db" (READ_ONLY);`
      const [schema, tables] = await runBatch(
        [
          {
            title: 'Columns',
            sql: `SELECT table_schema, table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_catalog = '__dw_inspect_db' ORDER BY table_schema, table_name, ordinal_position`,
            limit: 5000
          },
          {
            title: 'Tables',
            sql: `SELECT schema_name, table_name, estimated_size, column_count FROM duckdb_tables() WHERE database_name = '__dw_inspect_db' ORDER BY schema_name, table_name`,
            limit: 500
          }
        ],
        attach
      )
      return { schema, metadata: [tables] }
    }
    if (!/\.(parquet|parq|pq)$/i.test(file)) {
      const [schema] = await runBatch([{ title: 'Columns', sql: `DESCRIBE SELECT * FROM ${inspectSourceSql(file)}`, limit: 5000 }])
      return { schema, metadata: [] }
    }
    const [schema, fileMeta, rowGroups, kvMeta, physSchema] = await runBatch([
      { title: 'Columns', sql: `DESCRIBE SELECT * FROM ${inspectSourceSql(file)}`, limit: 5000 },
      { title: 'Parquet file', sql: `SELECT * FROM parquet_file_metadata(${literal(file)})`, limit: 20 },
      { title: 'Row groups', sql: `SELECT * FROM parquet_metadata(${literal(file)})`, limit: 200 },
      { title: 'Key-value metadata', sql: `SELECT * FROM parquet_kv_metadata(${literal(file)})`, limit: 50 },
      { title: 'Schema (physical)', sql: `SELECT * FROM parquet_schema(${literal(file)})`, limit: 1000 }
    ])
    return {
      schema,
      metadata: [fileMeta, rowGroups, kvMeta, physSchema]
    }
  }

  release(owner: string, runId: string): Promise<void> {
    // Nothing but the query's own text is kept, so forgetting the run is the whole release.
    const stored = this.runs.get(runId)
    if (stored) {
      this.runs.delete(runId)
      if (this.owners.get(owner) === stored) this.owners.delete(owner)
    }
    return Promise.resolve()
  }

  cancel(owner: string, _runId: string): Promise<void> {
    this.live.get(owner)?.stop(new EngineError('cancelled', 'Query cancelled.'))
    this.live.delete(owner)
    return Promise.resolve()
  }

  close(owner: string): Promise<void> {
    void this.cancel(owner, '')
    this.folders.delete(owner)
    const held = this.owners.get(owner)
    if (held) {
      this.owners.delete(owner)
      for (const [runId, stored] of this.runs) if (stored === held) this.runs.delete(runId)
    }
    return Promise.resolve()
  }

  dispose(): Promise<void> {
    for (const [key, process] of this.live) {
      process.stop(new EngineError('cancelled', 'The engine stopped.'))
      this.live.delete(key)
    }
    this.runs.clear()
    this.owners.clear()
    this.folders.clear()
    return Promise.resolve()
  }
}
