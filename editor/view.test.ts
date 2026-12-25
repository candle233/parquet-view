// Exercises editor/view.ts in Node without a browser: verifies bilingual Chinese / English
// rendering and live switching via the toolbar toggle and view.setLocale().
import { assert, test } from 'orca/testing'
import type { Snapshot } from './controller'
import { createView, type ViewActions } from './view'

class MiniClassList {
  private readonly items = new Set<string>()
  constructor(initial = '') {
    for (const token of initial.split(/\s+/).filter(Boolean)) this.items.add(token)
  }
  add(...tokens: string[]): void {
    for (const token of tokens) this.items.add(token)
  }
  remove(...tokens: string[]): void {
    for (const token of tokens) this.items.delete(token)
  }
  toggle(token: string, force?: boolean): boolean {
    const next = force ?? !this.items.has(token)
    if (next) this.items.add(token)
    else this.items.delete(token)
    return next
  }
  contains(token: string): boolean {
    return this.items.has(token)
  }
  toString(): string {
    return [...this.items].join(' ')
  }
}

class MiniElement {
  readonly children: MiniElement[] = []
  readonly attributes = new Map<string, string>()
  readonly dataset: Record<string, string> = {}
  readonly style: Record<string, string> = {}
  readonly listeners = new Map<string, Array<(event: unknown) => void>>()
  parentElement: MiniElement | null = null
  classList = new MiniClassList()
  title = ''
  placeholder = ''
  label = ''
  value = ''
  type = ''
  min = ''
  max = ''
  checked = false
  disabled = false
  selected = false
  private _text = ''

  constructor(readonly tagName: string) {}

  get className(): string {
    return this.classList.toString()
  }
  set className(value: string) {
    this.classList = new MiniClassList(value)
  }

  get textContent(): string {
    if (this.children.length === 0) return this._text
    return [this._text, ...this.children.map((child) => child.textContent)].filter(Boolean).join('')
  }
  set textContent(value: string) {
    this._text = value
    this.children.length = 0
  }

  get options(): MiniElement[] {
    return this.all().filter((node) => node.tagName === 'option')
  }

  set innerHTML(html: string) {
    this.children.length = 0
    this._text = ''
    parseInto(this, html)
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value)
    if (name === 'class') this.className = value
    else if (name === 'title') this.title = value
    else if (name === 'placeholder') this.placeholder = value
    else if (name === 'label') this.label = value
    else if (name === 'value') this.value = value
    else if (name === 'type') this.type = value
    else if (name === 'checked') this.checked = true
    else if (name.startsWith('data-')) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
      this.dataset[camel] = value
    }
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }

  append(...nodes: Array<MiniElement | string>): void {
    for (const node of nodes) {
      if (typeof node === 'string') {
        const text = new MiniElement('#text')
        text._text = node
        text.parentElement = this
        this.children.push(text)
      } else if (node.tagName === '#fragment') {
        for (const child of node.children) {
          child.parentElement = this
          this.children.push(child)
        }
        node.children.length = 0
      } else {
        node.parentElement = this
        this.children.push(node)
      }
    }
  }

  replaceChildren(...nodes: Array<MiniElement | string>): void {
    this.children.length = 0
    this._text = ''
    this.append(...nodes)
  }

  addEventListener(type: string, handler: (event: unknown) => void): void {
    const list = this.listeners.get(type) ?? []
    list.push(handler)
    this.listeners.set(type, list)
  }

  dispatch(type: string, event: Record<string, unknown>): void {
    let cursor: MiniElement | null = this
    while (cursor) {
      for (const fn of cursor.listeners.get(type) ?? []) fn(event)
      cursor = cursor.parentElement
    }
  }

  click(): void {
    this.dispatch('click', { target: this })
  }

  focus(): void {}
  select(): void {}

  matches(selector: string): boolean {
    const attrMatch = /^([a-z0-9_-]*)\[([a-z0-9_-]+)(?:="([^"]*)")?\]$/i.exec(selector)
    if (attrMatch) {
      const [, tag, attr, expected] = attrMatch
      if (tag && this.tagName !== tag.toLowerCase()) return false
      if (!this.attributes.has(attr)) {
        if (attr.startsWith('data-')) {
          const camel = attr.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
          if (!(camel in this.dataset)) return false
          return expected === undefined || this.dataset[camel] === expected
        }
        return false
      }
      return expected === undefined || this.attributes.get(attr) === expected
    }
    if (selector.startsWith('.')) return this.classList.contains(selector.slice(1))
    return this.tagName === selector.toLowerCase()
  }

  closest(selector: string): MiniElement | null {
    let cursor: MiniElement | null = this
    while (cursor) {
      if (cursor.matches(selector)) return cursor
      cursor = cursor.parentElement
    }
    return null
  }

  all(): MiniElement[] {
    return [this, ...this.children.flatMap((child) => child.all())]
  }

  querySelector(selector: string): MiniElement | null {
    for (const node of this.all()) {
      if (node !== this && node.matches(selector)) return node
    }
    return null
  }

  fullText(): string {
    return this.all()
      .map((node) => (node.children.length === 0 ? node._text : ''))
      .filter(Boolean)
      .join(' ')
  }
}

