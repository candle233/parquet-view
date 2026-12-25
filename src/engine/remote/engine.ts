// The remote engine: the query runs where the data is.
//
// An SSH workspace's files are on the other machine, so the DuckDB that ships with this plugin
// cannot read them. The other machine already has one, so the query is handed to it through an
// Orca terminal, which is how Orca reaches that machine, and its CSV answer is paged here.
//
// The interface is the same as the other two engines. What differs is where the work happens: the
// script is written to a temporary file there, the engine there runs it, and only the page that is
// asked for travels back. Paging re-runs the query with LIMIT/OFFSET, as the CLI engine does, so
// the worker's memory stays flat and sorting and searching happen beside the data.
import { EngineError, type ColumnMeta, type ExportTarget, type InspectTable, type PageData, type PageQuery, type RunOutcome, type RunSpec, type SqlEngine } from '../types'
import { cellOf, countRow, describeRow, inspectSourceSql, pageRow, parseRows, quoteNonFinite, ROWS_MODE, rowObjectOf, trimRowsToBudget } from '../cli/engine'
import { buildFilterClause } from '../filters'
import { planStatements } from '../statements'
import { findDataPaths } from '../sql-paths'
import { nonceFor, runRemote, type RemoteTerminal } from './channel'
import { chooseEnginePath, engineProbeScript, whereItLooked } from './find-engine'
import { parseRemoteListing, remoteListingCommand } from './files'

export type { RemoteTerminal }

/**
 * How long one statement may run on the other machine, by default.
 *
 * Generous on purpose: this engine is for data too big for the built-in one, and a scan of a
 * 27 MiB CSV with no LIMIT took 138 s on a real server (DuckDB 2.0.1 over a slow disk), which a
 * tighter default would have cut off as a failure. A query still running when this passes says so
 * plainly, and the terminal keeps running it.
 */
export const REMOTE_TIMEOUT_MS = 600_000

export interface RemoteEngineOptions {
  /** The workspace on the other machine this engine reads. */
  workspaceId: string
  /** The host that machine is reached by (`ssh:…`), for a message that names which machine. */
  hostId?: string
  /** The DuckDB there: a path, `duckdb`, or empty to look for it on the machine. */
  engine: string
  /** Its flags before the script; `-batch -csv -f` by default. */
  args?: string[]
  /** Where its temporary files go on that machine. */
  folder?: string
  /** How long one statement may run; `REMOTE_TIMEOUT_MS` by default. */
  timeoutMs?: number
  log?: (message: string) => void
}

/** A terminal this engine keeps per editor tab, so one tab's query does not wait behind another's. */
export interface RemoteTerminals {
  /** Opens a shell in the workspace, or answers the one this owner already has. */
  open(owner: string, workspaceId: string): Promise<RemoteTerminal>
  /** Closes the owner's terminal, if it has one. */
  close(owner: string): Promise<void>
}

interface Stored {
  columns: string[]
  types: string[]
  meta: ColumnMeta[]
  /** The statements before the query, and the query itself, ready to run again per page. */
  prefix: string
  query: string
  rowCount: number
}

const literal = (text: string): string => `'${text.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`
const ident = (name: string): string => `"${name.replace(/"/g, '""')}"`

/** A folder the other machine can use: absolute, with forward slashes. */
const isRemotePath = (value: string): boolean => value.startsWith('/')

/** An export path on the remote machine: absolute, with no traversal segments or control characters. */
export function validateRemoteExportPath(value: string): string | null {
  if (!isRemotePath(value)) return `Remote export path must be absolute on the remote host: ${value}`
  if (/[\x00-\x1f\x7f]/.test(value)) return 'Remote export path must not contain control characters.'
  if (value.split('/').some((segment) => segment === '..' || segment === '.')) {
    return 'Remote export path must not contain "." or ".." segments.'
  }
  return null
}

export class RemoteEngine implements SqlEngine {
  readonly name = 'remote'
  private readonly options: RemoteEngineOptions
  private readonly terminals: RemoteTerminals
  private readonly runs = new Map<string, Stored>()
  private readonly owners = new Map<string, Stored>()
  /** The folder each owner's query ran in, for the pages that run again there. */
  private readonly folders = new Map<string, string>()
  /** The engine found on the machine, once it has been looked for; null until then. */
  private found: string | null = null
  private told = false

  constructor(options: RemoteEngineOptions, terminals: RemoteTerminals) {
    this.options = options
    this.terminals = terminals
  }

