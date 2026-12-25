// The editor <-> worker contract, declared once: editor/*.ts and src/worker.ts both read it.
// This file holds types only, so the frame never loads worker code to share them.
export {}

/** One cell of a result page: already text-safe, never a bigint, a Date or bytes. */
export type Cell = string | number | boolean | null

export type SortDirection = 'asc' | 'desc'

export interface SortSpec {
  column: string
  direction: SortDirection
}

export type DataFileKind = 'parquet' | 'csv' | 'json' | 'avro' | 'sqlite' | 'duckdb'

export type ColumnFilterOp = 'contains' | 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'is_null' | 'is_not_null'

export interface ColumnFilter {
  column: string
  op: ColumnFilterOp
  value?: string
}

export interface DataFile {
  /** Forward-slash path relative to the workspace root. */
  path: string
  kind: DataFileKind
  size: number
}

export interface FilesInput {
  /** The focused workspace from `workspace.readContext`; null for an untitled file outside one. */
  workspaceId: string | null
}

export interface FilesOutput {
  /** The folder relative paths in SQL resolve from; null when there is no local workspace. */
  root: string | null
  files: DataFile[]
  /** True when a limit cut the scan short: more data files may exist. */
  truncated: boolean
  scanned: { dirs: number; files: number }
  /** Why nothing can be listed: no workspace, a remote one, or an unreadable folder. */
  note?: 'no-workspace' | 'remote-workspace' | 'workspace-folder-not-found' | 'workspace-folder-unreadable' | 'unknown-workspace'
  /**
   * The local workspaces Orca lists, when the frame could not name one: an editor frame gets no
   * workspace id of its own, so the person picks the folder here. Kept to a handful.
   */
  choices?: { id: string; name: string; path: string }[]
}

export interface RunInput {
  /** Random per editor frame, so a frame can ignore states that were not meant for it. */
  client: string
  workspaceId: string | null
  sql: string
  /** False disables the default autoLimit (a hard safety cap still guards huge scans); omitted follows the setting. */
  autoLimit?: boolean
  /** Optional explicit row limit override for batch paging when a query has no LIMIT of its own. */
  limit?: number
  /** Optional row offset for walking past the first auto-limited batch without loading all rows. */
  offset?: number
}

export interface RunStarted {
  runId: string
}

export interface CancelInput {
  runId: string
}

export interface PageInput {
  runId: string
  /** 1-based. */
  page: number
  pageSize: number
  /** The row (0-based) to start at, when a page was shortened and the rest is wanted; left out
   *  for the page's own first row. */
  offset?: number
  sort?: SortSpec[]
  /** Rows kept when cast to text contain this, case-insensitively; omitted for none. */
  search?: string
  /** Optional column-level filters applied before LIMIT/OFFSET. */
  filters?: ColumnFilter[]
}

export interface PageOutput {
  columns: string[]
  /** The DuckDB type of each column, as `DESCRIBE` prints it. */
  types: string[]
  /** Row-major: one array per row, in the order of `columns`. */
  rows: Cell[][]
  /** Rows in the whole result, or in the filtered result while `search` is active. */
  rowCount: number
  page: number
  pageCount: number
  pageSize: number
  /** Rows this answer holds: fewer than asked for when shortened to fit the transport limit. */
  returned: number
  shortened: boolean
  /** Why there is no page, in one sentence a person can act on; absent when there is one. */
  unavailable?: string
}

export interface ReleaseInput {
  runId: string
}

/** One column of a result, as the result's own schema view shows it. */
export interface ResultColumn {
  name: string
  /** The DuckDB type as `DESCRIBE` prints it. */
  type: string
  /** Nullability from DESCRIBE / PRAGMA table_info (e.g. 'YES' / 'NO'). */
  nullable?: string
  /** Key metadata when reported (e.g. 'PK' / 'PRI'). */
  key?: string
  /** Default value expression when reported. */
  defaultValue?: string
}

export interface SummarizeInput {
  runId: string
}

export interface SummarizeOutput {
  table: InspectTable
  unavailable?: string
}

export interface DescribeInput {
  runId: string
}

export interface DescribeOutput {
  columns: ResultColumn[]
  /** Why there is no schema to show. */
  unavailable?: string
}

/** One table of text the editor shows: a schema, or one of the Parquet metadata functions. */
export interface InspectTable {
  title: string
  columns: string[]
  rows: Cell[][]
  /** Where the table stopped, when it holds more rows than it shows. */
  more?: number
}