const VOID_TAGS = new Set(['input', 'br', 'hr', 'img'])

function parseInto(root: MiniElement, html: string): void {
  const stack: MiniElement[] = [root]
  const tokenRe = /<\/([a-z0-9]+)>|<([a-z0-9]+)([^>]*)>|([^<]+)/gi
  let match: RegExpExecArray | null
  while ((match = tokenRe.exec(html)) !== null) {
    if (match[1]) {
      const closing = match[1].toLowerCase()
      while (stack.length > 1 && stack.at(-1)!.tagName !== closing) stack.pop()
      if (stack.length > 1) stack.pop()
    } else if (match[2]) {
      const tag = match[2].toLowerCase()
      const attrs = match[3] ?? ''
      const node = new MiniElement(tag)
      const attrRe = /([a-z0-9_-]+)(?:="([^"]*)")?/gi
      let attrMatch: RegExpExecArray | null
      while ((attrMatch = attrRe.exec(attrs)) !== null) {
        node.setAttribute(attrMatch[1], attrMatch[2] ?? '')
      }
      stack.at(-1)!.append(node)
      if (!VOID_TAGS.has(tag) && !attrs.trim().endsWith('/')) stack.push(node)
    } else if (match[4]) {
      const text = match[4].trim()
      if (text) stack.at(-1)!.append(text)
    }
  }
}

function installMiniDom(): void {
  ;(globalThis as unknown as { document: unknown }).document = {
    activeElement: null,
    createElement: (tag: string) => new MiniElement(tag.toLowerCase()),
    createDocumentFragment: () => new MiniElement('#fragment')
  }
}

function noopActions(overrides: Partial<ViewActions> = {}): ViewActions {
  return {
    run: () => undefined,
    runBatch: () => undefined,
    cancel: () => undefined,
    open: () => undefined,
    pageSize: () => undefined,
    more: () => undefined,
    pick: () => undefined,
    preview: () => undefined,
    refresh: () => undefined,
    sort: () => undefined,
    search: () => undefined,
    setFilters: () => undefined,
    autoLimit: () => undefined,
    copy: () => undefined,
    detail: () => undefined,
    inspect: () => undefined,
    closeInspect: () => undefined,
    exportResult: () => undefined,
    exportPage: () => undefined,
    loadSchema: () => undefined,
    loadStats: () => undefined,
    chooseWorkspace: () => undefined,
    openEngine: () => undefined,
    saveEngine: () => undefined,
    openSsh: () => undefined,
    connectSsh: () => undefined,
    saveSsh: () => undefined,
    deleteSsh: () => undefined,
    backToLocal: () => undefined,
    ...overrides
  }
}

const sampleSnapshot = (): Snapshot => ({
  root: '/workspace/demo',
  files: [{ path: 'data/sales.parquet', kind: 'parquet', size: 4096 }],
  filesLoading: false,
  filesTruncated: false,
  filesNote: null,
  filesError: null,
  choices: [],
  phase: 'done',
  runId: 'run-1',
  startedAt: 1000,
  elapsedMs: 18,
  autoLimit: true,
  result: {
    state: 'done',
    rowCount: 1000,
    columnCount: 2,
    elapsedMs: 18,
    truncated: true,
    appliedLimit: 1000,
    appliedOffset: 0,
    limitKind: 'auto',
    engine: 'wasm'
  },
  error: null,
  schema: null,
  stats: null,
  page: {
    status: 'ready',
    page: 1,
    sort: [{ column: 'amount', direction: 'desc' }],
    search: undefined,
    filters: [{ column: 'region', op: 'contains', value: 'East' }],
    data: {
      columns: ['region', 'amount'],
      types: ['VARCHAR', 'DOUBLE'],
      rows: [[1, 'East', 42.5]],
      rowCount: 1000,
      page: 1,
      pageCount: 10,
      pageSize: 100,
      returned: 1,
      shortened: false
    },
    note: null,
    error: null,
    loadingMore: false,
    moreError: null
  }
})

