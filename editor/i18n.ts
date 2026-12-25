// English UI message catalog shared by the query editor and the data-file viewer.

import type { ColumnFilterOp, FilesOutput } from '../src/protocol'

export interface Messages {
  // Language switcher & common controls
  close: string
  save: string
  connect: string
  delete: string
  retry: string
  loading: string
  unknownError: string

  // Sidebar & file tree
  dataFiles: string
  sshRemote: string
  sshRemoteTitle: string
  refresh: string
  refreshTitle: string
  local: string
  backLocalTitle: string
  filterFilesPlaceholder: string
  filterFilesAria: string
  treeAria: string
  preview: string
  previewFileTitle(path: string): string
  rowSchema: string
  inspectFileTitle(path: string): string
  chooseWorkspacePrompt: string
  listingFiles: string
  listFilesFailed(error: string): string
  locatingWorkspace: string
  noDataFiles: string
  filesTruncated(count: string): string
  fileNotes: Record<NonNullable<FilesOutput['note']>, (root: string | null) => string>

  // Toolbar
  toggleSideTitle: string
  run: string
  runTitle(shortcut: string): string
  cancel: string
  cancelTitle: string
  autoLimit: string
  autoLimitTitle: string
  engine: string
  engineTitle: string
  saveSql: string
  saveSqlTitle: string
  fileInfoBtn: string
  fileInfoTitle: string
  searchPlaceholder: string
  searchAria: string
  filterColumnAria: string
  filterOpAria: string
  filterOps: Record<ColumnFilterOp, string>
  filterValuePlaceholder: string
  filterValueAria: string
  addFilter: string
  addFilterTitle: string
  filterChipsPrefix: string
  removeFilterTitle: string
  clearFilters: string
  schemaToolbar: string
  schemaToolbarTitle: string
  statsToolbar: string
  statsToolbarTitle: string
  copyPage: string
  copyPageTitle: string
  exportAria: string
  exportTitle: string
  exportPlaceholder: string
  exportGroupPage: string
  exportPageCsv: string
  exportPageJson: string
  exportPageTsv: string
  exportGroupAll: string
  exportAllCsv: string
  exportAllJson: string
  exportAllParquet: string
  gutterTitle: string
  resultAria: string

  // Status bar
  statusIdle(shortcut: string): string
  statusRunning(elapsed: string): string
  statusDone(rows: string, cols: number, elapsed: string, engine: string): string
  statusFailed(elapsed: string): string
  statusCancelled: string

  // Result grid, schema, stats, batch limit, pager, inspect
  sortByTitle(column: string, direction?: 'asc' | 'desc'): string
  resultSchemaHeading(cols: string): string
  backToRows: string
  readingSchema: string
  schemaColName: string
  schemaColType: string
  schemaColNullable: string
  schemaColKey: string
  schemaColDefault: string
  resultStatsHeading(rows: string): string
  computingStats: string
  queryFailedTitle: string
  resultRunning: string
  resultCancelled: string
  resultEmptyPrompt(shortcut: string): string
  batchLimitCallout(kind: 'auto' | 'safety' | 'none' | undefined, limit: string, offset: string, hasOffset: boolean, startRow: string, endRow: string): string
  prevBatch: string
  nextBatch(limit: string): string
  batchLimitAria: string
  batchLimitOption(count: string): string
  firstPage: string
  prevPage: string
  pageNumberAria: string
  pageCountOf(count: string): string
  nextPage: string
  lastPage: string
  moreRows: string
  moreRowsTitle: string
  rowsPerPageLabel: string
  rowsPerPageAria: string
  rowsPerPageOption(count: number): string
  pagerRowsRange(from: string, to: string, total: string): string
  pagerMoreError(error: string): string
  pagerSummary(rowsRange: string, cols: number, page: number, pageCount: number): string
  runAgain: string
  loadingPage(page: number): string
  pageLoadFailedTitle: string
  noRowsReturned: string
  statementExecutedNoRows: string
  backToResult: string
  readingFile: string
  fileUnreadableTitle: string
  moreRowsNotShown(count: string): string