export interface InspectInput {
  workspaceId: string | null
  /** The data file, as the tree lists it: a path relative to the workspace root. */
  path: string
}

export interface InspectOutput {
  path: string
  /** `DESCRIBE` over the file, as a table. */
  schema: InspectTable
  /** What DuckDB's Parquet metadata functions report; empty for other kinds of file. */
  metadata: InspectTable[]
  error?: ErrorInfo
}

export type ExportFormat = 'csv' | 'parquet' | 'json'

export interface ExportInput {
  runId: string
  format: ExportFormat
}

export interface ExportPlan {
  /** The file the worker wrote, and holds until the run is released or the next export. */
  path: string
  bytes: number
  /** True when the file is too large to hand to the editor: it stays where the worker wrote it. */
  tooLarge: boolean
  /** True when the file is on another machine, where the editor cannot reach it: the path is all
   *  there is to hand over, so no save dialog is offered. */
  remote?: boolean
  suggestedName: string
  mimeType: string
  /** The most one chunk may ask for; base64 of it must still fit an answer. */
  chunkBytes: number
}

export interface ExportChunkInput {
  runId: string
  format: ExportFormat
  offset: number
  length: number
}

export interface ExportChunkOutput {
  /** Base64 of the bytes read; the editor turns it back into bytes for the save dialog. */
  base64: string
  /** True once this chunk reached the end of the file. */
  done: boolean
}

/** One side of a match: how many bytes, and the hash of the first and last 64 KiB. */
export interface FileFingerprint {
  bytes: number
  /** Lowercase hex SHA-256 of the first min(64 KiB, bytes) bytes. */
  head: string
  /** Lowercase hex SHA-256 of the last min(64 KiB, bytes) bytes, read from the same bytes when short. */
  tail: string
}

export interface LocateInput {
  workspaceId: string | null
  fingerprint: FileFingerprint
  /** Optional alternate-line-ending fingerprint (e.g. CRLF vs LF) for text SQL files. */
  alternateFingerprint?: FileFingerprint
  /** Optional SQL content used to match a unique workspace by its referenced relative data paths. */
  sql?: string
  /** The file's own suffix, as the manifest matched it, e.g. `.parquet`; narrows the scan. */
  extension?: string
  /** Optional focused workspace name/branch hints from `workspace.readContext` to disambiguate duplicate files across worktrees. */
  displayName?: string
  branch?: string
}

export interface StageBytesInput {
  /** Per-upload token; a completed upload replaces any previous staged copy for the same editor tab. */
  token: string
  /** File extension with leading dot (e.g. `.parquet`, `.csv`), when known. */
  extension?: string
  /** Zero-based chunk index. */
  chunkIndex: number
  /** Total number of chunks in this upload. */
  totalChunks: number
  /** Base64-encoded chunk bytes. */
  base64: string
}

export interface StageBytesOutput {
  /** Virtual workspace id assigned once the final chunk completes. */
  workspaceId?: string
  /** Relative data filename inside the staged workspace once complete (e.g. `data.parquet`). */
  filePath?: string
  /** Total bytes written so far. */
  bytes: number
  /** True once the final chunk has been written and registered. */
  done: boolean
}

export interface LocateOutput {
  /** The workspace root the search ran in; null when there is none. */
  root: string | null
  /** Resolved workspace id when the worker automatically matched a unique local workspace. */
  workspaceId?: string
  /** The files whose size and ends match, as forward-slash paths relative to the root. */
  matches: string[]
  /** True when the scan stopped early, so a match may be missing. */
  truncated: boolean
  note?: FilesOutput['note']
  /** The local workspaces to pick from, when the editor could not name one. */
  choices?: FilesOutput['choices']
}

export interface ErrorInfo {
  message: string
  /** What to do about it, when the engine can tell. */
  hint?: string
}

/** How a run ended, without the ids that say which run and editor. */
export type RunEnd =
  | {
      state: 'done'
      rowCount: number
      columnCount: number
      elapsedMs: number
      truncated: boolean
      engine: string
      /** Effective row cap applied when the query lacked a top-level LIMIT. */
      appliedLimit?: number
      /** Row offset applied for batch browsing of large results. */
      appliedOffset?: number
      /** Whether rows were capped by autoLimit, safety cap, or uncapped. */
      limitKind?: 'auto' | 'safety' | 'none'
    }
  | { state: 'error'; error: ErrorInfo; elapsedMs: number }
  | { state: 'cancelled' }

/** Posted to the editor that started the run when it ends. */
export type RunState = { runId: string; client: string } & RunEnd

