import type { Cell, ColumnFilter, SortSpec } from '../protocol'

export interface ColumnMeta {
  name: string
  /** The DuckDB type as `DESCRIBE` prints it. */
  type: string
  /** Nullability reported by DESCRIBE / PRAGMA table_info. */
  nullable?: string
  /** Key metadata reported by DESCRIBE / PRAGMA table_info. */
  key?: string
  /** Default value expression reported by DESCRIBE / PRAGMA table_info. */
  defaultValue?: string
}

export interface RunSpec {
  /** The editor that asked (`panel.id`); it owns one engine process at a time. */
  owner: string
  runId: string
  sql: string
  /** The folder relative paths in `sql` resolve from. */
  cwd: string
  autoLimit: number | null
  /** Optional safety row cap when autoLimit is off, preventing OOM on unbounded queries. */
  safetyLimit?: number | null
  /** Optional offset for batch paging past an applied autoLimit. */
  offset?: number
  /** The ICU zone TIMESTAMPTZ values print in. */
  timeZone: string
  dateTimeFormat: string
}

export interface RunOutcome {
  rowCount: number
  columnCount: number
  columns: string[]
  types: string[]
  /** `captured`: rows wait in a result table. `executed`: the statement returns no rows. */
  statements: 'captured' | 'executed'
  /** True when the auto or safety limit cut rows off. */
  truncated: boolean
  /** Effective limit applied when the query lacked a top-level LIMIT. */
  appliedLimit?: number
  /** Effective offset applied for batch paging. */
  appliedOffset?: number
  /** How the row limit was applied. */
  limitKind?: 'auto' | 'safety' | 'none'
  elapsedMs: number
}

export interface PageQuery {
  owner: string
  runId: string
  offset: number
  limit: number
  /** Rows are cut off once their JSON would exceed this. */
  budgetBytes: number
  /** `ISO8601` or a DuckDB `strftime` format, read again on every page. */
  dateTimeFormat: string
  sort?: SortSpec[]
  search?: string
  filters?: ColumnFilter[]
}

export interface PageData {
  columns: string[]
  types: string[]
  /** Row-major: one array per row. */
  rows: Cell[][]
  rowCount: number
  returned: number
  shortened: boolean
}

export type EngineErrorCode = 'cancelled' | 'engine-exited' | 'timeout' | 'unknown-run' | 'bad-request' | 'sql' | 'memory' | 'engine'

export class EngineError extends Error {
  constructor(
    readonly code: EngineErrorCode,
    message: string,
    readonly hint?: string
  ) {
    super(message)
    this.name = 'EngineError'
  }
}

/** The file types a captured result can be written to, with the types it was captured with. */
export type ExportFormat = 'csv' | 'parquet' | 'json'
export interface ExportTarget {
  /** An absolute path on this machine. */
  path: string
  format: ExportFormat
}

/** A table of text an inspection reports: names, types, metadata. */
export interface InspectTable {
  title: string
  columns: string[]
  rows: Cell[][]
  /** Rows the answer left out, when the table is longer than it shows. */
  more?: number
}

/** A query engine that runs SQL against files on this machine and pages through what it captured. */
export interface SqlEngine {
  /** Shown in the editor, e.g. `wasm` or `cli`. */
  readonly name: string
  /** Starts a process for `cwd` ahead of time, so a first run does not wait for one. */
  warm(cwd: string): Promise<void>
  run(spec: RunSpec): Promise<RunOutcome>
  page(query: PageQuery): Promise<PageData>
  describe(owner: string, runId: string): Promise<ColumnMeta[]>
  /** Computes lightweight per-column summary statistics for a finished run. */
  summarize?(owner: string, runId: string): Promise<InspectTable>
  /** Writes a finished run's whole result to a file; the owner's result stays on show. */
  exportRun(owner: string, runId: string, target: ExportTarget): Promise<{ bytes: number }>
  /** Reads a data file's shape, and a Parquet file's metadata, without touching a result. */
  inspect(owner: string, cwd: string, file: string): Promise<{ schema: InspectTable; metadata: InspectTable[] }>
  /** Drops one finished run's result; the owner's session stays. */
  release(owner: string, runId: string): Promise<void>
  /** Stops a running query for the owner and replaces its process. */
  cancel(owner: string, runId: string): Promise<void>
  /** Ends the owner's session: stops its query, drops its results, frees its process. */
  close(owner: string): Promise<void>
  dispose(): Promise<void>
}

/** A result page travels as JSON of at most this size; the host drops larger answers. */
export const PAGE_BUDGET_BYTES = 900 * 1024