  /** Nothing is started here: the terminal is opened when the first query is asked for. */
  warm(): Promise<void> {
    return Promise.resolve()
  }

  private folderOf(owner: string): string {
    const folder = this.folders.get(owner)
    if (folder === undefined) throw new EngineError('engine', 'This workspace has no folder on the other machine yet. Run a query from it first.')
    return folder
  }

  /**
   * The DuckDB to run: the one the settings name, or the one found on the machine. A terminal does
   * not always read a person's startup files, so `duckdb` on an interactive PATH can be missing
   * from it; the probe looks in the places an install uses. A path found once is kept.
   */
  private async engineFor(owner: string, cwd: string): Promise<string> {
    // A path or a name in the settings is the person's choice, taken as it is: no probing.
    if (this.options.engine.trim() !== '') return this.options.engine
    if (this.found !== null) return this.found
    const printed = await this.askShell(owner, cwd, engineProbeScript())
    const found = chooseEnginePath(printed)
    if (found === null) {
      const where = this.options.hostId === undefined ? 'the machine this workspace is on' : `the machine of this workspace (${this.options.hostId})`
      throw new EngineError(
        'engine',
        `DuckDB is not installed on ${where}.`,
        `Install it there, or set a path for that machine in the plugin's settings. Looked in: ${whereItLooked()}.`
      )
    }
    this.found = found
    this.options.log?.(`using ${found} on the machine of workspace ${this.options.workspaceId}`)
    return found
  }

  /** One script on the other machine, answering what it printed. */
  private async ask(owner: string, cwd: string, script: string, engine?: string, args?: string[]): Promise<string> {
    if (!isRemotePath(cwd)) {
      throw new EngineError('engine', `The folder on the other machine is not an absolute path there: ${cwd}`)
    }
    // No engine named: this is a query, so the DuckDB on that machine runs it.
    const chosen = engine ?? (await this.engineFor(owner, cwd))
    const terminal = await this.terminals.open(owner, this.options.workspaceId)
    const result = await runRemote(
      terminal,
      { nonce: nonceFor(owner), cwd, engine: chosen, args: args ?? this.options.args, folder: this.options.folder },
      script,
      { timeoutMs: this.options.timeoutMs ?? REMOTE_TIMEOUT_MS }
    )
    if (result.code !== 0) {
      const message = result.err.trim().split('\n').slice(-8).join('\n') || result.out.trim() || `The remote command stopped with exit code ${String(result.code)}.`
      // The engine on the other machine is not there, or cannot run: say so plainly. Only the
      // shell's own words for that count; a query's error can say "not found" of a column.
      const missing = /command not found|duckdb: not found|: No such file or directory/i.test(message)
      if (missing && !this.told) {
        this.told = true
        const hint = `Set the DuckDB CLI path for this machine in the plugin's settings, then run the query again.`
        throw new EngineError('engine', message, hint)
      }
      throw new EngineError(/out of memory/i.test(message) ? 'memory' : 'sql', message)
    }
    if (result.cut) this.options.log?.(`the answer to ${owner}'s command was cut at its budget`)
    return result.out
  }

  /** A shell script on the other machine: listing a folder, measuring a file. Every POSIX machine
   *  has `sh`, and these are not queries, so the DuckDB there is not troubled with them. */
  private askShell(owner: string, cwd: string, script: string): Promise<string> {
    return this.ask(owner, cwd, script, 'sh', [])
  }

