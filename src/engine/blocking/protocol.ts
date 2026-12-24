// What the worker's process pool says to a DuckDB child process, one JSON line each way.
import type { Cell, ColumnFilter, SortSpec } from '../../protocol'

export type ErrorKind = 'bad-request' | 'sql' | 'memory' | 'engine'

export interface ChildError {
  kind: ErrorKind
  message: string
  /** What to do about it, when the child can tell. */
  hint?: string
}

export type ChildRequest =
  | { id: string; op: 'open' }
  | {
      id: string
      op: 'run'
      runId: string
      sql: string
      /** Appended to a final query without its own LIMIT; null leaves autoLimit off. */
      autoLimit: number | null
      /** Optional safety cap when autoLimit is null. */
      safetyLimit?: number | null
      /** Optional offset for batch paging. */
      offset?: number
      /** The ICU zone TIMESTAMPTZ values print in. */
      timeZone: string
      /** `ISO8601` or a DuckDB `strftime` format. */
      dateTimeFormat: string
    }
  | {
      id: string
      op: 'page'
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
  | { id: string; op: 'describe'; runId: string }
  | { id: string; op: 'summarize'; runId: string }
  | { id: string; op: 'release'; runId: string }
  | {
      id: string
      op: 'export'
      runId: string
      /** The file to write, as an absolute path the child process can open. */
      path: string
      format: 'csv' | 'parquet' | 'json'
    }
  | {
      id: string
      op: 'inspect'
      /** A path relative to the child's folder, the workspace root. */
      file: string
    }
  | { id: string; op: 'ping' }

export type ChildAnswer =
  | { op: 'open'; version: string }
  | {
      op: 'run'
      rowCount: number
      columnCount: number
      columns: string[]
      types: string[]
      /** `captured`: rows wait in a result table. `executed`: the statement returns no rows. */
      statements: 'captured' | 'executed'
      /** True when the auto or safety limit cut rows off. */
      truncated: boolean
      appliedLimit?: number
      appliedOffset?: number
      limitKind?: 'auto' | 'safety' | 'none'
      elapsedMs: number
    }
  | { op: 'page'; columns: string[]; types: string[]; rows: Cell[][]; rowCount: number; returned: number; shortened: boolean }
  | { op: 'describe'; columns: { name: string; type: string; nullable?: string; key?: string; defaultValue?: string }[] }
  | { op: 'summarize'; table: Table }
  | { op: 'release'; ok: true }
  | { op: 'export'; bytes: number }
  | { op: 'inspect'; schema: Table; metadata: Table[] }
  | { op: 'ping'; ms: number }

/** A table of text: what an inspection reports. */
export interface Table {
  title: string
  columns: string[]
  rows: Cell[][]
  more?: number
}

export type ChildResponse = ({ id: string; ok: true } & ChildAnswer) | { id: string; ok: false; error: ChildError }

export type ChildOp = ChildRequest['op']

/** What a request of operation `K` carries, without its `id`. `Omit` over the whole union would
 *  keep only the keys every request shares. */
export type ChildAsk<K extends ChildOp = ChildOp> = Omit<Extract<ChildRequest, { op: K }>, 'id'>