test('query editor view renders Chinese by default and switches live to English via toolbar switcher', () => {
  installMiniDom()
  const changes: string[] = []
  const view = createView(noopActions({ setLanguage: (lang) => changes.push(lang) }), { pageSize: 100, locale: 'zh' })
  view.render(sampleSnapshot())
  view.showEngine({ hostId: 'ssh:prod', engine: '/usr/bin/duckdb', from: 'setting' })
  view.showSsh([
    {
      id: 's1',
      label: 'prod (已连接)',
      host: '192.0.2.10',
      path: '/data',
      source: 'orca',
      transport: 'orca-env',
      environment: '192.0.2.10',
      connected: true
    }
  ])

  const root = view.root as unknown as MiniElement
  const zhText = root.fullText()
  assert.match(zhText, /数据文件/)
  assert.match(zhText, /运行/)
  assert.match(zhText, /自动 LIMIT/)
  assert.match(zhText, /复制本页/)
  assert.match(zhText, /列筛选：/)
  assert.match(zhText, /1,000 行 · 2 列 · 18 ms · wasm 引擎/)
  assert.match(zhText, /第 1–1 行，共 1,000 行/)
  assert.match(zhText, /prod \(已连接\)/)

  // Click EN button in toolbar.
  const enButton = root.querySelector('[data-lang="en"]')!
  assert.ok(enButton, 'EN language button is present in toolbar')
  enButton.click()
  assert.equal(view.locale, 'en')
  assert.deepEqual(changes, ['en'])

  const enText = root.fullText()
  assert.match(enText, /Data Files/)
  assert.match(enText, /Run/)
  assert.match(enText, /Auto LIMIT/)
  assert.match(enText, /Copy page/)
  assert.match(enText, /Filters:/)
  assert.match(enText, /1,000 rows · 2 cols · 18 ms · wasm engine/)
  assert.match(enText, /Rows 1–1 of 1,000/)
  assert.match(enText, /Next batch \(\+1,000\)/)
  assert.match(enText, /This workspace is on ssh:prod/)
  assert.match(enText, /prod \(connected\)/)
  assert.equal(root.querySelector('.dw-filter')!.placeholder, 'Filter files')
  assert.equal(root.querySelector('.dw-search')!.placeholder, 'Search all result rows')
  assert.match(root.querySelector('.dw-sort')!.title, /Sort by region/)

  // Switch back to Chinese via view.setLocale('zh').
  view.setLocale('zh')
  assert.equal(view.locale, 'zh')
  assert.equal(root.querySelector('.dw-filter')!.placeholder, '筛选文件')
  assert.match(root.querySelector('.dw-sort')!.title, /按 region 排序/)
})

