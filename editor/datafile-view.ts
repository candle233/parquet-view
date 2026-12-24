// Draws what a data file opened as itself shows: where it lives, its schema and Parquet metadata,
// and its first rows. A person can then keep it as a query document.
import type { Cell, DataFile, InspectOutput, LocateOutput, PageOutput } from '../src/protocol'
import { cellText, formatBytes, formatCount, isNumericType, kindLabel, workspaceChoiceLabel } from './format'
import { notFound, unlocated, type Unlocated } from './datafile'
import { localizeInspectTitle, localizeWorkerMessage, messages, type Locale } from './i18n'

export interface DataFileActions {
  /** Keeps a query document for the file, by way of the save dialog. */
  saveQuery(path: string): void
  /** Loads the next page of rows (LIMIT/OFFSET). */
  more(): void
  /** Loads the previous page of rows (LIMIT/OFFSET). */
  prev?(): void
  /** Selects a table inside a SQLite / DuckDB database file. */
  selectTable?(tableName: string): void
  /** Retries reading schema and file metadata after an error or timeout. */
  retryInspect?(): void
  /** Retries loading the current preview batch after an error or timeout. */
  retryRows?(): void
  /** Persists a UI language change triggered from the header switcher. */
  setLanguage?(locale: Locale): void
}

export type RowsPage = PageOutput & { from?: number; hasMore?: boolean }