  // Popups (Detail, Engine, SSH)
  detailAria: string
  detailTitle(name: string, type: string, length: number): string
  engineDialogTitle: string
  engineInputLabel: string
  engineInputPlaceholder: string
  engineResetAuto: string
  engineLocalDefault: string
  engineWhereRemote(hostId: string): string
  engineHintMachine: string
  engineHintSetting(engine: string): string
  engineHintFound: string
  sshDialogAria: string
  sshDialogTitle: string
  sshHostLabel: string
  sshHostPlaceholder: string
  sshUserLabel: string
  sshUserPlaceholder: string
  sshPortLabel: string
  sshKeyLabel: string
  sshKeyPlaceholder: string
  sshPathLabel: string
  sshPathPlaceholder: string
  sshDuckdbLabel: string
  sshDuckdbPlaceholder: string
  sshSaveAndConnect: string
  sshDiscovering: string
  sshEmpty: string
  sshTagOrca: string
  sshTagSaved: string
  remoteBadgePrefix: string

  // Notices & boot errors (query editor)
  noticeCopied: string
  noticeCopyUnavailable: string
  noticeNoSaveDialog: string
  noticeExportedPage(name: string): string
  noticeSaveCancelled: string
  noticeSwitchedSsh(label: string): string
  noticeExportFailed(error: string): string
  noticeExportRemote(path: string): string
  noticeExportTooLarge(size: string, path: string): string
  noticeExportReadBackFailed(error: string): string
  noticeSavedFile(name: string): string
  noticeEngineReadFailed(error: string): string
  noticeEngineSaved(engine: string): string
  noticeEngineReset: string
  noticeEngineSaveFailed(error: string): string
  noticeSshSaveFailed(error: string): string
  noticeSshDeleteFailed(error: string): string
  noticeBackLocal: string
  noticeFileOpened(path: string): string
  noticeFileOpenedStaged: string
  noticeFileReloaded(path: string): string
  bootErrorQuery(error: string): string

  // Autocomplete
  completionsAria: string
  completionDataFile: string
  completionColumn: string
  completionSql: string

  // Data file view
  fileSearchingTitle: string
  fileSearchingBody: string
  fileFoundSub(kind: string, size: string): string
  fileSaveAsQuery: string
  fileInspecting: string
  fileConflictTitle: string
  fileConflictBody(count: number, size: string): string
  fileConflictHint: string
  fileSelectTable: string
  filePreviewHeading: string
  fileRowsError(error: string): string
  fileReading: string
  fileNoRows: string
  fileRowsMetaOnDemand(start: string, end: string): string
  fileRowsMetaTotal(start: string, end: string, total: string): string
  fileFailedTitle: string
  fileChooseWorkspaceTitle: string
  fileChooseWorkspaceBody: string
  fileTooLargeTitle: string
  fileTooLargeBody(size: string, max: string): string
  fileTooLargeHint: string
  filePageReadFailed: string
  fileQueryCancelled: string
  fileTimeoutError(label: string, seconds: number): string
  fileOpLocate: string
  fileOpInspect: string
  fileOpStartPreview: string
  fileOpReadPage: string
  fileOpPreview: string
  fileRenderInspectError(error: string): string
  fileRenderRowsError(error: string): string
  bootErrorFile(error: string): string

  // Data file unlocated / notFound messages
  unlocatedNoWorkspaceTitle: string
  unlocatedNoWorkspaceBody(size: string): string
  unlocatedNoWorkspaceHint: string
  unlocatedRemoteTitle: string
  unlocatedRemoteBody: string
  unlocatedRemoteHint: string
  unlocatedUnknownTitle: string
  unlocatedUnknownBody: string
  unlocatedUnknownHint: string
  unlocatedUnreadableTitle: string
  unlocatedUnreadableBody: string
  unlocatedUnreadableHint: string
  notFoundTitle: string
  notFoundBodyTruncated(size: string): string
  notFoundBodyComplete(size: string): string
  notFoundHint: string
}