  async run(spec: RunSpec): Promise<RunOutcome> {
    const started = Date.now()
    this.folders.set(spec.owner, spec.cwd)
    const plan = planStatements(spec.sql, { autoLimit: spec.autoLimit, safetyLimit: spec.safetyLimit, offset: spec.offset })
    if (plan.empty) throw new EngineError('bad-request', 'Nothing to run: type a SQL statement first.')
    const prefix = [...plan.pre.map((statement) => `${statement};`), `SET TimeZone = ${literal(spec.timeZone)};`].join('\n')
    if (plan.finalKind === 'exec') {
      await this.ask(spec.owner, spec.cwd, `${prefix}\n${plan.sql};`)
      return { rowCount: 0, columnCount: 0, columns: [], types: [], statements: 'executed', truncated: false, limitKind: 'none', elapsedMs: Date.now() - started }
    }
    // Shape and count travel as ONE script: every command costs a terminal round trip (measured
    // ~350 ms on a LAN SSH host), so asking for both together halves the wait. A missing file is
    // reported by DuckDB's own "No files found" error, which saves a separate existence probe.
    const countTarget = plan.limited ? plan.probeSql : plan.sql
    const SEP = '__DW_RUN_SEP__'
    let combined: string
    try {
      combined = await this.ask(
        spec.owner,
        spec.cwd,
        `${prefix}\n${ROWS_MODE}\n${describeRow(plan.sql)};\nSELECT '${SEP}';\n${countRow(countTarget)};`
      )
    } catch (error) {
      if (error instanceof EngineError && /No files found that match the pattern/i.test(error.message)) {
        const { paths } = findDataPaths(spec.sql)
        const first = paths.find((path) => !/[*?]/.test(path) && !path.startsWith('/'))
        const hint = `Relative paths resolve from the workspace root: ${spec.cwd}`
        if (first !== undefined) throw new EngineError('sql', `The query reads ${first}, which is not in the workspace folder on the other machine. ${error.message}`, hint)
        throw new EngineError('sql', error.message, hint)
      }
      throw error
    }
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
    const stored: Stored = { columns, types, meta, prefix, query: plan.sql, rowCount }
    this.runs.set(spec.runId, stored)
    this.owners.set(spec.owner, stored)
    return {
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
  }

  /** Names a literal file the query reads that is not there, before the engine is troubled. */
  private async flagMissingFiles(owner: string, cwd: string, sql: string): Promise<void> {
    const { paths } = findDataPaths(sql)
    if (paths.length === 0) return
    // A glob is DuckDB's to resolve; only a plain relative path is checked, and only for the
    // first one, so a script naming many files is not a round trip each.
    const first = paths.find((path) => !/[*?]/.test(path) && !path.startsWith('/'))
    if (first === undefined) return
    const printed = await this.askShell(owner, cwd, `if [ -e ${literal(first)} ]; then printf 'yes'; else printf 'no'; fi`)
    if (printed.trim() === 'no') {
      throw new EngineError('sql', `The query reads ${first}, which is not in the workspace folder on the other machine.`, `Relative paths resolve from the workspace root: ${cwd}`)
    }
  }

  /** One page of a stored query, filtered and sorted by the engine where the data is. */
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
    // The page and the count travel in one answer: one command each would double the round trip.
    const script = [stored.prefix, ROWS_MODE, `${pageRow(stored, where, order, String(query.limit), String(query.offset))};`, `${countRow(stored.query, where)};`].join('\n')
    const printed = parseRows(await this.ask(query.owner, folder, script))
    // The count comes last, so the page is every row the answer held but that one.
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
    const shapeScript = [stored.prefix, ROWS_MODE, `SELECT ${rowObjectOf(['#1'])} FROM (DESCRIBE ${sumSql}) AS "__dw_shape";`].join('\n')
    const names = parseRows(await this.ask(owner, folder, shapeScript)).map(({ row }) => String(row[0] ?? ''))
    if (names.length === 0) return { title: 'Summary Statistics', columns: [], rows: [] }
    const refs = names.map((_n, at) => `#${String(at + 1)}`)
    const printed = parseRows(await this.ask(owner, folder, `${stored.prefix}\n${ROWS_MODE}\nSELECT ${rowObjectOf(refs)} FROM (${sumSql}) AS "__dw_src" LIMIT 5000;`))
    return { title: 'Summary Statistics', columns: names, rows: printed.map(({ row }) => row.map(cellOf)) }
  }

  /** The files of the workspace on the other machine, in the shape the local listing has. */
  async list(owner: string, cwd: string): Promise<{ files: { path: string; size: number }[]; truncated: boolean }> {
    this.folders.set(owner, cwd)
    const printed = await this.askShell(owner, cwd, remoteListingCommand())
    return parseRemoteListing(printed)
  }

  async exportRun(owner: string, runId: string, target: ExportTarget): Promise<{ bytes: number }> {
    const stored = this.runs.get(runId)
    if (!stored) throw new EngineError('unknown-run', 'This result is no longer available. Run the query again.')
    const pathProblem = validateRemoteExportPath(target.path)
    if (pathProblem !== null) throw new EngineError('bad-request', pathProblem)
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
    // The file is on the other machine; its size comes back from that shell, not from this one.
    const size = await this.askShell(owner, this.folderOf(owner), `wc -c < ${literal(target.path)}`)
    return { bytes: Number(size.trim()) || 0 }
  }