test('data-file mode exposes Save SQL, File Info, active tree row highlight, and bilingual contextual banners', () => {
  installMiniDom()
  let saveClicks = 0
  const inspected: string[] = []
  const pickedConflicts: string[] = []
  let retried = 0
  const view = createView(
    noopActions({
      saveSql: () => saveClicks++,
      inspect: (file) => inspected.push(file.path)
    }),
    { pageSize: 100, locale: 'zh' }
  )
  const root = view.root as unknown as MiniElement
  const saveBtn = root.querySelector('.dw-save-sql')!
  const fileInfoBtn = root.querySelector('.dw-file-info')!
  assert.equal(saveBtn.classList.contains('dw-hidden'), false)
  assert.equal(saveBtn.textContent, '保存 SQL')
  assert.equal(fileInfoBtn.classList.contains('dw-hidden'), true)

  saveBtn.click()
  assert.equal(saveClicks, 1)

  const idleSnap: Snapshot = {
    ...sampleSnapshot(),
    phase: 'idle',
    runId: null,
    result: null,
    page: { ...sampleSnapshot().page, status: 'empty', data: null }
  }
  view.render(idleSnap)

  // Conflict banner renders choices and switches live to English.
  view.setBanner({
    kind: 'conflict',
    matches: ['a/sales.parquet', 'b/sales.parquet'],
    bytes: 4096,
    pick: (p) => pickedConflicts.push(p)
  })
  assert.match(root.fullText(), /有多个文件匹配/)
  view.setLocale('en')
  assert.equal(saveBtn.textContent, 'Save SQL')
  assert.match(root.fullText(), /Multiple files match/)
  const choiceBtn = root.all().find((n) => n.tagName === 'button' && n.textContent === 'b/sales.parquet')!
  assert.ok(choiceBtn)
  choiceBtn.click()
  assert.deepEqual(pickedConflicts, ['b/sales.parquet'])

  // Error banner renders Retry button.
  view.setBanner({ kind: 'error', message: '读取结构与元数据超时（超过 15 秒），请点击重试。', retry: () => retried++ })
  assert.match(root.fullText(), /Reading schema and metadata timed out/)
  const retryBtn = root.all().find((n) => n.tagName === 'button' && n.textContent === 'Retry')!
  assert.ok(retryBtn)
  retryBtn.click()
  assert.equal(retried, 1)

  // Active file reveals File Info button and highlights the row in the sidebar tree.
  const active = { path: 'data/sales.parquet', kind: 'parquet' as const, size: 4096 }
  view.setActiveFile(active)
  assert.equal(fileInfoBtn.classList.contains('dw-hidden'), false)
  assert.equal(fileInfoBtn.textContent, 'File Info')
  assert.ok(root.querySelector('.dw-row-active'), 'opened file row is highlighted in sidebar')
  fileInfoBtn.click()
  assert.deepEqual(inspected, ['data/sales.parquet'])

  // Running a query automatically clears any pre-query banner.
  view.render(sampleSnapshot())
  assert.equal(root.querySelector('.dw-banner'), null)
})

test('remote server dialog connects via Orca environment or direct SSH with optional private key without ssh config', () => {
  installMiniDom()
  const connected: Array<{ host: string; transport?: string; environment?: string; identityFile?: string; path: string }> = []
  const view = createView(
    noopActions({
      connectSsh: (input) =>
        connected.push({
          host: input.host,
          transport: input.transport,
          environment: input.environment,
          identityFile: input.identityFile,
          path: input.path
        })
    }),
    { pageSize: 100, locale: 'zh' }
  )
  view.showSsh([
    {
      id: 'orca-env:192.0.2.10:/data/warehouse',
      label: '192.0.2.10 · warehouse',
      host: '192.0.2.10',
      path: '/data/warehouse',
      source: 'orca',
      transport: 'orca-env',
      environment: '192.0.2.10',
      connected: true
    }
  ])
  const root = view.root as unknown as MiniElement
  const dialogText = root.fullText()
  assert.match(dialogText, /Orca 环境/)
  assert.match(dialogText, /私钥路径（可选）/)
  assert.equal(/SSH配置/.test(dialogText), false)

  // Clicking Connect on the discovered Orca environment forwards transport: 'orca-env' and environment.
  const pickBtn = root.querySelector('[data-act="ssh-pick"]')!
  assert.ok(pickBtn)
  pickBtn.click()
  assert.deepEqual(connected[0], {
    host: '192.0.2.10',
    transport: 'orca-env',
    environment: '192.0.2.10',
    identityFile: undefined,
    path: '/data/warehouse'
  })

  // Submitting the manual direct-connect form forwards transport: 'ssh' and identityFile.
  root.querySelector('.dw-ssh-host')!.value = '198.51.100.12'
  root.querySelector('.dw-ssh-user')!.value = 'alice'
  root.querySelector('.dw-ssh-key')!.value = '~/.ssh/id_ed25519'
  root.querySelector('.dw-ssh-path')!.value = '/srv/lake'
  root.querySelector('[data-act="ssh-connect-custom"]')!.click()
  assert.deepEqual(connected[1], {
    host: '198.51.100.12',
    transport: 'ssh',
    environment: undefined,
    identityFile: '~/.ssh/id_ed25519',
    path: '/srv/lake'
  })

  // Sidebar badge switches cleanly between Chinese and English.
  view.setSshBanner('192.0.2.10 (已连接)')
  assert.equal(root.querySelector('.dw-ssh-badge-text')!.textContent, '远端: 192.0.2.10 (已连接)')
  view.setLocale('en')
  assert.equal(root.querySelector('.dw-ssh-badge-text')!.textContent, 'Remote: 192.0.2.10 (connected)')
})