export interface DataFileView {
  readonly root: HTMLElement
  readonly locale: Locale
  setLocale(locale: Locale): void
  searching(): void
  /** Why the file cannot be placed (accepts a static Unlocated or a locale-aware producer). */
  explain(problem: Unlocated | ((locale: Locale) => Unlocated)): void
  /** The file was found: its path, then its tables as they arrive. */
  found(path: string, file: DataFile): void
  /** Shows a loading indicator in the schema/metadata slot while workbench.inspect is running. */
  inspecting?(): void
  /** The file's schema and metadata, once the worker has read them. */
  inspected(answer: InspectOutput): void
  /** Shows table picker buttons for multi-table database files (SQLite / DuckDB). */
  tables?(names: string[], active: string | null): void
  /** Its current page of rows, once the worker has run the LIMIT/OFFSET query that reads them. */
  rows(data: RowsPage | null, error: string | null): void
  /** Several files hold the same bytes: the person picks one, and it is shown. */
  conflict(matches: string[], bytes: number, pick: (path: string) => void): void
  /** Something went wrong, in full. */
  failed(message: string): void
  /** Orca lists these local workspaces, and the file may be in one of them. */
  chooseWorkspace(choices: { id: string; name: string; path: string }[], pick: (id: string) => void): void
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

type ViewState =
  | { kind: 'idle' }
  | { kind: 'searching' }
  | { kind: 'explain'; problem: Unlocated | ((locale: Locale) => Unlocated) }
  | { kind: 'conflict'; matches: string[]; bytes: number; pick: (path: string) => void }
  | { kind: 'chooseWorkspace'; choices: { id: string; name: string; path: string }[]; pick: (id: string) => void }
  | {
      kind: 'found'
      path: string
      file: DataFile
      inspectState: 'none' | 'loading' | InspectOutput
      tablesState: { names: string[]; active: string | null } | null
      rowsState: { called: boolean; data: RowsPage | null; start: number; error: string | null }
      failedMessages: string[]
    }

export function createDataFileView(actions: DataFileActions, options?: { locale?: Locale }): DataFileView {
  let locale: Locale = options?.locale ?? 'zh'
  const root = el('div', 'dw-file')
  const card = el('div', 'dw-file-card')
  root.append(card)
  /** Dedicated slot for schema & metadata, placed above rows so parallel loads keep clean order. */
  let inspectSlot: HTMLElement | null = null
  /** The rows section, kept apart so pagination replaces it in place. */
  let rowsSlot: HTMLElement | null = null
  let rowsHeading: HTMLElement | null = null
  /** Optional table selector slot for SQLite / DuckDB database files. */
  let tablesSlot: HTMLElement | null = null
  let tablesHeading: HTMLElement | null = null
  /** How many rows are on show, so the row count of the next page is labelled right. */
  let shown = 0
  let state: ViewState = { kind: 'idle' }

  const makeLangSwitch = (): HTMLElement => {
    const m = messages(locale)
    const group = el('div', 'dw-lang-switch')
    group.setAttribute?.('role', 'group')
    group.setAttribute?.('aria-label', m.langSwitchAria)

    const zh = el('button', locale === 'zh' ? 'dw-lang-opt dw-lang-active' : 'dw-lang-opt', '中')
    zh.title = m.langZhTitle
    zh.setAttribute?.('aria-pressed', String(locale === 'zh'))
    zh.addEventListener('click', () => {
      setLocale('zh')
      actions.setLanguage?.('zh')
    })

    const en = el('button', locale === 'en' ? 'dw-lang-opt dw-lang-active' : 'dw-lang-opt', 'EN')
    en.title = m.langEnTitle
    en.setAttribute?.('aria-pressed', String(locale === 'en'))
    en.addEventListener('click', () => {
      setLocale('en')
      actions.setLanguage?.('en')
    })

    group.append(zh, en)
    return group
  }

  const head = (title: string, body: string, hint?: string): void => {
    const headerRow = el('div', 'dw-file-head')
    headerRow.append(el('h1', 'dw-file-title', title), makeLangSwitch())
    card.replaceChildren(headerRow, el('p', 'dw-file-body-text', body))
    if (hint) card.append(el('p', 'dw-file-hint', hint))
    inspectSlot = null
    rowsSlot = null
    rowsHeading = null
    tablesSlot = null
    tablesHeading = null
    shown = 0
  }

  const grid = (columns: string[], types: (string | undefined)[], rows: Cell[][], numbered: boolean): HTMLElement => {
    const table = el('table', 'dw-file-table')
    const headRow = el('tr')
    const numeric = columns.map((_, at) => (types[at] === undefined ? false : isNumericType(types[at]!)))
    if (numbered) headRow.append(el('th', undefined, ''))
    columns.forEach((name, at) =>
      headRow.append(el('th', numeric[at] ? 'dw-num' : undefined, types[at] === undefined ? name : `${name}  ${types[at]}`))
    )
    const heading = el('thead')
    heading.append(headRow)
    table.append(heading)
    const body = el('tbody')
    for (const row of rows) {
      const tr = el('tr')
      if (numbered) tr.append(el('td', 'dw-num', cellText(row[0])))
      const cells = numbered ? row.slice(1) : row
      cells.forEach((value, at) => {
        const classes = [numeric[at] ? 'dw-num' : '', value === null ? 'dw-null' : ''].filter(Boolean).join(' ')
        tr.append(el('td', classes || undefined, cellText(value)))
      })
      body.append(tr)
    }
    table.append(body)
    const wrap = el('div', 'dw-file-grid')
    wrap.append(table)
    return wrap
  }

  const renderInspectSlot = (inspectState: 'none' | 'loading' | InspectOutput): void => {
    if (inspectState === 'none') return
    if (inspectSlot === null) {
      inspectSlot = el('div')
      card.append(inspectSlot)
    }
    const m = messages(locale)
    if (inspectState === 'loading') {
      inspectSlot.replaceChildren(el('p', 'dw-file-hint', m.fileInspecting))
      return
    }
    if (inspectState.error) {
      const box = el('div', 'dw-file-error')
      box.append(el('div', undefined, localizeWorkerMessage(inspectState.error.message, locale)))
      if (inspectState.error.hint) box.append(el('pre', undefined, inspectState.error.hint))
      if (actions.retryInspect) {
        const retryRow = el('div', 'dw-file-actions')
        const retryBtn = el('button', 'dw-btn', m.retry)
        retryBtn.addEventListener('click', () => actions.retryInspect?.())
        retryRow.append(retryBtn)
        box.append(retryRow)
      }
      inspectSlot.replaceChildren(box)
      return
    }
    const sections: HTMLElement[] = []
    const makeSection = (title: string, content: HTMLElement): HTMLElement => {
      const box = el('section', 'dw-file-section')
      box.append(el('h2', undefined, title), content)
      return box
    }
    sections.push(
      makeSection(
        localizeInspectTitle(inspectState.schema.title || 'Columns', locale),
        grid(inspectState.schema.columns, [], inspectState.schema.rows, false)
      )
    )
    for (const part of inspectState.metadata) {
      sections.push(makeSection(localizeInspectTitle(part.title, locale), grid(part.columns, [], part.rows, false)))
    }
    inspectSlot.replaceChildren(...sections)
  }

  const renderTablesSlot = (names: string[], active: string | null): void => {
    const m = messages(locale)
    if (tablesSlot === null) {
      const box = el('section', 'dw-file-section')
      tablesHeading = el('h2', undefined, m.fileSelectTable)
      tablesSlot = el('div', 'dw-choice-list')
      box.append(tablesHeading, tablesSlot)
      card.append(box)
    } else if (tablesHeading) {
      tablesHeading.textContent = m.fileSelectTable
    }
    tablesSlot.replaceChildren(
      ...names.map((name) => {
        const btn = el('button', name === active ? 'dw-btn dw-btn-primary' : 'dw-btn dw-choice', name)
        btn.addEventListener('click', () => actions.selectTable?.(name))
        return btn
      })
    )
  }

  const renderRowsSlot = (data: RowsPage | null, error: string | null, startOverride?: number): number => {
    const m = messages(locale)
    if (rowsSlot === null) {
      const box = el('section', 'dw-file-section')
      rowsHeading = el('h2', undefined, m.filePreviewHeading)
      rowsSlot = el('div')
      box.append(rowsHeading, rowsSlot)
      card.append(box)
    } else if (rowsHeading) {
      rowsHeading.textContent = m.filePreviewHeading
    }
    if (error !== null) {
      const box = el('div', 'dw-file-error')
      box.append(el('div', undefined, m.fileRowsError(localizeWorkerMessage(error, locale))))
      if (actions.retryRows) {
        const retryRow = el('div', 'dw-file-actions')
        const retryBtn = el('button', 'dw-btn', m.retry)
        retryBtn.addEventListener('click', () => actions.retryRows?.())
        retryRow.append(retryBtn)
        box.append(retryRow)
      }
      rowsSlot.replaceChildren(box)
      return startOverride ?? 0
    }
    if (data === null) {
      rowsSlot.replaceChildren(el('p', 'dw-file-hint', m.fileReading))
      return startOverride ?? 0
    }
    if (data.rows.length === 0) {
      rowsSlot.replaceChildren(el('p', 'dw-file-hint', m.fileNoRows))
      return startOverride ?? 0
    }
    const start = startOverride !== undefined ? startOverride : typeof data.from === 'number' ? data.from : shown
    shown = start + data.rows.length
    const hasMore = data.hasMore ?? start + data.rows.length < data.rowCount
    const infoText =
      data.hasMore === true
        ? m.fileRowsMetaOnDemand(formatCount(start + 1), formatCount(shown))
        : m.fileRowsMetaTotal(formatCount(start + 1), formatCount(shown), formatCount(data.rowCount))
    const info = el('p', 'dw-file-meta', infoText)
    const nav = el('div', 'dw-file-actions')
    let navItems = 0
    if (start > 0 && actions.prev) {
      const prevBtn = el('button', 'dw-btn', m.prevPage)
      prevBtn.addEventListener('click', () => actions.prev?.())
      nav.append(prevBtn)
      navItems++
    }
    if (hasMore) {
      const more = el('button', 'dw-btn', m.moreRows)
      more.addEventListener('click', () => actions.more())
      nav.append(more)
      navItems++
    }
    const children: HTMLElement[] = [info, grid(data.columns, data.types, data.rows, true)]
    if (navItems > 0) children.push(nav)
    rowsSlot.replaceChildren(...children)
    return start
  }

  const appendFailedBox = (message: string): void => {
    const m = messages(locale)
    const box = el('div', 'dw-file-error')
    box.append(el('div', undefined, m.fileFailedTitle), el('pre', undefined, message))
    card.append(box)
  }

  const renderState = (): void => {
    const m = messages(locale)
    if (state.kind === 'idle') return
    if (state.kind === 'searching') {
      head(m.fileSearchingTitle, m.fileSearchingBody)
      return
    }
    if (state.kind === 'explain') {
      const resolved = typeof state.problem === 'function' ? state.problem(locale) : state.problem
      head(resolved.title, resolved.body, resolved.hint)
      return
    }
    if (state.kind === 'conflict') {
      const { matches, bytes, pick } = state
      head(m.fileConflictTitle, m.fileConflictBody(matches.length, formatBytes(bytes)))
      const list = el('ul', 'dw-file-list')
      for (const match of matches) {
        const row = el('li')
        const choose = el('button', 'dw-btn dw-file-choice', match)
        choose.addEventListener('click', () => pick(match))
        row.append(choose)
        list.append(row)
      }
      card.append(list)
      return
    }
    if (state.kind === 'chooseWorkspace') {
      const { choices, pick } = state
      head(m.fileChooseWorkspaceTitle, m.fileChooseWorkspaceBody)
      const list = el('div', 'dw-choice-list')
      for (const choice of choices) {
        const button = el('button', 'dw-btn dw-choice', `${workspaceChoiceLabel(choice.name, choice.path)} · ${choice.path}`)
        button.addEventListener('click', () => pick(choice.id))
        list.append(button)
      }
      card.append(list)
      return
    }
    // state.kind === 'found'
    head(state.path, m.fileFoundSub(kindLabel(state.file.kind), formatBytes(state.file.size)))
    const actionsRow = el('div', 'dw-file-actions')
    const save = el('button', 'dw-btn dw-btn-primary', m.fileSaveAsQuery)
    const foundPath = state.path
    save.addEventListener('click', () => actions.saveQuery(foundPath))
    actionsRow.append(save)
    inspectSlot = el('div')
    card.append(actionsRow, inspectSlot)
    if (state.inspectState !== 'none') renderInspectSlot(state.inspectState)
    if (state.tablesState) renderTablesSlot(state.tablesState.names, state.tablesState.active)
    if (state.rowsState.called) renderRowsSlot(state.rowsState.data, state.rowsState.error, state.rowsState.start)
    for (const msg of state.failedMessages) appendFailedBox(msg)
  }

  const setLocale = (next: Locale): void => {
    if (next === locale) return
    locale = next
    renderState()
  }

  return {
    root,
    get locale(): Locale {
      return locale
    },
    setLocale,
    searching(): void {
      state = { kind: 'searching' }
      renderState()
    },
    explain(problem: Unlocated | ((locale: Locale) => Unlocated)): void {
      state = { kind: 'explain', problem }
      renderState()
    },
    found(foundPath: string, file: DataFile): void {
      state = {
        kind: 'found',
        path: foundPath,
        file,
        inspectState: 'none',
        tablesState: null,
        rowsState: { called: false, data: null, start: 0, error: null },
        failedMessages: []
      }
      renderState()
    },
    inspecting(): void {
      if (state.kind === 'found') state.inspectState = 'loading'
      renderInspectSlot('loading')
    },
    conflict(matches: string[], bytes: number, pick: (chosen: string) => void): void {
      state = { kind: 'conflict', matches, bytes, pick }
      renderState()
    },
    inspected(answer: InspectOutput): void {
      if (state.kind === 'found') state.inspectState = answer
      renderInspectSlot(answer)
    },
    tables(names: string[], active: string | null): void {
      if (state.kind === 'found') state.tablesState = { names, active }
      renderTablesSlot(names, active)
    },
    rows(data: RowsPage | null, error: string | null): void {
      const start = renderRowsSlot(data, error)
      if (state.kind === 'found') {
        state.rowsState = { called: true, data, start, error }
      }
    },
    failed(message: string): void {
      if (state.kind === 'found') state.failedMessages.push(message)
      appendFailedBox(message)
    },
    chooseWorkspace(choices: { id: string; name: string; path: string }[], pick: (id: string) => void): void {
      state = { kind: 'chooseWorkspace', choices, pick }
      renderState()
    }
  }
}

/** What to say when the search found nothing. */
export const emptyAnswer = (bytes: number, found: LocateOutput, locale: Locale = 'zh'): Unlocated => {
  const blocked = unlocated(found.note, bytes, locale)
  return blocked ?? notFound(bytes, found.truncated, locale)
}
