// What the editor shows: the workspace's data files, the toolbar, and the result. It draws
// whatever the snapshot in editor/controller.ts says, and reports what the person did through
// ViewActions. Text from data always goes in with textContent, never as markup.
import type {
  Cell,
  ColumnFilter,
  ColumnFilterOp,
  DataFile,
  ExportFormat,
  InspectOutput,
  PageOutput,
  RemoteEngineOutput,
  SaveSshProfileInput,
  SshSource
} from '../src/protocol'
import type { Snapshot } from './controller'
import { MAX_DIRECT_BYTES } from './datafile'
import type { CellDetail } from './detail'
import { cellDetail } from './detail'
import { emptyLocateAnswer, type DataFileBanner } from './file-opener'
import { cellText, formatBytes, formatCount, formatMs, isNumericType, kindLabel, workspaceChoiceLabel } from './format'
import { localizeInspectTitle, localizeSshLabel, localizeWorkerMessage, messages, type Locale } from './i18n'
import { buildTree, filterFiles, visibleRows } from './tree'

export type PageExportFormat = 'csv' | 'json' | 'tsv'

export interface ViewActions {
  run(): void
  /** Re-runs the current SQL with a specific batch limit/offset (for walking large results safely). */
  runBatch(options: { limit?: number; offset?: number }): void
  cancel(): void
  /** Opens one page of the result; 1 is the first. */
  open(page: number): void
  pageSize(size: number): void
  /** Adds the rows a shortened page left out. */
  more(): void
  /** Puts a file's reader snippet into the query. */
  pick(file: DataFile): void
  /** Immediately runs a safe LIMIT-capped preview query on the file. */
  preview(file: DataFile): void
  refresh(): void
  /** Sorts the whole result by a column, as the header was clicked. */
  sort(column: string): void
  /** Keeps only the rows that contain the text; blank keeps all of them. */
  search(text: string): void
  /** Sets column-level filters applied before LIMIT/OFFSET. */
  setFilters(filters: ColumnFilter[]): void
  /** Turns the automatic LIMIT on or off, and says so. */
  autoLimit(on: boolean): void
  /** Puts the page on show on the clipboard as tab-separated text. */
  copy(): void
  /** Shows one cell in full. */
  detail(column: { name: string; type: string }, text: string): void
  /** Shows a file's schema and Parquet/SQLite/DuckDB metadata instead of the result. */
  inspect(file: DataFile): void
  /** Leaves the file inspector and shows the result again. */
  closeInspect(): void
  /** Writes the whole result to a file, by way of the save dialog. */
  exportResult(format: ExportFormat): void
  /** Exports only the current visible query page locally via save dialog (works for SSH too). */
  exportPage(format: PageExportFormat): void
  /** Reads the columns of the result on show, for its schema view. */
  loadSchema(): void
  /** Computes basic summary statistics (`SUMMARIZE`) for the result on show. */
  loadStats(): void
  /** Lists a workspace the person picked, when the frame could not name one itself. */
  chooseWorkspace(id: string): void
  /** Asks for the engine's state, to show it in the popup. */
  openEngine(): void
  /** Gives this machine its own DuckDB path; an empty one forgets it. */
  saveEngine(engine: string): void
  /** Opens the SSH remote host/path selector popup. */
  openSsh(): void
  /** Connects to an existing or custom SSH source without necessarily saving it. */
  connectSsh(source: SaveSshProfileInput): void
  /** Saves a custom SSH profile and connects to it. */
  saveSsh(input: SaveSshProfileInput): void
  /** Deletes a saved SSH profile. */
  deleteSsh(id: string): void
  /** Switches from an SSH target back to the local workspace. */
  backToLocal(): void
  /** Saves the current SQL as a standalone .duck.sql file (shown when opened directly on a data file). */
  saveSql?(): void
  /** Persists a UI language change triggered from the toolbar toggle. */
  setLanguage?(locale: Locale): void
}

export interface View {
  readonly root: HTMLElement
  /** Where the SQL editor draws itself. */
  readonly editorHost: HTMLElement
  /** Current UI locale. */
  readonly locale: Locale
  /** Updates the UI language live without losing query or result state. */
  setLocale(locale: Locale): void
  render(snapshot: Snapshot): void
  /** Shows one sentence about what the editor just did, without touching the run's state. */
  notice(message: string): void
  /** Highlights the directly-opened data file and enables the File Info shortcut. */
  setActiveFile(file: DataFile | null): void
  /** Displays or clears a contextual banner in the result pane (locating, conflict, too-large, etc.). */
  setBanner(banner: DataFileBanner | null): void
  /** Shows one cell in a popup, in full. */
  showDetail(detail: CellDetail): void
  /** Shows a file's schema and metadata in the result area; `null` while it is being read. */
  showInspect(file: DataFile, answer: InspectOutput | null): void
  /** Leaves the file inspector and shows the result again. */
  closeInspect(): void
  /** Shows the engine this workspace uses, and lets the person give that machine a path. */
  showEngine(state: RemoteEngineOutput): void
  /** Shows the SSH remote source picker & custom SSH connection modal. */
  showSsh(sources: SshSource[] | null, error?: string): void
  /** Displays or hides the active SSH target badge in the sidebar. */
  setSshBanner(label: string | null): void
}

export const PAGE_SIZES = [25, 50, 100, 250, 500, 1000, 5000]
const QUICK_LIMITS = [100, 500, 1000, 5000, 10000]

/** Folders open by themselves while the tree stays this small. */
const AUTO_OPEN_UNTIL = 300

const SHORTCUT = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘⏎' : 'Ctrl+⏎'

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

const target = (event: Event, selector: string): HTMLElement | null =>
  (event.target as Element | null)?.closest<HTMLElement>(selector) ?? null