/** Where a remote workspace's DuckDB comes from, and what a person can change about it. */
export interface RemoteEngineInput {
  workspaceId: string | null
}

export interface RemoteEngineOutput {
  /** The machine, as Orca names its host (`ssh:…`); absent when the workspace is local. */
  hostId?: string
  /** The engine the plugin is using, or would use: a path, or empty while it is still looking. */
  engine: string
  /** `machine`: chosen for this host. `setting`: the plugin-wide setting. `found`: nothing chosen,
   *  so the plugin looks for DuckDB on that machine, which is what most machines need. */
  from: 'machine' | 'setting' | 'found'
  /** Why there is nothing to change: a local workspace, or one this worker cannot place. */
  unavailable?: string
}

export interface SetRemoteEngineInput {
  workspaceId: string | null
  /** The path on that machine; empty forgets the machine's own choice. */
  engine: string
}

/** Transport used to reach a remote server without reading ~/.ssh/config. */
export type RemoteTransport = 'orca-env' | 'ssh'

/** A remote server target (Orca connected environment or direct SSH host + remote directory). */
export interface SshProfile {
  id: string
  label: string
  host: string
  user?: string
  port?: number
  path: string
  engine?: string
  transport?: RemoteTransport
  environment?: string
  identityFile?: string
}

export interface SshSource extends SshProfile {
  source: 'orca' | 'saved'
  connected?: boolean
}

export interface SshSourcesOutput {
  sources: SshSource[]
  note?: string
}

export interface SaveSshProfileInput {
  id?: string
  label?: string
  host: string
  user?: string
  port?: number
  path: string
  engine?: string
  transport?: RemoteTransport
  environment?: string
  identityFile?: string
}

export interface DeleteSshProfileInput {
  id: string
}

declare module 'orca' {
  interface PluginRequests {
    /** The workspace root and the data files below it. */
    'workbench.files': { input: FilesInput; output: FilesOutput }
    /** Starts a query in the background and answers at once. */
    'workbench.run': { input: RunInput; output: RunStarted }
    /** Stops a running query. */
    'workbench.cancel': { input: CancelInput; output: { cancelled: boolean } }
    /** One page of a finished run's result. */
    'workbench.page': { input: PageInput; output: PageOutput }
    /** Drops a finished run's result. */
    'workbench.release': { input: ReleaseInput; output: { ok: true } }
    /** The columns of a finished result, and their types. */
    'workbench.describe': { input: DescribeInput; output: DescribeOutput }
    /** Summary statistics (min, max, nulls, distinct, avg) of a finished result. */
    'workbench.summarize': { input: SummarizeInput; output: SummarizeOutput }
    /** A data file's schema, and its Parquet metadata when it is a Parquet file. */
    'workbench.inspect': { input: InspectInput; output: InspectOutput }
    /** Writes a finished run's result to a file the worker holds, and says how it can travel. */
    'workbench.export': { input: ExportInput; output: ExportPlan }
    /** One slice of an exported file, for a save dialog. */
    'workbench.exportChunk': { input: ExportChunkInput; output: ExportChunkOutput }
    /** Finds the workspace files a bytes document came from, by size and the hash of its ends. */
    'workbench.locate': { input: LocateInput; output: LocateOutput }
    /** Stages directly-opened read-only file bytes in a private per-tab scratch workspace when no local workspace matches. */
    'workbench.stageBytes': { input: StageBytesInput; output: StageBytesOutput }
    /** The DuckDB a remote workspace's queries use, and where that choice came from. */
    'workbench.remoteEngine': { input: RemoteEngineInput; output: RemoteEngineOutput }
    /** Gives one machine its own DuckDB path, or forgets it with an empty one. */
    'workbench.setRemoteEngine': { input: SetRemoteEngineInput; output: RemoteEngineOutput }
    /** Lists discovered Orca remote environments and saved direct server connections. */
    'workbench.sshSources': { input: Record<string, never>; output: SshSourcesOutput }
    /** Saves a custom SSH host + remote path profile and returns its virtual workspace id. */
    'workbench.saveSshProfile': { input: SaveSshProfileInput; output: { profile: SshProfile; workspaceId: string } }
    /** Deletes a saved SSH profile. */
    'workbench.deleteSshProfile': { input: DeleteSshProfileInput; output: { ok: true } }
    /** Tells the worker this editor tab is closing, so its runs, engine processes and staged files can be freed. */
    'workbench.close': { input: Record<string, never>; output: { ok: true } }
  }
  interface PluginPanelEvents {
    'workbench.runState': RunState
  }
}