const EN: Messages = {
  close: 'Close',
  save: 'Save',
  connect: 'Connect',
  delete: 'Delete',
  retry: 'Retry',
  loading: 'Loading…',
  unknownError: 'Unknown error',

  dataFiles: 'Data Files',
  sshRemote: 'Remote',
  sshRemoteTitle: 'Connect to a remote server (Orca connected environments or direct server connection without reading ~/.ssh/config)',
  refresh: 'Refresh',
  refreshTitle: 'Rescan data files in the workspace',
  local: 'Local',
  backLocalTitle: 'Switch back to local workspace',
  filterFilesPlaceholder: 'Filter files',
  filterFilesAria: 'Filter data files',
  treeAria: 'Data files',
  preview: 'Preview',
  previewFileTitle: (path) => `Quick LIMIT-capped preview of ${path}`,
  rowSchema: 'Schema',
  inspectFileTitle: (path) => `Inspect schema and metadata of ${path}`,
  chooseWorkspacePrompt: 'Choose a workspace to list its data files:',
  listingFiles: 'Listing data files…',
  listFilesFailed: (error) => `Could not list data files: ${error}`,
  locatingWorkspace: 'Locating workspace…',
  noDataFiles: 'No Parquet, CSV, TSV, JSON, NDJSON, Avro, SQLite or DuckDB files found in this workspace.',
  filesTruncated: (count) => `Stopped after ${count} files; more may exist.`,
  fileNotes: {
    'no-workspace': () => 'This file is not in any workspace, so no data files can be listed.',
    'unknown-workspace': () =>
      'Orca no longer lists this workspace. If it lives on a remote server, click Remote above to connect directly.',
    'remote-workspace': () => 'This workspace is on another machine. Set its DuckDB CLI path in Settings or check terminal access in this Orca version.',
    'workspace-folder-not-found': (root) => `Workspace folder not found: ${root ?? ''}`,
    'workspace-folder-unreadable': (root) => `Could not read workspace folder: ${root ?? ''}`
  },

  toggleSideTitle: 'Show or hide data files',
  run: 'Run',
  runTitle: (shortcut) => `Run query, or selected SQL only (${shortcut})`,
  cancel: 'Cancel',
  cancelTitle: 'Stop the running query',
  autoLimit: 'Auto LIMIT',
  autoLimitTitle: 'Add a LIMIT to queries without one so a full-table SELECT cannot exhaust memory',
  engine: 'Engine',
  engineTitle: 'View or change the query engine for this workspace',
  saveSql: 'Save SQL',
  saveSqlTitle: 'Save current SQL as a .duck.sql query document (does not modify the data file)',
  fileInfoBtn: 'File Info',
  fileInfoTitle: 'Inspect schema and metadata of this data file (e.g. Parquet row groups, SQLite tables)',
  searchPlaceholder: 'Search all result rows',
  searchAria: 'Search across all result rows',
  filterColumnAria: 'Filter column',
  filterOpAria: 'Filter operator',
  filterOps: {
    contains: 'contains',
    eq: '=',
    neq: '≠',
    gt: '>',
    gte: '≥',
    lt: '<',
    lte: '≤',
    is_null: 'is null',
    is_not_null: 'is not null'
  },
  filterValuePlaceholder: 'Filter value',
  filterValueAria: 'Column filter value',
  addFilter: 'Filter',
  addFilterTitle: 'Add column filter',
  filterChipsPrefix: 'Filters:',
  removeFilterTitle: 'Remove filter',
  clearFilters: 'Clear filters',
  schemaToolbar: 'Schema',
  schemaToolbarTitle: 'View result columns, types, and nullability',
  statsToolbar: 'Stats',
  statsToolbarTitle: 'View summary statistics (min/max/null %/avg, etc.)',
  copyPage: 'Copy page',
  copyPageTitle: 'Copy the current page as tab-separated text',
  exportAria: 'Export results',
  exportTitle: 'Export current page or full result',
  exportPlaceholder: 'Export…',
  exportGroupPage: 'Current page',
  exportPageCsv: 'Page CSV',
  exportPageJson: 'Page JSON',
  exportPageTsv: 'Page TSV',
  exportGroupAll: 'Full result',
  exportAllCsv: 'All CSV',
  exportAllJson: 'All NDJSON',
  exportAllParquet: 'All Parquet',
  gutterTitle: 'Drag to resize editor height',
  resultAria: 'Query results',

  statusIdle: (shortcut) => `Ready. Press ${shortcut} to run; runs selection if text is selected.`,
  statusRunning: (elapsed) => `Running… ${elapsed}`,
  statusDone: (rows, cols, elapsed, engine) => `${rows} rows · ${cols} cols · ${elapsed} · ${engine} engine`,
  statusFailed: (elapsed) => `Query failed · ${elapsed}`,
  statusCancelled: 'Cancelled.',

  sortByTitle: (column, direction) =>
    direction === undefined
      ? `Sort by ${column}`
      : `Sort by ${column} (${direction === 'asc' ? 'ascending' : 'descending'}); click again to change`,
  resultSchemaHeading: (cols) => `${cols} columns in this result (Schema)`,
  backToRows: 'Back to rows',
  readingSchema: 'Reading column schema…',
  schemaColName: 'Column',
  schemaColType: 'Type',
  schemaColNullable: 'Nullable',
  schemaColKey: 'Key',
  schemaColDefault: 'Default',
  resultStatsHeading: (rows) => `Summary statistics (based on ${rows} rows)`,
  computingStats: 'Computing column statistics…',
  queryFailedTitle: 'Query failed',
  resultRunning: 'Running…',
  resultCancelled: 'Query cancelled.',
  resultEmptyPrompt: (shortcut) => `Run a query (${shortcut}) to see results here.`,
  batchLimitCallout: (kind, limit, offset, hasOffset, startRow, endRow) => {
    const offsetClause = hasOffset ? ` OFFSET ${offset}` : ''
    const reason =
      kind === 'safety'
        ? `No LIMIT specified; safety cap applied (LIMIT ${limit}${offsetClause})`
        : `No LIMIT specified; auto-limit applied (LIMIT ${limit}${offsetClause})`
    return `${reason}: showing rows ${startRow}–${endRow} in this batch. Page through, load the next batch, or adjust the limit.`
  },
  prevBatch: 'Prev batch',
  nextBatch: (limit) => `Next batch (+${limit})`,
  batchLimitAria: 'Adjust row limit',
  batchLimitOption: (count) => `Limit ${count} rows`,
  firstPage: 'First page',
  prevPage: 'Prev',
  pageNumberAria: 'Page number',
  pageCountOf: (count) => `of ${count}`,
  nextPage: 'Next',
  lastPage: 'Last page',
  moreRows: 'More rows',
  moreRowsTitle: 'Fetch remaining rows omitted from this page due to transport size',
  rowsPerPageLabel: ' Rows/page ',
  rowsPerPageAria: 'Rows per page',
  rowsPerPageOption: (count) => `${count} rows`,
  pagerRowsRange: (from, to, total) => `Rows ${from}–${to} of ${total}`,
  pagerMoreError: (error) => `Failed to load more rows: ${error}`,
  pagerSummary: (rowsRange, cols, page, pageCount) => `${rowsRange} · ${cols} cols · Page ${page} / ${pageCount}`,
  runAgain: 'Run again',
  loadingPage: (page) => `Loading page ${page}…`,
  pageLoadFailedTitle: 'Failed to load page',
  noRowsReturned: 'The query returned no rows.',
  statementExecutedNoRows: 'Statement executed; no rows returned.',
  backToResult: 'Back to result',
  readingFile: 'Reading file…',
  fileUnreadableTitle: 'Could not read file',
  moreRowsNotShown: (count) => `${count} more rows not shown.`,

  detailAria: 'Cell value',
  detailTitle: (name, type, length) => `${name} · ${type} · ${length} characters`,
  engineDialogTitle: 'Query Engine',
  engineInputLabel: 'DuckDB on that machine',
  engineInputPlaceholder: 'Leave empty to auto-detect',
  engineResetAuto: 'Reset to auto',
  engineLocalDefault: 'This workspace is on this computer.',
  engineWhereRemote: (hostId) => `This workspace is on ${hostId}; queries run on that machine.`,
  engineHintMachine: 'Using the path set for this machine. Leave empty to auto-detect.',
  engineHintSetting: (engine) => `No machine-specific path set; using ${engine} from Settings. Enter a path for this machine or leave empty to auto-detect.`,
  engineHintFound: 'Leave empty to auto-detect DuckDB on that machine (~/.duckdb/cli/latest, ~/.local/bin, /usr/local/bin, /usr/bin, etc.).',
  sshDialogAria: 'Remote Data Sources',
  sshDialogTitle: 'Remote Data Sources (query remotely on demand without downloading full files or reading ~/.ssh/config)',
  sshHostLabel: 'Server Host / IP *',
  sshHostPlaceholder: 'e.g. 192.0.2.10 or db.example.com',
  sshUserLabel: 'Username',
  sshUserPlaceholder: 'e.g. root or ubuntu',
  sshPortLabel: 'Port (optional)',
  sshKeyLabel: 'Private key path (optional)',
  sshKeyPlaceholder: 'e.g. ~/.ssh/id_ed25519 (leave empty for default)',
  sshPathLabel: 'Remote directory path *',
  sshPathPlaceholder: 'e.g. /data/lake or ~',
  sshDuckdbLabel: 'Remote DuckDB path (optional)',
  sshDuckdbPlaceholder: 'Leave empty to auto-detect',
  sshSaveAndConnect: 'Save & Connect',
  sshDiscovering: 'Discovering connected Orca remote environments…',
  sshEmpty: 'No connected Orca remote environments found. Enter a server host, username, and remote directory below to connect directly.',
  sshTagOrca: 'Orca Env',
  sshTagSaved: 'Saved',
  remoteBadgePrefix: 'Remote',

  noticeCopied: 'Copied current page to clipboard.',
  noticeCopyUnavailable: 'Clipboard is unavailable here; select cells manually to copy.',
  noticeNoSaveDialog: 'This Orca version cannot save files from an editor.',
  noticeExportedPage: (name) => `Exported current page to ${name}.`,
  noticeSaveCancelled: 'Save cancelled.',
  noticeSwitchedSsh: (label) => `Switched to remote server: ${label}`,
  noticeExportFailed: (error) => `Could not export result: ${error}`,
  noticeExportRemote: (path) => `Remote workspace: result written on that machine to ${path}`,
  noticeExportTooLarge: (size, path) => `Result is ${size} (over the save dialog limit); saved to ${path}`,
  noticeExportReadBackFailed: (error) => `Could not read back exported result: ${error}`,
  noticeSavedFile: (name) => `Saved ${name}.`,
  noticeEngineReadFailed: (error) => `Could not read engine settings: ${error}`,
  noticeEngineSaved: (engine) => `This machine now uses ${engine}.`,
  noticeEngineReset: 'This machine will auto-detect DuckDB.',
  noticeEngineSaveFailed: (error) => `Could not save: ${error}`,
  noticeSshSaveFailed: (error) => `Could not save remote connection: ${error}`,
  noticeSshDeleteFailed: (error) => `Could not delete remote connection: ${error}`,
  noticeBackLocal: 'Switched back to local workspace.',
  noticeFileOpened: (path) => `Opened ${path} (editing SQL will not modify the data file).`,
  noticeFileOpenedStaged: 'Loaded file contents directly (read-only copy; original file is never modified). Use the sidebar to pick a workspace or connect Remote for sibling files.',
  noticeFileReloaded: (path) => `Reloaded from disk: ${path}`,
  bootErrorQuery: (error) => `Data Workbench could not start: ${error}`,

  completionsAria: 'Completions',
  completionDataFile: 'Data file',
  completionColumn: 'Column',
  completionSql: 'SQL',

  fileSearchingTitle: 'Finding this file in the workspace…',
  fileSearchingBody: 'Its bytes are known, but its workspace folder is not yet identified.',
  fileFoundSub: (kind, size) => `${kind} · ${size} · in this workspace`,
  fileSaveAsQuery: 'Save as query document',
  fileInspecting: 'Reading schema and metadata…',
  fileConflictTitle: 'Multiple files match',
  fileConflictBody: (count, size) => `Found ${count} files of ${size} in this workspace with identical size and head/tail bytes.`,
  fileConflictHint: 'Pick one of the matching paths below to open and query it right away:',
  fileSelectTable: 'Select table',
  filePreviewHeading: 'Data preview (LIMIT-paged)',
  fileRowsError: (error) => `Could not read rows: ${error}`,
  fileReading: 'Reading…',
  fileNoRows: 'This file has no rows.',
  fileRowsMetaOnDemand: (start, end) => `Rows ${start}–${end} (paged on demand)`,
  fileRowsMetaTotal: (start, end, total) => `Rows ${start}–${end} of ${total}`,
  fileFailedTitle: 'Could not read this file',
  fileChooseWorkspaceTitle: 'Which workspace is this file in?',
  fileChooseWorkspaceBody: 'Choose a workspace to search for this file.',
  fileTooLargeTitle: 'This file is too large to open directly',
  fileTooLargeBody: (size, max) => `${size} exceeds the ${max} limit for direct data file preview, because opening directly reads the entire file first.`,
  fileTooLargeHint: 'Write a .duck.sql query instead: it reads the file in place at any size.',
  filePageReadFailed: 'Could not read data page.',
  fileQueryCancelled: 'The query was cancelled.',
  fileTimeoutError: (label, seconds) => `${label} timed out (over ${seconds}s). Click Retry.`,
  fileOpLocate: 'Locating file in workspace',
  fileOpInspect: 'Reading schema and metadata',
  fileOpStartPreview: 'Starting preview query',
  fileOpReadPage: 'Reading data page',
  fileOpPreview: 'Loading data preview',
  fileRenderInspectError: (error) => `Failed to render schema and metadata: ${error}`,
  fileRenderRowsError: (error) => `Failed to render preview table: ${error}`,
  bootErrorFile: (error) => `Data Workbench could not open this file: ${error}`,

  unlocatedNoWorkspaceTitle: 'This file is not in any workspace',
  unlocatedNoWorkspaceBody: (size) => `A ${size} data file outside a workspace cannot be located here: the query engine only reads folders open in Orca.`,
  unlocatedNoWorkspaceHint: 'Open its folder as a workspace in Orca first, then open this file again.',
  unlocatedRemoteTitle: 'This workspace is on another machine',
  unlocatedRemoteBody: 'Locating a file by its bytes requires walking the folder, which this computer cannot access on that machine.',
  unlocatedRemoteHint: 'Use a .duck.sql query instead: open a query in that remote workspace with paths relative to its root.',
  unlocatedUnknownTitle: 'Orca no longer lists this workspace',
  unlocatedUnknownBody: 'The folder for this file could not be found. If it is on another Orca environment, that workspace does not appear in the local list.',
  unlocatedUnknownHint: 'Reopen the file from its workspace, or click Remote to connect directly and write a .duck.sql query with the file path.',
  unlocatedUnreadableTitle: 'Workspace folder could not be read',
  unlocatedUnreadableBody: 'The folder containing this file does not exist or cannot be opened.',
  unlocatedUnreadableHint: 'Check that the folder still exists, or write a .duck.sql query with the file path.',
  notFoundTitle: 'Could not find this file in the workspace',
  notFoundBodyTruncated: (size) => `No matching ${size} file was found under the workspace root, though scanning stopped early and more folders may exist.`,
  notFoundBodyComplete: (size) => `No matching ${size} file was found under the workspace root. It may be outside the workspace or changed since it was opened.`,
  notFoundHint: 'Write a .duck.sql query with the file path instead: relative paths resolve from the workspace root.'
}


export function messages(): Messages {
  return EN
}