export function createView(actions: ViewActions, options: { pageSize: number; locale?: Locale }): View {
  let locale: Locale = options.locale ?? 'zh'

  const root = el('div', 'dw')
  root.innerHTML = `
    <aside class="dw-side">
      <div class="dw-side-head">
        <span class="dw-side-title"></span>
        <button class="dw-btn dw-ssh-btn" data-act="open-ssh"></button>
        <button class="dw-btn dw-rescan" data-act="refresh"></button>
      </div>
      <div class="dw-ssh-badge dw-hidden">
        <span class="dw-ssh-badge-text"></span>
        <button class="dw-btn dw-back-local" data-act="back-local"></button>
      </div>
      <input class="dw-filter" type="search" spellcheck="false">
      <div class="dw-tree" role="tree"></div>
      <div class="dw-note dw-side-note"></div>
    </aside>
    <main class="dw-main">
      <div class="dw-toolbar">
        <button class="dw-btn dw-toggle" data-act="toggle-side">☰</button>
        <button class="dw-btn dw-btn-run" data-act="run"></button>
        <button class="dw-btn dw-btn-cancel dw-hidden" data-act="cancel"></button>
        <label class="dw-check">
          <input type="checkbox" class="dw-autolimit" checked> <span class="dw-autolimit-label"></span>
        </label>
        <button class="dw-btn dw-save-sql dw-hidden" data-act="save-sql"></button>
        <button class="dw-btn dw-file-info dw-hidden" data-act="inspect-active"></button>
        <button class="dw-btn dw-engine dw-hidden" data-act="engine"></button>
        <span class="dw-status" aria-live="polite"></span>
        <div class="dw-lang-switch" role="group">
          <button type="button" class="dw-lang-opt" data-act="set-lang" data-lang="zh">中</button>
          <button type="button" class="dw-lang-opt" data-act="set-lang" data-lang="en">EN</button>
        </div>
      </div>
      <div class="dw-toolbar dw-toolbar-second">
        <input class="dw-search" type="search" spellcheck="false">
        <span class="dw-col-filter dw-hidden">
          <select class="dw-col-select"></select>
          <select class="dw-op-select">
            <option value="contains"></option>
            <option value="eq">=</option>
            <option value="neq">≠</option>
            <option value="gt">&gt;</option>
            <option value="gte">≥</option>
            <option value="lt">&lt;</option>
            <option value="lte">≤</option>
            <option value="is_null"></option>
            <option value="is_not_null"></option>
          </select>
          <input class="dw-filter-val" type="text" spellcheck="false">
          <button class="dw-btn dw-add-filter" data-act="add-filter"></button>
        </span>
        <button class="dw-btn dw-btn-schema dw-hidden" data-act="schema"></button>
        <button class="dw-btn dw-btn-stats dw-hidden" data-act="stats"></button>
        <button class="dw-btn dw-copy dw-hidden" data-act="copy"></button>
        <select class="dw-export dw-hidden">
          <option value="" class="dw-export-placeholder"></option>
          <optgroup class="dw-export-group-page">
            <option value="page-csv"></option>
            <option value="page-json"></option>
            <option value="page-tsv"></option>
          </optgroup>
          <optgroup class="dw-export-group-all">
            <option value="csv"></option>
            <option value="json"></option>
            <option value="parquet"></option>
          </optgroup>
        </select>
      </div>
      <div class="dw-filter-chips dw-hidden"></div>
      <div class="dw-editor"></div>
      <div class="dw-gutter" data-act="drag"></div>
      <section class="dw-result"></section>
    </main>
    <div class="dw-popup dw-detail-popup dw-hidden" role="dialog" aria-modal="true"><div class="dw-popup-box"><div class="dw-popup-title"></div><pre class="dw-popup-body"></pre><button class="dw-btn dw-popup-close dw-detail-close" data-act="close-popup"></button></div></div>
    <div class="dw-popup dw-engine-popup dw-hidden" role="dialog" aria-modal="true">
      <div class="dw-popup-box">
        <div class="dw-popup-title dw-engine-title"></div>
        <p class="dw-engine-where"></p>
        <label class="dw-engine-field">
          <span class="dw-engine-label dw-engine-input-label"></span>
          <input class="dw-engine-input" type="text" spellcheck="false">
        </label>
        <p class="dw-engine-hint"></p>
        <div class="dw-engine-actions">
          <button class="dw-btn dw-engine-save" data-act="engine-save"></button>
          <button class="dw-btn dw-engine-forget" data-act="engine-forget"></button>
          <button class="dw-btn dw-popup-close dw-engine-close" data-act="close-engine"></button>
        </div>
      </div>
    </div>
    <div class="dw-popup dw-ssh-popup dw-hidden" role="dialog" aria-modal="true">
      <div class="dw-popup-box">
        <div class="dw-popup-title dw-ssh-title"></div>
        <div class="dw-ssh-list"></div>
        <div class="dw-ssh-form">
          <label class="dw-engine-field">
            <span class="dw-engine-label dw-ssh-host-label"></span>
            <input class="dw-engine-input dw-ssh-host" type="text" spellcheck="false">
          </label>
          <label class="dw-engine-field">
            <span class="dw-engine-label dw-ssh-user-label"></span>
            <input class="dw-engine-input dw-ssh-user" type="text" spellcheck="false">
          </label>
          <label class="dw-engine-field">
            <span class="dw-engine-label dw-ssh-port-label"></span>
            <input class="dw-engine-input dw-ssh-port" type="number" min="1" max="65535" placeholder="22">
          </label>
          <label class="dw-engine-field">
            <span class="dw-engine-label dw-ssh-key-label"></span>
            <input class="dw-engine-input dw-ssh-key" type="text" spellcheck="false">
          </label>
          <label class="dw-engine-field">
            <span class="dw-engine-label dw-ssh-path-label"></span>
            <input class="dw-engine-input dw-ssh-path" type="text" spellcheck="false">
          </label>
          <label class="dw-engine-field">
            <span class="dw-engine-label dw-ssh-duckdb-label"></span>
            <input class="dw-engine-input dw-ssh-duckdb" type="text" spellcheck="false">
          </label>
        </div>
        <div class="dw-engine-actions">
          <button class="dw-btn dw-btn-run dw-ssh-connect-btn" data-act="ssh-connect-custom"></button>
          <button class="dw-btn dw-ssh-save-btn" data-act="ssh-save-custom"></button>
          <button class="dw-btn dw-popup-close dw-ssh-close" data-act="close-ssh"></button>
        </div>
      </div>
    </div>`

  const part = <T extends HTMLElement>(selector: string, from: ParentNode = root): T => {
    const found = from.querySelector(selector)
    if (!found) throw new Error(`the editor's own markup is missing ${selector}`)
    return found as T
  }

  const side = part<HTMLElement>('.dw-side')
  const filter = part<HTMLInputElement>('.dw-filter')
  const tree = part<HTMLElement>('.dw-tree')
  const sideNote = part<HTMLElement>('.dw-side-note')
  const runButton = part<HTMLButtonElement>('.dw-btn-run')
  const cancelButton = part<HTMLButtonElement>('.dw-btn-cancel')
  const status = part<HTMLElement>('.dw-status')
  const editorHost = part<HTMLElement>('.dw-editor')
  const gutter = part<HTMLElement>('.dw-gutter')
  const result = part<HTMLElement>('.dw-result')
  const popup = part<HTMLElement>('.dw-detail-popup')

  // What the person chose, which no snapshot carries.
  let filterText = ''
  let expanded = new Set<string>()
  let pageSize = options.pageSize
  let last: Snapshot | null = null
  let listed: DataFile[] | null = null
  let treeKey = ''
  /** A sentence about what the editor just did, on show until the run's state changes. */
  let noticed: string | null = null
  /** The file whose schema is on show, with `null` while it is being read. */
  let inspecting: { file: DataFile; answer: InspectOutput | null } | null = null
  /** Active overlay mode in the result area: rows grid, schema table, or summary stats. */
  let resultMode: 'data' | 'schema' | 'stats' = 'data'
  /** Cached column names for the column filter dropdown. */
  let filterColsKey = ''
  /** Cached discovered SSH sources while the SSH modal is open. */
  let sshSourcesCache: SshSource[] = []
  let lastSshArg: { sources: SshSource[] | null; error?: string } | null = null
  let lastEngineState: RemoteEngineOutput | null = null
  let lastDetailSource: { column: { name: string; type: string }; text: string } | null = null
  let sshBannerLabel: string | null = null
  let activeFile: DataFile | null = null
  let banner: DataFileBanner | null = null

  const saveSqlButton = part<HTMLButtonElement>('.dw-save-sql')
  saveSqlButton.classList.toggle('dw-hidden', actions.saveSql === undefined)
  const fileInfoButton = part<HTMLButtonElement>('.dw-file-info')

  const applyStaticLocale = (): void => {
    const m = messages(locale)

    // Sidebar
    part<HTMLElement>('.dw-side-title').textContent = m.dataFiles
    const sshBtn = part<HTMLButtonElement>('.dw-ssh-btn')
    sshBtn.textContent = m.sshRemote
    sshBtn.title = m.sshRemoteTitle
    const rescanBtn = part<HTMLButtonElement>('.dw-rescan')
    rescanBtn.textContent = m.refresh
    rescanBtn.title = m.refreshTitle
    const backLocalBtn = part<HTMLButtonElement>('.dw-back-local')
    backLocalBtn.textContent = m.local
    backLocalBtn.title = m.backLocalTitle
    filter.placeholder = m.filterFilesPlaceholder
    filter.setAttribute('aria-label', m.filterFilesAria)
    tree.setAttribute('aria-label', m.treeAria)

    // Toolbar row 1
    const toggleBtn = part<HTMLButtonElement>('.dw-toggle')
    toggleBtn.title = m.toggleSideTitle
    toggleBtn.setAttribute('aria-label', m.toggleSideTitle)
    runButton.textContent = m.run
    runButton.title = m.runTitle(SHORTCUT)
    cancelButton.textContent = m.cancel
    cancelButton.title = m.cancelTitle
    part<HTMLElement>('.dw-check').title = m.autoLimitTitle
    part<HTMLElement>('.dw-autolimit-label').textContent = m.autoLimit
    const engineBtn = part<HTMLButtonElement>('.dw-engine')
    engineBtn.textContent = m.engine
    engineBtn.title = m.engineTitle
    saveSqlButton.textContent = m.saveSql
    saveSqlButton.title = m.saveSqlTitle
    fileInfoButton.textContent = m.fileInfoBtn
    fileInfoButton.title = m.fileInfoTitle

    const langSwitch = part<HTMLElement>('.dw-lang-switch')
    langSwitch.setAttribute('aria-label', m.langSwitchAria)
    const zhBtn = part<HTMLButtonElement>('[data-lang="zh"]', langSwitch)
    const enBtn = part<HTMLButtonElement>('[data-lang="en"]', langSwitch)
    zhBtn.title = m.langZhTitle
    enBtn.title = m.langEnTitle
    zhBtn.classList.toggle('dw-lang-active', locale === 'zh')
    enBtn.classList.toggle('dw-lang-active', locale === 'en')
    zhBtn.setAttribute('aria-pressed', String(locale === 'zh'))
    enBtn.setAttribute('aria-pressed', String(locale === 'en'))

    // Toolbar row 2
    const searchInput = part<HTMLInputElement>('.dw-search')
    searchInput.placeholder = m.searchPlaceholder
    searchInput.setAttribute('aria-label', m.searchAria)
    part<HTMLSelectElement>('.dw-col-select').setAttribute('aria-label', m.filterColumnAria)
    const opSelect = part<HTMLSelectElement>('.dw-op-select')
    opSelect.setAttribute('aria-label', m.filterOpAria)
    for (const opt of Array.from(opSelect.options)) {
      const op = opt.value as ColumnFilterOp
      if (op in m.filterOps) opt.textContent = m.filterOps[op]
    }
    const filterVal = part<HTMLInputElement>('.dw-filter-val')
    filterVal.placeholder = m.filterValuePlaceholder
    filterVal.setAttribute('aria-label', m.filterValueAria)
    const addFilterBtn = part<HTMLButtonElement>('.dw-add-filter')
    addFilterBtn.textContent = m.addFilter
    addFilterBtn.title = m.addFilterTitle
    const schemaBtn = part<HTMLButtonElement>('.dw-btn-schema')
    schemaBtn.textContent = m.schemaToolbar
    schemaBtn.title = m.schemaToolbarTitle
    const statsBtn = part<HTMLButtonElement>('.dw-btn-stats')
    statsBtn.textContent = m.statsToolbar
    statsBtn.title = m.statsToolbarTitle
    const copyBtn = part<HTMLButtonElement>('.dw-copy')
    copyBtn.textContent = m.copyPage
    copyBtn.title = m.copyPageTitle
    const exportSelect = part<HTMLSelectElement>('.dw-export')
    exportSelect.setAttribute('aria-label', m.exportAria)
    exportSelect.title = m.exportTitle
    part<HTMLOptionElement>('.dw-export-placeholder', exportSelect).textContent = m.exportPlaceholder
    part<HTMLOptGroupElement>('.dw-export-group-page', exportSelect).label = m.exportGroupPage
    part<HTMLOptionElement>('option[value="page-csv"]', exportSelect).textContent = m.exportPageCsv
    part<HTMLOptionElement>('option[value="page-json"]', exportSelect).textContent = m.exportPageJson
    part<HTMLOptionElement>('option[value="page-tsv"]', exportSelect).textContent = m.exportPageTsv
    part<HTMLOptGroupElement>('.dw-export-group-all', exportSelect).label = m.exportGroupAll
    part<HTMLOptionElement>('option[value="csv"]', exportSelect).textContent = m.exportAllCsv
    part<HTMLOptionElement>('option[value="json"]', exportSelect).textContent = m.exportAllJson
    part<HTMLOptionElement>('option[value="parquet"]', exportSelect).textContent = m.exportAllParquet

    // Editor & result
    gutter.title = m.gutterTitle
    result.setAttribute('aria-label', m.resultAria)

    // Detail popup
    popup.setAttribute('aria-label', m.detailAria)
    part<HTMLButtonElement>('.dw-detail-close').textContent = m.close

    // Engine popup
    const engineDialog = part<HTMLElement>('.dw-engine-popup')
    engineDialog.setAttribute('aria-label', m.engineDialogTitle)
    part<HTMLElement>('.dw-engine-title', engineDialog).textContent = m.engineDialogTitle
    part<HTMLElement>('.dw-engine-input-label', engineDialog).textContent = m.engineInputLabel
    part<HTMLInputElement>('.dw-engine-input', engineDialog).placeholder = m.engineInputPlaceholder
    part<HTMLButtonElement>('.dw-engine-save', engineDialog).textContent = m.save
    part<HTMLButtonElement>('.dw-engine-forget', engineDialog).textContent = m.engineResetAuto
    part<HTMLButtonElement>('.dw-engine-close', engineDialog).textContent = m.close

    // Remote server popup
    const sshDialog = part<HTMLElement>('.dw-ssh-popup')
    sshDialog.setAttribute('aria-label', m.sshDialogAria)
    part<HTMLElement>('.dw-ssh-title', sshDialog).textContent = m.sshDialogTitle
    part<HTMLElement>('.dw-ssh-host-label', sshDialog).textContent = m.sshHostLabel
    part<HTMLInputElement>('.dw-ssh-host', sshDialog).placeholder = m.sshHostPlaceholder
    part<HTMLElement>('.dw-ssh-user-label', sshDialog).textContent = m.sshUserLabel
    part<HTMLInputElement>('.dw-ssh-user', sshDialog).placeholder = m.sshUserPlaceholder
    part<HTMLElement>('.dw-ssh-port-label', sshDialog).textContent = m.sshPortLabel
    part<HTMLElement>('.dw-ssh-key-label', sshDialog).textContent = m.sshKeyLabel
    part<HTMLInputElement>('.dw-ssh-key', sshDialog).placeholder = m.sshKeyPlaceholder
    part<HTMLElement>('.dw-ssh-path-label', sshDialog).textContent = m.sshPathLabel
    part<HTMLInputElement>('.dw-ssh-path', sshDialog).placeholder = m.sshPathPlaceholder
    part<HTMLElement>('.dw-ssh-duckdb-label', sshDialog).textContent = m.sshDuckdbLabel
    part<HTMLInputElement>('.dw-ssh-duckdb', sshDialog).placeholder = m.sshDuckdbPlaceholder
    part<HTMLButtonElement>('.dw-ssh-connect-btn', sshDialog).textContent = m.connect
    part<HTMLButtonElement>('.dw-ssh-save-btn', sshDialog).textContent = m.sshSaveAndConnect
    part<HTMLButtonElement>('.dw-ssh-close', sshDialog).textContent = m.close

    if (sshBannerLabel !== null) {
      const localized = localizeSshLabel(sshBannerLabel, locale)
      const text = part<HTMLElement>('.dw-ssh-badge-text')
      text.textContent = `${m.remoteBadgePrefix}: ${localized}`
      text.title = localized
    }
  }

  const folderPaths = (nodes: ReturnType<typeof buildTree>): string[] =>
    nodes.flatMap((node) => (node.kind === 'folder' ? [node.path, ...folderPaths(node.children)] : []))

  const renderTree = (snapshot: Snapshot): void => {
    const m = messages(locale)
    const files = filterFiles(snapshot.files, filterText)
    const key = `${locale}|${activeFile?.path ?? ''}|${snapshot.root ?? ''}|${snapshot.filesLoading ? '1' : '0'}|${snapshot.files.length}|${filterText}`
    if (snapshot.files !== listed) {
      // A new listing: open what keeps the tree readable.
      listed = snapshot.files
      expanded = new Set(files.length <= AUTO_OPEN_UNTIL ? folderPaths(buildTree(files)) : [])
    }
    if (key === treeKey) return
    treeKey = key
    if (files.length === 0) {
      tree.replaceChildren()
      return
    }
    const rows = visibleRows(buildTree(files), (path) => expanded.has(path))
    const fragment = document.createDocumentFragment()
    for (const { node, depth } of rows) {
      const isActive = node.kind === 'file' && activeFile !== null && node.path === activeFile.path
      const row = el('div', isActive ? 'dw-row dw-row-active' : 'dw-row')
      row.dataset.path = node.path
      row.dataset.kind = node.kind
      row.setAttribute('role', 'treeitem')
      row.style.paddingLeft = `${8 + depth * 12}px`
      if (node.kind === 'folder') {
        row.append(el('span', 'dw-row-kind', expanded.has(node.path) ? '▾' : '▸'))
        row.append(el('span', 'dw-row-name', node.name))
        row.title = node.path
      } else {
        // The file's suffix already says what kind it is.
        row.append(el('span', 'dw-row-name', node.name))
        row.append(el('span', 'dw-row-size', formatBytes(node.size ?? 0)))
        const previewBtn = el('button', 'dw-row-act', m.preview)
        previewBtn.dataset.act = 'preview'
        previewBtn.title = m.previewFileTitle(node.path)
        row.append(previewBtn)
        const schema = el('button', 'dw-row-act', m.rowSchema)
        schema.dataset.act = 'inspect'
        schema.title = m.inspectFileTitle(node.path)
        row.append(schema)
        row.title = `${node.path} · ${kindLabel(node.fileKind ?? 'parquet')} · ${formatBytes(node.size ?? 0)}`
      }
      fragment.append(row)
    }
    tree.replaceChildren(fragment)
  }

  const renderSideNote = (snapshot: Snapshot): void => {
    const m = messages(locale)
    const note = sideNote
    note.classList.remove('dw-warn')
    note.replaceChildren()
    // An editor frame is given no workspace of its own, so the person names the folder to read.
    if (snapshot.choices.length > 0) {
      note.append(el('div', undefined, m.chooseWorkspacePrompt))
      const list = el('div', 'dw-choice-list')
      for (const choice of snapshot.choices) {
        const button = el('button', 'dw-btn dw-choice', workspaceChoiceLabel(choice.name, choice.path))
        button.title = choice.path
        button.dataset.act = 'choose-workspace'
        button.dataset.workspace = choice.id
        list.append(button)
      }
      note.append(list)
      note.title = snapshot.choices.map((choice) => `${choice.name} · ${choice.path}`).join('\n')
      return
    }
    if (snapshot.filesLoading) note.textContent = m.listingFiles
    else if (snapshot.filesError) {
      note.classList.add('dw-warn')
      note.append(el('div', undefined, m.listFilesFailed(localizeWorkerMessage(snapshot.filesError, locale))))
      const retryWrap = el('div', 'dw-choice-list')
      const retryBtn = el('button', 'dw-btn dw-choice', m.retry)
      retryBtn.dataset.act = 'refresh'
      retryWrap.append(retryBtn)
      note.append(retryWrap)
    } else if (snapshot.filesNote) note.textContent = m.fileNotes[snapshot.filesNote](snapshot.root)
    else if (snapshot.root === null) note.textContent = m.locatingWorkspace
    else if (snapshot.files.length === 0) note.textContent = m.noDataFiles
    else if (snapshot.filesTruncated) note.textContent = m.filesTruncated(formatCount(snapshot.files.length))
    else note.textContent = snapshot.root ?? ''
    note.title = snapshot.root ?? ''
  }

  const renderStatus = (snapshot: Snapshot): void => {
    const m = messages(locale)
    const running = snapshot.phase === 'running'
    runButton.disabled = running
    cancelButton.classList.toggle('dw-hidden', !running)
    status.classList.toggle('dw-busy', running)
    status.classList.toggle('dw-bad', snapshot.phase === 'error')
    const done = snapshot.result
    const hasPage = snapshot.phase === 'done' && snapshot.page.data !== null
    const copyButton = part<HTMLButtonElement>('.dw-copy')
    copyButton.classList.toggle('dw-hidden', !hasPage)
    const exportSelect = part<HTMLSelectElement>('.dw-export')
    exportSelect.classList.toggle('dw-hidden', snapshot.phase !== 'done' || snapshot.result === null)
    exportSelect.disabled = running
    const schemaButton = part<HTMLButtonElement>('.dw-btn-schema')
    schemaButton.classList.toggle('dw-hidden', snapshot.phase !== 'done' || snapshot.result === null)
    schemaButton.disabled = running
    const statsButton = part<HTMLButtonElement>('.dw-btn-stats')
    statsButton.classList.toggle('dw-hidden', snapshot.phase !== 'done' || snapshot.result === null)
    statsButton.disabled = running
    const colFilterBox = part<HTMLElement>('.dw-col-filter')
    const cols = snapshot.page.data?.columns ?? []
    colFilterBox.classList.toggle('dw-hidden', snapshot.phase !== 'done' || cols.length === 0)
    const nextColsKey = cols.join('\0')
    if (nextColsKey !== filterColsKey && cols.length > 0) {
      filterColsKey = nextColsKey
      const colSelect = part<HTMLSelectElement>('.dw-col-select')
      const prev = colSelect.value
      colSelect.replaceChildren(
        ...cols.map((name) => {
          const opt = el('option', undefined, name)
          opt.value = name
          return opt
        })
      )
      if (cols.includes(prev)) colSelect.value = prev
    }
    const chipsBox = part<HTMLElement>('.dw-filter-chips')
    const activeFilters = snapshot.page.filters ?? []
    chipsBox.classList.toggle('dw-hidden', snapshot.phase !== 'done' || activeFilters.length === 0)
    if (activeFilters.length > 0) {
      chipsBox.replaceChildren(
        el('span', undefined, m.filterChipsPrefix),
        ...activeFilters.map((f, idx) => {
          const chip = el('span', 'dw-chip')
          const desc =
            f.op === 'is_null' || f.op === 'is_not_null'
              ? `${f.column} ${m.filterOps[f.op]}`
              : `${f.column} ${m.filterOps[f.op]} "${f.value ?? ''}"`
          chip.append(el('span', undefined, desc))
          const rmBtn = el('button', undefined, '×')
          rmBtn.dataset.act = 'remove-filter'
          rmBtn.dataset.index = String(idx)
          rmBtn.title = m.removeFilterTitle
          chip.append(rmBtn)
          return chip
        }),
        (() => {
          const clear = el('button', 'dw-btn', m.clearFilters)
          clear.dataset.act = 'clear-filters'
          return clear
        })()
      )
    }
    // The engine button appears once a workspace is known: it is how a remote machine's DuckDB
    // path is chosen, and a local workspace has nothing to choose there.
    part<HTMLButtonElement>('.dw-engine').classList.toggle('dw-hidden', snapshot.root === null)
    // The second row is there only when it has something to show.
    const second = part<HTMLElement>('.dw-toolbar-second')
    second.classList.toggle('dw-empty', !hasPage && schemaButton.classList.contains('dw-hidden') && exportSelect.classList.contains('dw-hidden'))
    const autoLimitBox = part<HTMLInputElement>('.dw-autolimit')
    if (autoLimitBox.checked !== snapshot.autoLimit) autoLimitBox.checked = snapshot.autoLimit
    status.textContent =
      noticed ??
      (snapshot.phase === 'idle'
        ? m.statusIdle(SHORTCUT)
        : running
          ? m.statusRunning(formatMs(Date.now() - (snapshot.startedAt ?? Date.now())))
          : snapshot.phase === 'done' && done
            ? m.statusDone(formatCount(done.rowCount), done.columnCount, formatMs(done.elapsedMs), done.engine)
            : snapshot.phase === 'error'
              ? m.statusFailed(formatMs(snapshot.elapsedMs ?? 0))
              : m.statusCancelled)
  }

  /** A header click sorts by the column; the grid shows which way. */
  const gridOf = (data: PageOutput, sort: Snapshot['page']['sort']): HTMLTableElement => {
    const m = messages(locale)
    const table = el('table', 'dw-grid')
    const head = el('tr')
    head.append(el('th', 'dw-rownum', ''))
    const numeric = data.types.map(isNumericType)
    data.columns.forEach((name, at) => {
      const active = sort?.find((spec) => spec.column === name)
      const cell = el('th', [numeric[at] ? 'dw-num' : '', 'dw-sortable'].filter(Boolean).join(' '))
      const label = el('button', 'dw-sort', name)
      label.dataset.act = 'sort'
      label.dataset.column = name
      label.title = m.sortByTitle(name, active?.direction)
      if (active) label.append(el('span', 'dw-sort-mark', active.direction === 'asc' ? '▲' : '▼'))
      cell.append(label, el('span', 'dw-type', data.types[at]))
      head.append(cell)
    })
    const heading = el('thead')
    heading.append(head)
    table.append(heading)
    const body = el('tbody')
    for (const row of data.rows) {
      const tr = el('tr')
      tr.append(el('td', 'dw-rownum', String(row[0])))
      for (let at = 1; at < row.length; at++) {
        const text = cellText(row[at])
        const cell = el('td', [numeric[at - 1] ? 'dw-num' : '', row[at] === null ? 'dw-null' : ''].filter(Boolean).join(' '))
        cell.textContent = text
        // Every cell opens in full: a long value is cut off here, and a nested one is hard to read.
        cell.dataset.act = 'detail'
        cell.dataset.column = String(at - 1)
        if (text.length > 40) cell.title = text
        tr.append(cell)
      }
      body.append(tr)
    }
    table.append(body)
    return table
  }

  /** A file's schema and metadata, as tables of text, with a way back to the result. */
  const renderInspect = (file: DataFile, answer: InspectOutput | null): void => {
    const m = messages(locale)
    const head = el('div', 'dw-callout')
    head.append(el('span', undefined, `${file.path} · ${kindLabel(file.kind)} · ${formatBytes(file.size)}`))
    const back = el('button', 'dw-btn', m.backToResult)
    back.dataset.act = 'close-inspect'
    head.append(back)
    result.append(head)
    if (answer === null) {
      result.append(el('div', 'dw-empty', m.readingFile))
      return
    }
    if (answer.error) {
      const box = el('div', 'dw-error')
      box.append(el('div', 'dw-error-title', m.fileUnreadableTitle), el('pre', 'dw-error-message', answer.error.message))
      if (answer.error.hint) box.append(el('div', 'dw-hint', answer.error.hint))
      result.append(box)
      return
    }
    const wrap = el('div', 'dw-inspect')
    const table = (data: { title: string; columns: string[]; rows: Cell[][]; more?: number }): void => {
      const section = el('section', 'dw-inspect-part')
      section.append(el('h2', 'dw-inspect-title', localizeInspectTitle(data.title, locale)))
      const grid = el('table', 'dw-grid')
      const row = el('tr')
      for (const name of data.columns) row.append(el('th', undefined, name))
      const heading = el('thead')
      heading.append(row)
      grid.append(heading)
      const body = el('tbody')
      for (const cells of data.rows) {
        const tr = el('tr')
        for (const value of cells) tr.append(el('td', value === null ? 'dw-null' : undefined, cellText(value)))
        body.append(tr)
      }
      grid.append(body)
      const holder = el('div', 'dw-grid-wrap')
      holder.append(grid)
      section.append(holder)
      if (data.more) section.append(el('div', 'dw-note', m.moreRowsNotShown(formatCount(data.more))))
      wrap.append(section)
    }
    table(answer.schema)
    for (const part of answer.metadata) table(part)
    result.append(wrap)
  }

  /** Contextual banner shown when directly opening a data file needs locating, disambiguation, or fallback. */
  const renderBanner = (activeBanner: DataFileBanner): void => {
    const m = messages(locale)
    const box = el('div', activeBanner.kind === 'error' ? 'dw-banner dw-banner-error' : 'dw-banner')
    if (activeBanner.kind === 'searching') {
      box.append(el('div', 'dw-banner-title', m.fileSearchingTitle), el('p', 'dw-banner-body', m.fileSearchingBody))
    } else if (activeBanner.kind === 'too-large') {
      box.append(
        el('div', 'dw-banner-title', m.fileTooLargeTitle),
        el('p', 'dw-banner-body', m.fileTooLargeBody(formatBytes(activeBanner.bytes), formatBytes(MAX_DIRECT_BYTES))),
        el('p', 'dw-banner-hint', m.fileTooLargeHint)
      )
    } else if (activeBanner.kind === 'unlocated') {
      const problem = emptyLocateAnswer(activeBanner.bytes, activeBanner.located, locale)
      box.append(
        el('div', 'dw-banner-title', problem.title),
        el('p', 'dw-banner-body', problem.body),
        el('p', 'dw-banner-hint', problem.hint)
      )
    } else if (activeBanner.kind === 'choose-workspace') {
      box.append(el('div', 'dw-banner-title', m.fileChooseWorkspaceTitle), el('p', 'dw-banner-body', m.fileChooseWorkspaceBody))
      const list = el('div', 'dw-choice-list')
      for (const choice of activeBanner.choices) {
        const btn = el('button', 'dw-btn dw-choice', `${workspaceChoiceLabel(choice.name, choice.path)} · ${choice.path}`)
        btn.title = choice.path
        btn.addEventListener('click', () => activeBanner.pick(choice.id))
        list.append(btn)
      }
      box.append(list)
    } else if (activeBanner.kind === 'conflict') {
      box.append(
        el('div', 'dw-banner-title', m.fileConflictTitle),
        el('p', 'dw-banner-body', m.fileConflictBody(activeBanner.matches.length, formatBytes(activeBanner.bytes))),
        el('p', 'dw-banner-hint', m.fileConflictHint)
      )
      const list = el('div', 'dw-choice-list')
      for (const match of activeBanner.matches) {
        const btn = el('button', 'dw-btn dw-choice', match)
        btn.addEventListener('click', () => activeBanner.pick(match))
        list.append(btn)
      }
      box.append(list)
    } else {
      box.append(
        el('div', 'dw-banner-title', m.fileUnreadableTitle),
        el('pre', 'dw-error-message', localizeWorkerMessage(activeBanner.message, locale))
      )
      const list = el('div', 'dw-choice-list')
      const retryBtn = el('button', 'dw-btn', m.retry)
      retryBtn.addEventListener('click', () => activeBanner.retry())
      list.append(retryBtn)
      box.append(list)
    }
    result.append(box)
  }

  // Built again only when what it shows changed, so a box the person is typing in keeps its place.
  let resultKey = ''
  const renderResult = (snapshot: Snapshot): void => {
    const m = messages(locale)
    const shown = snapshot.page
    const key = [
      locale,
      banner ? `banner:${banner.kind}:${banner.kind === 'error' ? banner.message : ''}` : '',
      snapshot.phase,
      snapshot.runId,
      resultMode === 'schema'
        ? `schema:${snapshot.schema === null ? 'reading' : snapshot.schema.unavailable ?? snapshot.schema.columns.length}`
        : resultMode === 'stats'
          ? `stats:${snapshot.stats === null ? 'reading' : snapshot.stats.unavailable ?? snapshot.stats.table.rows.length}`
          : '',
      snapshot.result
        ? `${snapshot.result.rowCount}:${snapshot.result.columnCount}:${snapshot.result.truncated}:${snapshot.result.appliedLimit ?? ''}:${snapshot.result.appliedOffset ?? ''}:${snapshot.result.limitKind ?? ''}`
        : '',
      snapshot.error ? JSON.stringify(snapshot.error) : '',
      shown.status,
      shown.page,
      JSON.stringify(shown.sort),
      shown.search,
      JSON.stringify(shown.filters),
      shown.note,
      shown.error,
      shown.loadingMore,
      shown.moreError,
      shown.data ? `${shown.data.page}:${shown.data.rows.length}:${shown.data.returned}:${shown.data.shortened}:${shown.data.pageCount}` : ''
    ].join('|')
    if (key === resultKey) return
    resultKey = key
    result.replaceChildren()
    const message = (title: string, text: string, hint?: string): void => {
      const box = el('div', 'dw-error')
      box.append(el('div', 'dw-error-title', title), el('pre', 'dw-error-message', text))
      if (hint) box.append(el('div', 'dw-hint', hint))
      result.append(box)
    }
    const say = (text: string): void => result.append(el('div', 'dw-empty', text))

    if (inspecting) {
      renderInspect(inspecting.file, inspecting.answer)
      return
    }
    if (banner && snapshot.phase === 'idle') {
      renderBanner(banner)
      return
    }
    if (resultMode === 'schema' && snapshot.phase === 'done') {
      // The result's own shape (columns, types, nullability, keys, defaults), in place of its rows.
      const head = el('div', 'dw-callout')
      head.append(el('span', undefined, m.resultSchemaHeading(formatCount(snapshot.result?.columnCount ?? 0))))
      const back = el('button', 'dw-btn', m.backToRows)
      back.dataset.act = 'close-schema'
      head.append(back)
      result.append(head)
      if (snapshot.schema === null) {
        say(m.readingSchema)
        return
      }
      if (snapshot.schema.unavailable) {
        say(localizeWorkerMessage(snapshot.schema.unavailable, locale))
        return
      }
      const grid = el('table', 'dw-grid')
      const row = el('tr')
      row.append(
        el('th', undefined, m.schemaColName),
        el('th', undefined, m.schemaColType),
        el('th', undefined, m.schemaColNullable),
        el('th', undefined, m.schemaColKey),
        el('th', undefined, m.schemaColDefault)
      )
      const heading = el('thead')
      heading.append(row)
      grid.append(heading)
      const body = el('tbody')
      for (const column of snapshot.schema.columns) {
        const tr = el('tr')
        tr.append(
          el('td', undefined, column.name),
          el('td', 'dw-type', column.type),
          el('td', undefined, column.nullable ?? '—'),
          el('td', undefined, column.key ?? '—'),
          el('td', undefined, column.defaultValue ?? '—')
        )
        body.append(tr)
      }
      grid.append(body)
      const wrap = el('div', 'dw-grid-wrap')
      wrap.append(grid)
      result.append(wrap)
      return
    }
    if (resultMode === 'stats' && snapshot.phase === 'done') {
      const head = el('div', 'dw-callout')
      head.append(el('span', undefined, m.resultStatsHeading(formatCount(snapshot.result?.rowCount ?? 0))))
      const back = el('button', 'dw-btn', m.backToRows)
      back.dataset.act = 'close-schema'
      head.append(back)
      result.append(head)
      if (snapshot.stats === null) {
        say(m.computingStats)
        return
      }
      if (snapshot.stats.unavailable) {
        say(localizeWorkerMessage(snapshot.stats.unavailable, locale))
        return
      }
      const statsTable = snapshot.stats.table
      const grid = el('table', 'dw-grid')
      const row = el('tr')
      for (const col of statsTable.columns) row.append(el('th', undefined, col))
      const heading = el('thead')
      heading.append(row)
      grid.append(heading)
      const body = el('tbody')
      for (const cells of statsTable.rows) {
        const tr = el('tr')
        for (const value of cells) tr.append(el('td', value === null ? 'dw-null' : undefined, cellText(value)))
        body.append(tr)
      }
      grid.append(body)
      const wrap = el('div', 'dw-grid-wrap')
      wrap.append(grid)
      result.append(wrap)
      return
    }
    if (snapshot.phase === 'error') {
      message(m.queryFailedTitle, snapshot.error?.message ?? m.unknownError, snapshot.error?.hint)
      return
    }
    if (snapshot.phase !== 'done' || !snapshot.result) {
      say(snapshot.phase === 'running' ? m.resultRunning : snapshot.phase === 'cancelled' ? m.resultCancelled : m.resultEmptyPrompt(SHORTCUT))
      return
    }
    if (snapshot.result.truncated || (snapshot.result.appliedOffset ?? 0) > 0) {
      const appliedLimit = snapshot.result.appliedLimit ?? snapshot.result.rowCount
      const appliedOffset = snapshot.result.appliedOffset ?? 0
      const callout = el('div', 'dw-callout')
      callout.append(
        el(
          'span',
          undefined,
          m.batchLimitCallout(
            snapshot.result.limitKind,
            formatCount(appliedLimit),
            formatCount(appliedOffset),
            appliedOffset > 0,
            formatCount(appliedOffset + 1),
            formatCount(appliedOffset + snapshot.result.rowCount)
          )
        )
      )
      const actionsWrap = el('span', 'dw-callout-actions')
      if (appliedOffset > 0) {
        const prevBatch = el('button', 'dw-btn', m.prevBatch)
        prevBatch.dataset.act = 'batch-prev'
        prevBatch.dataset.limit = String(appliedLimit)
        prevBatch.dataset.offset = String(Math.max(0, appliedOffset - appliedLimit))
        actionsWrap.append(prevBatch)
      }
      if (snapshot.result.truncated) {
        const nextBatch = el('button', 'dw-btn', m.nextBatch(formatCount(appliedLimit)))
        nextBatch.dataset.act = 'batch-next'
        nextBatch.dataset.limit = String(appliedLimit)
        nextBatch.dataset.offset = String(appliedOffset + appliedLimit)
        actionsWrap.append(nextBatch)
      }
      const limitSelect = el('select', 'dw-page-size')
      limitSelect.dataset.act = 'batch-limit'
      limitSelect.setAttribute('aria-label', m.batchLimitAria)
      const choices = QUICK_LIMITS.includes(appliedLimit) ? QUICK_LIMITS : [...QUICK_LIMITS, appliedLimit].sort((a, b) => a - b)
      for (const n of choices) {
        const opt = el('option', undefined, m.batchLimitOption(formatCount(n)))
        opt.value = String(n)
        if (n === appliedLimit) opt.selected = true
        limitSelect.append(opt)
      }
      actionsWrap.append(limitSelect)
      callout.append(actionsWrap)
      result.append(callout)
    }
    if (shown.status === 'ready' && shown.data) {
      const wrap = el('div', 'dw-grid-wrap')
      wrap.append(gridOf(shown.data, shown.sort))
      result.append(wrap)
      const data = shown.data
      const offset = (data.page - 1) * data.pageSize
      const pager = el('div', 'dw-pager')
      const button = (label: string, act: string, page: number, disabled: boolean, title: string): void => {
        const node = el('button', 'dw-btn', label)
        node.dataset.act = act
        node.dataset.page = String(page)
        node.disabled = disabled
        node.title = title
        pager.append(node)
      }
      button('«', 'page', 1, data.page <= 1, m.firstPage)
      button(m.prevPage, 'page', data.page - 1, data.page <= 1, m.prevPage)
      const input = el('input', 'dw-page-input')
      input.type = 'number'
      input.min = '1'
      input.max = String(data.pageCount)
      input.value = String(data.page)
      input.setAttribute('aria-label', m.pageNumberAria)
      input.dataset.act = 'page-input'
      pager.append(input, el('span', undefined, m.pageCountOf(formatCount(data.pageCount))))
      button(m.nextPage, 'page', data.page + 1, data.page >= data.pageCount, m.nextPage)
      button('»', 'page', data.pageCount, data.page >= data.pageCount, m.lastPage)
      if (data.shortened) button(shown.loadingMore ? m.loading : m.moreRows, 'more', 0, shown.loadingMore, m.moreRowsTitle)
      const size = el('select', 'dw-page-size')
      size.setAttribute('aria-label', m.rowsPerPageAria)
      size.dataset.act = 'page-size'
      const sizes = PAGE_SIZES.includes(pageSize) ? PAGE_SIZES : [...PAGE_SIZES, pageSize].sort((a, b) => a - b)
      for (const count of sizes) {
        const option = el('option', undefined, m.rowsPerPageOption(count))
        option.value = String(count)
        if (count === pageSize) option.selected = true
        size.append(option)
      }
      pager.append(el('label', undefined, m.rowsPerPageLabel), size)
      const rows = m.pagerRowsRange(formatCount(offset + 1), formatCount(offset + data.returned), formatCount(data.rowCount))
      const info = shown.moreError
        ? m.pagerMoreError(localizeWorkerMessage(shown.moreError, locale))
        : m.pagerSummary(rows, data.columns.length, data.page, data.pageCount)
      pager.append(el('span', 'dw-pager-info', info))
      result.append(pager)
      return
    }
    if (shown.status === 'unavailable') {
      const callout = el('div', 'dw-callout')
      callout.append(el('span', undefined, localizeWorkerMessage(shown.note ?? '', locale)))
      const again = el('button', 'dw-btn', m.runAgain)
      again.dataset.act = 'run'
      callout.append(again)
      result.append(callout)
      return
    }
    if (shown.status === 'loading') say(m.loadingPage(shown.page))
    else if (shown.status === 'failed') message(m.pageLoadFailedTitle, localizeWorkerMessage(shown.error ?? m.unknownError, locale))
    else if (snapshot.result.rowCount === 0) say(m.noRowsReturned)
    else say(m.statementExecutedNoRows)
  }

  const renderEnginePopup = (state: RemoteEngineOutput, focus: boolean): void => {
    const m = messages(locale)
    const dialog = part<HTMLElement>('.dw-engine-popup')
    const input = part<HTMLInputElement>('.dw-engine-input', dialog)
    const where = part<HTMLElement>('.dw-engine-where', dialog)
    const hint = part<HTMLElement>('.dw-engine-hint', dialog)
    if (state.unavailable !== undefined || state.hostId === undefined) {
      where.textContent = state.unavailable ? localizeWorkerMessage(state.unavailable, locale) : m.engineLocalDefault
      input.value = ''
      input.disabled = true
      hint.textContent = ''
      part<HTMLButtonElement>('.dw-engine-save', dialog).disabled = true
      part<HTMLButtonElement>('.dw-engine-forget', dialog).disabled = true
    } else {
      where.textContent = m.engineWhereRemote(state.hostId)
      input.disabled = false
      // Only a path chosen for this machine fills the box: an empty one means "look for it".
      input.value = state.from === 'machine' ? state.engine : ''
      hint.textContent =
        state.from === 'machine'
          ? m.engineHintMachine
          : state.from === 'setting'
            ? m.engineHintSetting(state.engine)
            : m.engineHintFound
      part<HTMLButtonElement>('.dw-engine-save', dialog).disabled = false
      part<HTMLButtonElement>('.dw-engine-forget', dialog).disabled = false
    }
    dialog.classList.remove('dw-hidden')
    if (focus) {
      if (!input.disabled) input.select()
      else part<HTMLButtonElement>('.dw-popup-close', dialog).focus()
    }
  }

  const renderSshPopup = (sources: SshSource[] | null, error?: string): void => {
    const m = messages(locale)
    const dialog = part<HTMLElement>('.dw-ssh-popup')
    const list = part<HTMLElement>('.dw-ssh-list', dialog)
    list.replaceChildren()
    if (sources === null) {
      list.append(el('div', 'dw-empty', m.sshDiscovering))
    } else if (error) {
      list.append(el('div', 'dw-note dw-warn', error))
    } else {
      sshSourcesCache = sources
      if (sources.length === 0) {
        list.append(el('div', 'dw-empty', m.sshEmpty))
      } else {
        sources.forEach((src, index) => {
          const item = el('div', 'dw-ssh-item')
          const meta = el('div', 'dw-ssh-item-meta')
          meta.append(el('div', 'dw-ssh-item-title', localizeSshLabel(src.label, locale)))
          const isOrcaEnv = src.transport === 'orca-env' || src.source === 'orca'
          const targetText = isOrcaEnv
            ? `${m.sshTagOrca} · ${src.environment ?? src.host} · ${src.path}`
            : `${src.user ? `${src.user}@` : ''}${src.host}${src.port ? `:${src.port}` : ''}${src.identityFile ? ` · ${src.identityFile}` : ''} · ${src.path}`
          meta.append(el('div', 'dw-ssh-item-sub', targetText))
          const tag = el('span', 'dw-ssh-tag', isOrcaEnv ? m.sshTagOrca : m.sshTagSaved)
          const connect = el('button', 'dw-btn', m.connect)
          connect.dataset.act = 'ssh-pick'
          connect.dataset.index = String(index)
          item.append(meta, tag, connect)
          if (src.source === 'saved') {
            const del = el('button', 'dw-btn', m.delete)
            del.dataset.act = 'ssh-delete'
            del.dataset.id = src.id
            item.append(del)
          }
          list.append(item)
        })
      }
    }
    dialog.classList.remove('dw-hidden')
  }

  const setLocale = (next: Locale): void => {
    if (next === locale) return
    locale = next
    noticed = null
    applyStaticLocale()
    treeKey = ''
    resultKey = ''
    if (last) {
      renderTree(last)
      renderSideNote(last)
      renderStatus(last)
      renderResult(last)
    } else if (inspecting) {
      result.replaceChildren()
      renderInspect(inspecting.file, inspecting.answer)
    } else if (banner) {
      result.replaceChildren()
      renderBanner(banner)
    }
    if (!part<HTMLElement>('.dw-engine-popup').classList.contains('dw-hidden') && lastEngineState) {
      renderEnginePopup(lastEngineState, false)
    }
    if (!part<HTMLElement>('.dw-ssh-popup').classList.contains('dw-hidden') && lastSshArg) {
      renderSshPopup(lastSshArg.sources, lastSshArg.error)
    }
    if (!popup.classList.contains('dw-hidden') && lastDetailSource) {
      const updated = cellDetail(lastDetailSource.column, lastDetailSource.text, locale)
      part<HTMLElement>('.dw-popup-title', popup).textContent = updated.title
      part<HTMLElement>('.dw-popup-body', popup).textContent = updated.body
    }
  }

  // Paint initial static labels immediately.
  applyStaticLocale()

  // ---------- events ----------
  root.addEventListener('click', (event) => {
    const acted = target(event, '[data-act]')
    if (!acted) return
    const act = acted.dataset.act
    if (act === 'set-lang' && (acted.dataset.lang === 'zh' || acted.dataset.lang === 'en')) {
      const next = acted.dataset.lang
      setLocale(next)
      actions.setLanguage?.(next)
    } else if (act === 'run') actions.run()
    else if (act === 'cancel') actions.cancel()
    else if (act === 'save-sql') actions.saveSql?.()
    else if (act === 'inspect-active') {
      if (activeFile) actions.inspect(activeFile)
    }
    else if (act === 'refresh') actions.refresh()
    else if (act === 'toggle-side') {
      side.classList.toggle('dw-hidden')
    } else if (act === 'page' && acted.dataset.page) actions.open(Number(acted.dataset.page))
    else if (act === 'choose-workspace' && acted.dataset.workspace) actions.chooseWorkspace(acted.dataset.workspace)
    else if (act === 'more') actions.more()
    else if (act === 'copy') actions.copy()
    else if (act === 'sort' && acted.dataset.column) actions.sort(acted.dataset.column)
    else if (act === 'inspect') {
      const row = target(event, '.dw-row')
      const file = last?.files.find((entry) => entry.path === row?.dataset.path)
      if (file) actions.inspect(file)
    } else if (act === 'preview') {
      const row = target(event, '.dw-row')
      const file = last?.files.find((entry) => entry.path === row?.dataset.path)
      if (file) {
        inspecting = null
        resultMode = 'data'
        actions.preview(file)
      }
    } else if (act === 'close-inspect') {
      actions.closeInspect()
    } else if (act === 'schema') {
      resultMode = 'schema'
      resultKey = ''
      actions.loadSchema()
      if (last) renderResult(last)
    } else if (act === 'stats') {
      resultMode = 'stats'
      resultKey = ''
      actions.loadStats()
      if (last) renderResult(last)
    } else if (act === 'close-schema') {
      resultMode = 'data'
      resultKey = ''
      if (last) {
        result.replaceChildren()
        renderResult(last)
      }
    } else if (act === 'add-filter') {
      const column = part<HTMLSelectElement>('.dw-col-select').value
      const op = part<HTMLSelectElement>('.dw-op-select').value as ColumnFilterOp
      const valueInput = part<HTMLInputElement>('.dw-filter-val')
      const value = valueInput.value
      if (!column) return
      if (op !== 'is_null' && op !== 'is_not_null' && value.trim() === '') return
      const existing = last?.page.filters ?? []
      const next: ColumnFilter[] = [...existing, op === 'is_null' || op === 'is_not_null' ? { column, op } : { column, op, value }]
      valueInput.value = ''
      actions.setFilters(next)
    } else if (act === 'remove-filter') {
      const idx = Number(acted.dataset.index)
      const existing = last?.page.filters ?? []
      actions.setFilters(existing.filter((_f, i) => i !== idx))
    } else if (act === 'clear-filters') {
      actions.setFilters([])
    } else if ((act === 'batch-next' || act === 'batch-prev') && acted.dataset.limit) {
      resultMode = 'data'
      actions.runBatch({ limit: Number(acted.dataset.limit), offset: Number(acted.dataset.offset ?? '0') })
    } else if (act === 'open-ssh') {
      actions.openSsh()
    } else if (act === 'close-ssh') {
      part<HTMLElement>('.dw-ssh-popup').classList.add('dw-hidden')
    } else if (act === 'back-local') {
      actions.backToLocal()
    } else if (act === 'ssh-pick' && acted.dataset.index) {
      const picked = sshSourcesCache[Number(acted.dataset.index)]
      if (picked) {
        part<HTMLElement>('.dw-ssh-popup').classList.add('dw-hidden')
        actions.connectSsh({
          host: picked.host,
          user: picked.user,
          port: picked.port,
          path: picked.path,
          engine: picked.engine,
          transport: picked.transport,
          environment: picked.environment,
          identityFile: picked.identityFile,
          label: picked.label
        })
      }
    } else if (act === 'ssh-delete' && acted.dataset.id) {
      actions.deleteSsh(acted.dataset.id)
    } else if (act === 'ssh-connect-custom' || act === 'ssh-save-custom') {
      const host = part<HTMLInputElement>('.dw-ssh-host').value.trim()
      const user = part<HTMLInputElement>('.dw-ssh-user').value.trim() || undefined
      const portRaw = part<HTMLInputElement>('.dw-ssh-port').value.trim()
      const port = portRaw ? Number(portRaw) : undefined
      const identityFile = part<HTMLInputElement>('.dw-ssh-key').value.trim() || undefined
      const remotePath = part<HTMLInputElement>('.dw-ssh-path').value.trim() || '~'
      const engine = part<HTMLInputElement>('.dw-ssh-duckdb').value.trim() || undefined
      if (!host) return
      part<HTMLElement>('.dw-ssh-popup').classList.add('dw-hidden')
      const payload: SaveSshProfileInput = { host, user, port, path: remotePath, engine, transport: 'ssh', identityFile }
      if (act === 'ssh-save-custom') actions.saveSsh(payload)
      else actions.connectSsh(payload)
    } else if (act === 'detail') {
      const cell = acted as HTMLTableCellElement
      const index = Number(cell.dataset.column)
      const data = last?.page.data
      if (data && Number.isInteger(index) && index >= 0) {
        const column = { name: data.columns[index], type: data.types[index] }
        const text = cell.textContent ?? ''
        lastDetailSource = { column, text }
        actions.detail(column, text)
      }
    } else if (act === 'close-popup') {
      lastDetailSource = null
      popup.classList.add('dw-hidden')
    } else if (act === 'engine') {
      actions.openEngine()
    } else if (act === 'close-engine') {
      part<HTMLElement>('.dw-engine-popup').classList.add('dw-hidden')
    } else if (act === 'engine-save') {
      const engine = part<HTMLInputElement>('.dw-engine-input').value
      part<HTMLElement>('.dw-engine-popup').classList.add('dw-hidden')
      actions.saveEngine(engine)
    } else if (act === 'engine-forget') {
      part<HTMLInputElement>('.dw-engine-input').value = ''
      part<HTMLElement>('.dw-engine-popup').classList.add('dw-hidden')
      actions.saveEngine('')
    }
  })

  tree.addEventListener('click', (event) => {
    // The Schema button on a file's row has its own action; clicking it is not picking the file.
    if (target(event, '.dw-row-act')) return
    const row = target(event, '.dw-row')
    if (!row?.dataset.path) return
    if (row.dataset.kind === 'folder') {
      if (expanded.has(row.dataset.path)) expanded.delete(row.dataset.path)
      else expanded.add(row.dataset.path)
      treeKey = ''
      if (last) renderTree(last)
    } else {
      const file = last?.files.find((entry) => entry.path === row.dataset.path)
      if (file) actions.pick(file)
    }
  })
  filter.addEventListener('input', () => {
    filterText = filter.value
    if (last) renderTree(last)
  })
  // Keep the search box showing the search the result on show was made with.
  const search = part<HTMLInputElement>('.dw-search')
  const syncSearch = (): void => {
    const wanted = last?.page.search ?? ''
    if (search.value !== wanted && document.activeElement !== search) search.value = wanted
  }
  let searchTimer: ReturnType<typeof setTimeout> | null = null
  search.addEventListener('input', () => {
    if (searchTimer) clearTimeout(searchTimer)
    searchTimer = setTimeout(() => {
      searchTimer = null
      actions.search(search.value)
    }, 250)
  })
  search.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return
    if (searchTimer) clearTimeout(searchTimer)
    searchTimer = null
    actions.search(search.value)
  })
  const autoLimitBox = part<HTMLInputElement>('.dw-autolimit')
  autoLimitBox.addEventListener('change', () => actions.autoLimit(autoLimitBox.checked))
  const exportSelect = part<HTMLSelectElement>('.dw-export')
  exportSelect.addEventListener('change', () => {
    const format = exportSelect.value
    exportSelect.value = ''
    if (format === 'page-csv') actions.exportPage('csv')
    else if (format === 'page-json') actions.exportPage('json')
    else if (format === 'page-tsv') actions.exportPage('tsv')
    else if (format === 'csv' || format === 'json' || format === 'parquet') actions.exportResult(format as ExportFormat)
  })
  const filterValInput = part<HTMLInputElement>('.dw-filter-val')
  filterValInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') part<HTMLButtonElement>('[data-act="add-filter"]').click()
  })
  result.addEventListener('change', (event) => {
    const changed = target(event, '[data-act]')
    if (changed?.dataset.act === 'page-input') {
      const page = Number((changed as HTMLInputElement).value)
      const most = last?.page.data?.pageCount ?? 1
      actions.open(Math.min(Math.max(1, Number.isInteger(page) ? page : 1), most))
    } else if (changed?.dataset.act === 'page-size') {
      pageSize = Number((changed as HTMLSelectElement).value)
      actions.pageSize(pageSize)
    } else if (changed?.dataset.act === 'batch-limit') {
      const nextLimit = Number((changed as HTMLSelectElement).value)
      if (Number.isInteger(nextLimit) && nextLimit >= 1) {
        resultMode = 'data'
        actions.runBatch({ limit: nextLimit, offset: 0 })
      }
    }
  })
  result.addEventListener('keydown', (event) => {
    // Enter in the page box opens the page; the spinner arrows are left to the browser.
    if (event.key === 'Enter' && target(event, '.dw-page-input')) (event.target as HTMLInputElement).blur()
  })

  // Drag the gutter to give the query more or less of the height.
  let dragging: number | null = null
  gutter.addEventListener('pointerdown', (event) => {
    dragging = event.clientY - editorHost.getBoundingClientRect().height
    gutter.setPointerCapture(event.pointerId)
    gutter.classList.add('dw-dragging')
  })
  gutter.addEventListener('pointermove', (event) => {
    if (dragging === null) return
    const height = event.clientY - dragging
    const total = editorHost.parentElement!.clientHeight
    editorHost.style.flexBasis = `${Math.min(Math.max(height, 56), Math.max(total - 56, 56))}px`
  })
  const stopDrag = (): void => {
    dragging = null
    gutter.classList.remove('dw-dragging')
  }
  gutter.addEventListener('pointerup', stopDrag)
  gutter.addEventListener('pointercancel', stopDrag)

  // The elapsed time of a running query moves on its own.
  const tick = setInterval(() => {
    if (last?.phase === 'running') renderStatus(last)
  }, 250)
  ;(tick as { unref?: () => void }).unref?.()

  const render = (snapshot: Snapshot): void => {
    last = snapshot
    // Once a query runs or finishes, clear any pre-query file-opening banner.
    if (banner !== null && snapshot.phase !== 'idle') banner = null
    renderTree(snapshot)
    renderSideNote(snapshot)
    renderStatus(snapshot)
    renderResult(snapshot)
    syncSearch()
    // A new run starts with nothing to say about the one before it.
    if (noticed !== null && snapshot.phase === 'running') noticed = null
  }

  return {
    root,
    editorHost,
    get locale(): Locale {
      return locale
    },
    setLocale,
    render,
    notice(message: string): void {
      noticed = message
      if (last) renderStatus(last)
    },
    setActiveFile(file: DataFile | null): void {
      activeFile = file
      fileInfoButton.classList.toggle('dw-hidden', file === null)
      treeKey = ''
      if (last) renderTree(last)
    },
    setBanner(next: DataFileBanner | null): void {
      banner = next
      resultKey = ''
      if (last) {
        renderResult(last)
      } else {
        result.replaceChildren()
        if (next) renderBanner(next)
      }
    },
    showDetail(detail: CellDetail): void {
      part<HTMLElement>('.dw-popup-title', popup).textContent = detail.title
      part<HTMLElement>('.dw-popup-body', popup).textContent = detail.body
      popup.classList.remove('dw-hidden')
      part<HTMLButtonElement>('.dw-popup-close', popup).focus()
    },
    showInspect(file: DataFile, answer: InspectOutput | null): void {
      inspecting = { file, answer }
      resultKey = ''
      result.replaceChildren()
      renderInspect(file, answer)
    },
    showEngine(state: RemoteEngineOutput): void {
      lastEngineState = state
      renderEnginePopup(state, true)
    },
    closeInspect(): void {
      inspecting = null
      resultKey = ''
      if (last) {
        result.replaceChildren()
        renderResult(last)
      }
    },
    showSsh(sources: SshSource[] | null, error?: string): void {
      lastSshArg = { sources, error }
      renderSshPopup(sources, error)
    },
    setSshBanner(label: string | null): void {
      sshBannerLabel = label
      const badge = part<HTMLElement>('.dw-ssh-badge')
      const text = part<HTMLElement>('.dw-ssh-badge-text')
      if (label === null) {
        badge.classList.add('dw-hidden')
        text.textContent = ''
      } else {
        const localized = localizeSshLabel(label, locale)
        text.textContent = `${messages(locale).remoteBadgePrefix}: ${localized}`
        text.title = localized
        badge.classList.remove('dw-hidden')
      }
    }
  }
}