  async inspect(owner: string, cwd: string, file: string): Promise<{ schema: InspectTable; metadata: InspectTable[] }> {
    this.folders.set(owner, cwd)
    const name = literal(file)
    // Every inspection table's rows travel as TO_JSON objects, so each table is ONE query and
    // the whole inspection is one round trip (a terminal round trip measured ~350 ms). The
    // column names of a JSON object are the table's own names, in order.
    const specs: Array<{ title: string; sql: string; limit: number }> = /\.(duckdb|ddb)$/i.test(file)
      ? [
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
        ]
      : /\.(parquet|parq|pq)$/i.test(file)
        ? [
            { title: 'Columns', sql: `DESCRIBE SELECT * FROM ${inspectSourceSql(file)}`, limit: 5000 },
            { title: 'Parquet file', sql: `SELECT * FROM parquet_file_metadata(${name})`, limit: 20 },
            { title: 'Row groups', sql: `SELECT * FROM parquet_metadata(${name})`, limit: 200 },
            { title: 'Key-value metadata', sql: `SELECT * FROM parquet_kv_metadata(${name})`, limit: 50 },
            { title: 'Schema (physical)', sql: `SELECT * FROM parquet_schema(${name})`, limit: 1000 }
          ]
        : [{ title: 'Columns', sql: `DESCRIBE SELECT * FROM ${inspectSourceSql(file)}`, limit: 5000 }]
    const attach = /\.(duckdb|ddb)$/i.test(file) ? [`ATTACH ${name} AS "__dw_inspect_db" (READ_ONLY);`] : []
    const detach = /\.(duckdb|ddb)$/i.test(file) ? ['DETACH "__dw_inspect_db";'] : []
    // `quoteNonFinite` reads these JSON lines, so it must be imported alongside parseRows.
    const SEP = '__DW_INSPECT_SEP__'
    const parts: string[] = [...attach, ROWS_MODE]
    specs.forEach((spec, idx) => {
      if (idx > 0) parts.push(`SELECT '${SEP}';`)
      parts.push(`SELECT CAST(TO_JSON("__dw_t") AS VARCHAR) FROM (${spec.sql}) AS "__dw_t" LIMIT ${String(spec.limit + 1)};`)
    })
    parts.push(...detach)
    const printed = await this.ask(owner, cwd, parts.join('\n'))
    const buckets: string[][] = [[]]
    for (const line of printed.split(/\r?\n/)) {
      if (line.trim() === SEP) buckets.push([])
      else buckets[buckets.length - 1].push(line)
    }
    const parsed = specs.map((spec, idx): InspectTable => {
      const objects: Record<string, unknown>[] = []
      const columns: string[] = []
      const seen = new Set<string>()
      for (const raw of buckets[idx] ?? []) {
        const trimmed = raw.trim()
        if (!trimmed.startsWith('{')) continue
        let object: unknown
        try {
          object = JSON.parse(quoteNonFinite(trimmed))
        } catch {
          continue
        }
        if (object === null || typeof object !== 'object' || Array.isArray(object)) continue
        const record = object as Record<string, unknown>
        for (const key of Object.keys(record)) {
          if (seen.has(key)) continue
          seen.add(key)
          columns.push(key)
        }
        objects.push(record)
      }
      const rows = objects.slice(0, spec.limit).map((record) => columns.map((column) => cellOf(record[column] ?? null)))
      return objects.length > spec.limit ? { title: spec.title, columns, rows, more: objects.length - spec.limit } : { title: spec.title, columns, rows }
    })
    const [schema, ...metadata] = parsed
    return { schema: schema ?? { title: 'Columns', columns: [], rows: [] }, metadata }
  }

  release(owner: string, runId: string): Promise<void> {
    const stored = this.runs.get(runId)
    if (stored) {
      this.runs.delete(runId)
      if (this.owners.get(owner) === stored) this.owners.delete(owner)
    }
    return Promise.resolve()
  }

  /** Interrupts the engine in the owner's terminal, as Ctrl+C does there; the terminal stays. */
  async cancel(owner: string, _runId: string): Promise<void> {
    const terminal = await this.terminals.open(owner, this.options.workspaceId)
    await terminal.send('\u0003')
  }

  async close(owner: string): Promise<void> {
    this.folders.delete(owner)
    const held = this.owners.get(owner)
    if (held) {
      this.owners.delete(owner)
      for (const [runId, stored] of this.runs) if (stored === held) this.runs.delete(runId)
    }
    await this.terminals.close(owner)
  }

  dispose(): Promise<void> {
    this.runs.clear()
    this.owners.clear()
    this.folders.clear()
    return Promise.resolve()
  }
}
