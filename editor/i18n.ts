// Bilingual (Chinese / English) UI catalog and locale helpers shared by the query editor
// and the data-file viewer. All keys are typed so zh and en stay in strict parity.

import type { ColumnFilterOp, FilesOutput } from '../src/protocol'

export type Locale = 'zh' | 'en'
export type LanguagePreference = 'auto' | Locale

/** Resolves the effective UI locale from a saved preference and Orca's host BCP-47 locale. */
export function resolveLocale(preference: unknown, hostLocale?: string | null): Locale {
  if (preference === 'zh' || preference === 'en') return preference
  const candidate =
    typeof hostLocale === 'string' && hostLocale.trim() !== ''
      ? hostLocale.trim()
      : typeof navigator !== 'undefined' && typeof navigator.language === 'string'
        ? navigator.language.trim()
        : ''
  if (candidate === '') return 'zh'
  return /^zh\b/i.test(candidate) ? 'zh' : 'en'
}

export interface Messages {
  // Language switcher & common controls
  langSwitchAria: string
  langZhTitle: string
  langEnTitle: string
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

const ZH: Messages = {
  langSwitchAria: '切换界面语言',
  langZhTitle: '切换为中文',
  langEnTitle: 'Switch to English',
  close: '关闭',
  save: '保存',
  connect: '连接',
  delete: '删除',
  retry: '重试',
  loading: '加载中…',
  unknownError: '未知错误',

  dataFiles: '数据文件',
  sshRemote: '远端服务器',
  sshRemoteTitle: '连接远端服务器（复用 Orca 已连接环境或直连服务器，不读取 ~/.ssh/config）',
  refresh: '刷新',
  refreshTitle: '重新扫描工作区里的数据文件',
  local: '本地',
  backLocalTitle: '切回本地工作区',
  filterFilesPlaceholder: '筛选文件',
  filterFilesAria: '筛选数据文件',
  treeAria: '数据文件',
  preview: '预览',
  previewFileTitle: (path) => `按 LIMIT 分批快速预览 ${path}`,
  rowSchema: 'Schema',
  inspectFileTitle: (path) => `查看 ${path} 的结构与元数据`,
  chooseWorkspacePrompt: '选择一个工作区来列出它的数据文件：',
  listingFiles: '正在列出数据文件…',
  listFilesFailed: (error) => `无法列出数据文件：${error}`,
  locatingWorkspace: '正在定位工作区…',
  noDataFiles: '这个工作区里没有找到 Parquet、CSV、TSV、JSON、NDJSON、Avro、SQLite 或 DuckDB 文件。',
  filesTruncated: (count) => `列出到 ${count} 个文件就停了，可能还有更多。`,
  fileNotes: {
    'no-workspace': () => '这个文件不在任何工作区里，因此没有数据文件可列出。',
    'unknown-workspace': () =>
      'Orca 不再列出这个工作区。若它在另一台远端服务器上，请点击上方“远端服务器”直接连接该环境。',
    'remote-workspace': () => '这个工作区在另一台机器上。请在设置里填写那台机器的 DuckDB CLI 路径，或确认那个 Orca 版本支持终端访问。',
    'workspace-folder-not-found': (root) => `找不到工作区文件夹：${root ?? ''}`,
    'workspace-folder-unreadable': (root) => `无法读取工作区文件夹：${root ?? ''}`
  },

  toggleSideTitle: '显示或隐藏数据文件',
  run: '运行',
  runTitle: (shortcut) => `运行查询，或只运行选中的部分（${shortcut}）`,
  cancel: '取消',
  cancelTitle: '停止正在运行的查询',
  autoLimit: '自动 LIMIT',
  autoLimitTitle: '给没有 LIMIT 的查询加一个 LIMIT，避免一条全表 SELECT 撑爆内存',
  engine: '引擎',
  engineTitle: '查看或更改这个工作区用的查询引擎',
  saveSql: '保存 SQL',
  saveSqlTitle: '将当前 SQL 另存为 .duck.sql 查询文档（不会修改原数据文件）',
  fileInfoBtn: '文件信息',
  fileInfoTitle: '查看当前数据文件的结构与元数据（如 Parquet 行组、SQLite 表）',
  searchPlaceholder: '全局搜索结果行',
  searchAria: '在结果的所有行中搜索',
  filterColumnAria: '筛选列',
  filterOpAria: '筛选条件',
  filterOps: {
    contains: '包含',
    eq: '=',
    neq: '≠',
    gt: '>',
    gte: '≥',
    lt: '<',
    lte: '≤',
    is_null: '为空',
    is_not_null: '非空'
  },
  filterValuePlaceholder: '筛选值',
  filterValueAria: '列筛选值',
  addFilter: '列筛选',
  addFilterTitle: '添加列筛选条件',
  filterChipsPrefix: '列筛选：',
  removeFilterTitle: '移除该列筛选',
  clearFilters: '清除筛选',
  schemaToolbar: '结构',
  schemaToolbarTitle: '查看结果的各列、类型与可空性',
  statsToolbar: '统计',
  statsToolbarTitle: '查看结果的基础统计信息（min/max/空值率/均值等）',
  copyPage: '复制本页',
  copyPageTitle: '把本页复制成制表符分隔的文本',
  exportAria: '导出结果',
  exportTitle: '导出当前页或全部结果',
  exportPlaceholder: '导出…',
  exportGroupPage: '导出当前页',
  exportPageCsv: '本页 CSV',
  exportPageJson: '本页 JSON',
  exportPageTsv: '本页 TSV',
  exportGroupAll: '导出全部结果',
  exportAllCsv: '全部 CSV',
  exportAllJson: '全部 NDJSON',
  exportAllParquet: '全部 Parquet',
  gutterTitle: '拖动可调整编辑器高度',
  resultAria: '查询结果',

  statusIdle: (shortcut) => `就绪。按 ${shortcut} 运行；选中一段时只运行它。`,
  statusRunning: (elapsed) => `运行中… ${elapsed}`,
  statusDone: (rows, cols, elapsed, engine) => `${rows} 行 · ${cols} 列 · ${elapsed} · ${engine} 引擎`,
  statusFailed: (elapsed) => `查询失败 · ${elapsed}`,
  statusCancelled: '已取消。',

  sortByTitle: (column, direction) =>
    direction === undefined
      ? `按 ${column} 排序`
      : `按 ${column} 排序（当前${direction === 'asc' ? '升序' : '降序'}）；再次点击切换`,
  resultSchemaHeading: (cols) => `这个结果的 ${cols} 列（Schema）`,
  backToRows: '返回数据',
  readingSchema: '正在读取各列结构…',
  schemaColName: '列名',
  schemaColType: '数据类型',
  schemaColNullable: '可空',
  schemaColKey: '键',
  schemaColDefault: '默认值',
  resultStatsHeading: (rows) => `基础统计信息（基于当前查询的 ${rows} 行）`,
  computingStats: '正在计算各列统计信息…',
  queryFailedTitle: '查询失败',
  resultRunning: '运行中…',
  resultCancelled: '查询已取消。',
  resultEmptyPrompt: (shortcut) => `查询运行后结果显示在这里（${shortcut}）。`,
  batchLimitCallout: (kind, limit, offset, hasOffset, startRow, endRow) => {
    const offsetClause = hasOffset ? ` OFFSET ${offset}` : ''
    const reason =
      kind === 'safety'
        ? `未写 LIMIT，已启用防 OOM 安全上限（LIMIT ${limit}${offsetClause}）`
        : `未写 LIMIT，已自动分批限制（LIMIT ${limit}${offsetClause}）`
    return `${reason}：当前批次展示第 ${startRow}–${endRow} 行。可翻页、切换下一批或调整上限。`
  },
  prevBatch: '上一批',
  nextBatch: (limit) => `下一批 (+${limit})`,
  batchLimitAria: '调整安全上限',
  batchLimitOption: (count) => `上限 ${count} 行`,
  firstPage: '第一页',
  prevPage: '上一页',
  pageNumberAria: '页码',
  pageCountOf: (count) => `共 ${count} 页`,
  nextPage: '下一页',
  lastPage: '最后一页',
  moreRows: '更多行',
  moreRowsTitle: '取出本页因太大而未能一次发送的行',
  rowsPerPageLabel: ' 每页行数 ',
  rowsPerPageAria: '每页行数',
  rowsPerPageOption: (count) => `${count} 行`,
  pagerRowsRange: (from, to, total) => `第 ${from}–${to} 行，共 ${total} 行`,
  pagerMoreError: (error) => `更多行加载失败：${error}`,
  pagerSummary: (rowsRange, cols, page, pageCount) => `${rowsRange} · ${cols} 列 · 第 ${page} / ${pageCount} 页`,
  runAgain: '重新运行',
  loadingPage: (page) => `正在加载第 ${page} 页…`,
  pageLoadFailedTitle: '这一页加载失败',
  noRowsReturned: '查询没有返回任何行。',
  statementExecutedNoRows: '语句已执行，不返回行。',
  backToResult: '返回结果',
  readingFile: '正在读取文件…',
  fileUnreadableTitle: '文件无法读取',
  moreRowsNotShown: (count) => `另有 ${count} 行未显示。`,

  detailAria: '单元格详情',
  detailTitle: (name, type, length) => `${name} · ${type} · ${length} 个字符`,
  engineDialogTitle: '查询引擎',
  engineInputLabel: '那台机器上的 DuckDB',
  engineInputPlaceholder: '留空：自动查找',
  engineResetAuto: '恢复自动',
  engineLocalDefault: '这个工作区在本机上。',
  engineWhereRemote: (hostId) => `工作区在 ${hostId} 上，查询在那台机器上运行。`,
  engineHintMachine: '这台机器用你填的路径。留空可恢复自动查找。',
  engineHintSetting: (engine) => `这台机器还没有自己的设置，正在用设置里的 ${engine}。填一个只属于这台机器的路径，或清空以自动查找。`,
  engineHintFound: '留空：插件会在这台机器上自动查找 DuckDB（~/.duckdb/cli/latest、~/.local/bin、/usr/local/bin、/usr/bin 等）。',
  sshDialogAria: '远端数据源',
  sshDialogTitle: '远端数据源（按需在远端查询并分批拉取，不下载整文件，不读取 ~/.ssh/config）',
  sshHostLabel: '服务器地址 / IP *',
  sshHostPlaceholder: '例如 192.0.2.10 或 db.example.com',
  sshUserLabel: '用户名',
  sshUserPlaceholder: '例如 root 或 ubuntu',
  sshPortLabel: '端口（可选）',
  sshKeyLabel: '私钥路径（可选）',
  sshKeyPlaceholder: '例如 ~/.ssh/id_ed25519（留空用默认密钥）',
  sshPathLabel: '远端目录路径 *',
  sshPathPlaceholder: '例如 /data/lake 或 ~',
  sshDuckdbLabel: '远端 DuckDB 路径（可选）',
  sshDuckdbPlaceholder: '留空自动查找',
  sshSaveAndConnect: '保存并连接',
  sshDiscovering: '正在发现 Orca 已连接的远端环境…',
  sshEmpty: '未发现已连接的 Orca 远端环境，可在下方直接填写服务器地址、用户名与远端目录进行直连。',
  sshTagOrca: 'Orca 环境',
  sshTagSaved: '已保存',
  remoteBadgePrefix: '远端',

  noticeCopied: '已把本页复制到剪贴板。',
  noticeCopyUnavailable: '这里用不了剪贴板；请手动选中单元格再复制。',
  noticeNoSaveDialog: '这个 Orca 版本无法从编辑器里保存文件。',
  noticeExportedPage: (name) => `已导出当前页 ${name}。`,
  noticeSaveCancelled: '已取消保存。',
  noticeSwitchedSsh: (label) => `已切换到远端服务器：${label}`,
  noticeExportFailed: (error) => `导出失败：${error}`,
  noticeExportRemote: (path) => `远端工作区：结果已写入那台机器上的 ${path}`,
  noticeExportTooLarge: (size, path) => `结果有 ${size}，超过保存对话框的上限，已保存到 ${path}`,
  noticeExportReadBackFailed: (error) => `读取导出文件失败：${error}`,
  noticeSavedFile: (name) => `已保存 ${name}。`,
  noticeEngineReadFailed: (error) => `读不到引擎设置：${error}`,
  noticeEngineSaved: (engine) => `这台机器改用 ${engine}。`,
  noticeEngineReset: '这台机器改为自动查找 DuckDB。',
  noticeEngineSaveFailed: (error) => `没能保存：${error}`,
  noticeSshSaveFailed: (error) => `保存远端连接失败：${error}`,
  noticeSshDeleteFailed: (error) => `删除远端连接失败：${error}`,
  noticeBackLocal: '已切回本地工作区。',
  noticeFileOpened: (path) => `已打开 ${path}（编辑 SQL 不会修改原数据文件）。`,
  noticeFileOpenedStaged: '已直接加载当前文件内容（只读临时副本，不会修改原文件）。如需浏览同目录或远端文件，可在左侧选择工作区或连接“远端服务器”。',
  noticeFileReloaded: (path) => `文件已从磁盘更新：${path}`,
  bootErrorQuery: (error) => `数据工作台无法启动：${error}`,

  completionsAria: '代码补全',
  completionDataFile: '数据文件',
  completionColumn: '列',
  completionSql: 'SQL',

  fileSearchingTitle: '正在工作区里查找这个文件…',
  fileSearchingBody: '它的字节是已知的，但它来自哪个文件夹还不知道。',
  fileFoundSub: (kind, size) => `${kind} · ${size} · 位于当前工作区`,
  fileSaveAsQuery: '保存为查询文档',
  fileInspecting: '正在读取结构与元数据…',
  fileConflictTitle: '有多个文件匹配',
  fileConflictBody: (count, size) => `这个工作区里有 ${count} 个 ${size} 的文件，大小和首尾都相同。`,
  fileConflictHint: '选择下方任意一个路径，立即在上方查询编辑器中打开并查询：',
  fileSelectTable: '选择数据表',
  filePreviewHeading: '数据预览（按 LIMIT 分批读取）',
  fileRowsError: (error) => `无法读取这些行：${error}`,
  fileReading: '正在读取…',
  fileNoRows: '这个文件没有行。',
  fileRowsMetaOnDemand: (start, end) => `第 ${start}–${end} 行（按需分页，未加载全表）`,
  fileRowsMetaTotal: (start, end, total) => `第 ${start}–${end} 行，共 ${total} 行`,
  fileFailedTitle: '这个文件无法读取',
  fileChooseWorkspaceTitle: '这个文件属于哪个工作区？',
  fileChooseWorkspaceBody: '检索器不知道这个文件在哪个文件夹里。选一个工作区，就在它的文件里查找。',
  fileTooLargeTitle: '这个文件太大，不能用这种方式打开',
  fileTooLargeBody: (size, max) => `${size} 超过了数据文件直接打开的 ${max} 上限，因为要先读入整个文件才能找到它。`,
  fileTooLargeHint: '改为写一个 .duck.sql 查询：它直接在原地读文件，多大都可以。',
  filePageReadFailed: '无法读取数据页。',
  fileQueryCancelled: '查询已取消。',
  fileTimeoutError: (label, seconds) => `${label}超时（超过 ${seconds} 秒），请点击重试。`,
  fileOpLocate: '在工作区中定位文件',
  fileOpInspect: '读取结构与元数据',
  fileOpStartPreview: '启动预览查询',
  fileOpReadPage: '读取数据页',
  fileOpPreview: '读取数据预览',
  fileRenderInspectError: (error) => `渲染结构与元数据失败：${error}`,
  fileRenderRowsError: (error) => `渲染预览表格失败：${error}`,
  bootErrorFile: (error) => `数据工作台无法打开这个文件：${error}`,

  unlocatedNoWorkspaceTitle: '这个文件不在任何工作区里',
  unlocatedNoWorkspaceBody: (size) => `工作区之外的 ${size} 数据文件无法从这里找到：查询引擎只读取 Orca 打开着的文件夹。`,
  unlocatedNoWorkspaceHint: '先把所在文件夹作为工作区在 Orca 中打开，再打开这个文件。',
  unlocatedRemoteTitle: '这个工作区在另一台机器上',
  unlocatedRemoteBody: '按内容查找文件需要遍历文件夹，而这台机器看不到那台机器上的文件夹。',
  unlocatedRemoteHint: '改用 .duck.sql 查询：在那台机器的工作区里打开查询，路径从它的工作区根目录开始。',
  unlocatedUnknownTitle: 'Orca 已不再列出这个工作区',
  unlocatedUnknownBody: '找不到这个文件所属的文件夹。若它在另一台 Orca 服务器（environment）上，那台机器上的工作区不会出现在这里的列表里。',
  unlocatedUnknownHint: '从工作区里重新打开文件，或点击“远端服务器”连接那台机器，再写一个带路径的 .duck.sql 查询。',
  unlocatedUnreadableTitle: '工作区文件夹无法读取',
  unlocatedUnreadableBody: '这个文件所属的文件夹不存在，或无法打开。',
  unlocatedUnreadableHint: '确认该文件夹仍然存在，或写一个带路径的 .duck.sql 查询。',
  notFoundTitle: '在工作区里找不到这个文件',
  notFoundBodyTruncated: (size) => `工作区根目录下没有与它匹配的 ${size} 文件，但扫描提前停止了，未扫到的文件夹里可能还有。`,
  notFoundBodyComplete: (size) => `工作区根目录下没有与它匹配的 ${size} 文件。它可能在工作区之外，也可能自打开以来已被改动。`,
  notFoundHint: '改为写一个 .duck.sql 查询，在其中写上文件路径：相对路径从工作区根目录开始。'
}

const EN: Messages = {
  langSwitchAria: 'Switch interface language',
  langZhTitle: '切换为中文',
  langEnTitle: 'Switch to English',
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

export const MESSAGES: Record<Locale, Messages> = { zh: ZH, en: EN }

export function messages(locale: Locale): Messages {
  return MESSAGES[locale]
}

const WORKER_PAIRS: ReadonlyArray<[zh: string, en: string]> = [
  ['这个结果属于另一个编辑器标签页。', 'This result belongs to another editor tab.'],
  ['这个结果已不可用，请重新运行查询。', 'This result is no longer available. Run the query again.'],
  ['查询还在运行。', 'The query is still running.'],
  ['这条语句不返回行，因此没有列。', 'This statement returns no rows, so it has no columns.'],
  ['这条语句不返回行，因此没有统计信息。', 'This statement returns no rows, so it has no statistics.'],
  ['当前引擎暂不支持统计摘要。', 'The current engine does not support summary statistics yet.'],
  ['语句已执行，不返回行。', 'The statement ran. It returns no rows.'],
  ['查询已取消，请重新运行。', 'The query was cancelled. Run it again.'],
  ['查询失败，请修改后重新运行。', 'The query failed. Fix it and run it again.'],
  ['这个文件不在任何工作区里。', 'This file is not in any workspace.'],
  ['Orca 不再列出这个工作区。', 'Orca no longer lists this workspace.'],
  ['这个工作区在本机上，查询用本机的引擎。', 'This workspace is on this computer and uses the local engine.'],
  ['无法列出数据文件。', 'Could not list data files.'],
  ['无法读取数据页。', 'Could not read data page.'],
  ['查询已取消。', 'The query was cancelled.']
]

const FILE_OP_PAIRS: ReadonlyArray<[zh: string, en: string]> = [
  ['在工作区中定位文件', 'Locating file in workspace'],
  ['读取结构与元数据', 'Reading schema and metadata'],
  ['启动预览查询', 'Starting preview query'],
  ['读取数据页', 'Reading data page'],
  ['读取数据预览', 'Loading data preview']
]

const INSPECT_TITLES: ReadonlyArray<[zh: string, en: string]> = [
  ['列结构', 'Columns'],
  ['Parquet 文件信息', 'Parquet file'],
  ['行组', 'Row groups'],
  ['键值元数据', 'Key-value metadata'],
  ['物理结构', 'Schema (physical)'],
  ['数据表', 'Tables'],
  ['表与视图', 'Tables & Views'],
  ['SQLite 信息', 'SQLite Info'],
  ['统计摘要', 'Summary Statistics']
]

/** Translates known worker-side status/unavailable messages into the active UI locale. */
export function localizeWorkerMessage(text: string, locale: Locale): string {
  const timeoutMatch = /^列举数据文件超时（超过 (\d+) 秒），请检查目录规模或网络连接后重试。$/.exec(text)
  if (timeoutMatch) {
    return locale === 'en'
      ? `Listing data files timed out (over ${timeoutMatch[1]}s). Check directory size or network connection and retry.`
      : text
  }
  const fileTimeoutZh = /^(.+)超时（超过 (\d+) 秒），请点击重试。$/.exec(text)
  if (fileTimeoutZh) {
    const [, op, secs] = fileTimeoutZh
    const pair = FILE_OP_PAIRS.find(([zh]) => zh === op)
    if (pair) return locale === 'en' ? EN.fileTimeoutError(pair[1], Number(secs)) : text
  }
  const fileTimeoutEn = /^(.+) timed out \(over (\d+)s\)\. Click Retry\.$/.exec(text)
  if (fileTimeoutEn) {
    const [, op, secs] = fileTimeoutEn
    const pair = FILE_OP_PAIRS.find(([, en]) => en === op)
    if (pair) return locale === 'zh' ? ZH.fileTimeoutError(pair[0], Number(secs)) : text
  }
  for (const [zh, en] of WORKER_PAIRS) {
    if (text === zh || text === en) return locale === 'zh' ? zh : en
  }
  return text
}

/** Translates standard inspect metadata table headings into the active UI locale. */
export function localizeInspectTitle(title: string, locale: Locale): string {
  for (const [zh, en] of INSPECT_TITLES) {
    if (title === zh || title === en) return locale === 'zh' ? zh : en
  }
  return title
}

/** Normalizes known SSH discovery status suffixes like `(已连接)` for the active UI locale. */
export function localizeSshLabel(label: string, locale: Locale): string {
  if (locale === 'en') return label.replace(/\s*\(已连接\)$/, ' (connected)')
  return label.replace(/\s*\(connected\)$/i, ' (已连接)')
}
