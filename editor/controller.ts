// The editor's mind, with no DOM in it: what the worker has been asked, what it answered, and
// what is on show. editor/main.ts draws whatever the snapshot says.
import type { PluginRequestInput, PluginRequestOptions, PluginRequestOutput, PluginRequests } from 'orca/host'
import type { ColumnFilter, DataFile, ErrorInfo, FilesOutput, InspectTable, PageInput, PageOutput, ResultColumn, RunEnd, RunState, SortSpec } from '../src/protocol'

export type RequestFn = <K extends keyof PluginRequests>(
  name: K,
  input: PluginRequestInput<K>,
  options?: PluginRequestOptions
) => Promise<PluginRequestOutput<K>>

export interface QueryClientDeps {
  request: RequestFn
  /** Hears every `workbench.runState` the worker posts; returns what stops that. */
  listen: (handler: (state: RunState) => void) => () => void
  /** Names this frame in run requests, so states meant for another frame are ignored. */
  clientId?: string
  /** How long to wait for the worker's "cancelled" post after it said it stopped a run. */
  cancelGraceMs?: number
  /** Maximum time to wait for `workbench.files` before clearing loading and reporting timeout. */
  filesTimeoutMs?: number
  /** Whether queries get a LIMIT added when they have none; on unless asked otherwise. */
  autoLimit?: boolean
}

/** Posts are rate-limited and can be dropped, so a run is not left spinning past this. */
const CANCEL_GRACE_MS = 2_000
/** Guard against hanging `workbench.files` calls so the sidebar never stays stuck on loading. */
const FILES_TIMEOUT_MS = 35_000

export type Phase = 'idle' | 'running' | 'done' | 'error' | 'cancelled'

/** What a page request was asked for, so the grid can be labelled with it. */
export interface PageAsk {
  page: number
  sort?: SortSpec[]
  search?: string
  filters?: ColumnFilter[]
}

export interface PageView extends PageAsk {
  status: 'empty' | 'loading' | 'ready' | 'unavailable' | 'failed'
  data: PageOutput | null
  /** The worker's one sentence on why there is no page. */
  note: string | null
  error: string | null
  /** Rows left out of a shortened page are being fetched. */
  loadingMore: boolean
  moreError: string | null
}

export interface Snapshot {
  root: string | null
  files: DataFile[]
  filesLoading: boolean
  filesTruncated: boolean
  /** Why no files can be listed, as the worker put it. */
  filesNote: FilesOutput['note'] | null
  /** Why listing failed, as the host put it. */
  filesError: string | null
  /** The local workspaces to pick from, when the editor could not name one. */
  choices: { id: string; name: string; path: string }[]
  phase: Phase
  /** The run on show; null while its id is still on its way. */
  runId: string | null
  startedAt: number | null
  /** How long the run took, once it has ended. */
  elapsedMs: number | null
  /** Whether a query without a LIMIT of its own gets one added. */
  autoLimit: boolean
  result: Extract<RunEnd, { state: 'done' }> | null
  error: ErrorInfo | null
  /** The columns of the result on show, for its schema view; null until they are read. */
  schema: { columns: ResultColumn[]; unavailable: string | null } | null
  /** Basic summary statistics (`SUMMARIZE`) for the result on show; null until read. */
  stats: { table: InspectTable; unavailable: string | null } | null
  page: PageView
}

type Listener = () => void

const newClientId = (): string =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const EMPTY_PAGE: PageView = {
  status: 'empty',
  page: 1,
  sort: undefined,
  search: undefined,
  filters: undefined,
  data: null,
  note: null,
  error: null,
  loadingMore: false,
  moreError: null
}

/** One editor tab's view of the workbench worker. Nothing here runs SQL on its own. */
export class QueryClient {
  private readonly deps: QueryClientDeps
  private readonly clientId: string
  private readonly cancelGraceMs: number
  private readonly filesTimeoutMs: number
  private readonly listeners = new Set<Listener>()
  private readonly stopListening: () => void
  private readonly timers = new Set<ReturnType<typeof setTimeout>>()
  private state: Snapshot = {
    root: null,
    files: [],
    filesLoading: false,
    filesTruncated: false,
    filesNote: null,
    filesError: null,
    choices: [],
    phase: 'idle',
    runId: null,
    startedAt: null,
    elapsedMs: null,
    autoLimit: true,
    result: null,
    error: null,
    schema: null,
    stats: null,
    page: EMPTY_PAGE
  }
  private filesSeq = 0
  private pageSeq = 0
  private pageSize = 100
  private ask: PageAsk = { page: 1 }
  /** States that arrived before the id of the run they belong to did. */
  private readonly early = new Map<string, RunState>()

  constructor(deps: QueryClientDeps) {
    this.deps = deps
    this.clientId = deps.clientId ?? newClientId()
    this.cancelGraceMs = deps.cancelGraceMs ?? CANCEL_GRACE_MS
    this.filesTimeoutMs = deps.filesTimeoutMs ?? FILES_TIMEOUT_MS
    this.stopListening = deps.listen((state) => this.receive(state))
    this.state = { ...this.state, autoLimit: deps.autoLimit ?? true }
  }

  get snapshot(): Snapshot {
    return this.state
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  dispose(): void {
    this.stopListening()
    this.listeners.clear()
    for (const timer of this.timers) clearTimeout(timer)
    this.timers.clear()
  }

  /** Runs `later` once, unless the client is disposed first. */
  private after(ms: number, later: () => void): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer)
      later()
    }, ms)
    // In Node, a timer the process need not wait for.
    ;(timer as { unref?: () => void }).unref?.()
    this.timers.add(timer)
  }

  /** True while a query of this editor is with the worker. */
  private busy(): boolean {
    return this.state.phase === 'running'
  }

  private set(patch: Partial<Snapshot>): void {
    this.state = { ...this.state, ...patch }
    for (const listener of this.listeners) listener()
  }

  async loadFiles(workspaceId: string | null): Promise<void> {
    const seq = ++this.filesSeq
    // Clear stale entries immediately so switching data sources (e.g. local <-> SSH) never leaves
    // files from the previous source visible while the new listing is in flight.
    this.set({
      root: null,
      files: [],
      filesTruncated: false,
      filesNote: null,
      filesError: null,
      choices: [],
      filesLoading: true
    })
    let timer: ReturnType<typeof setTimeout> | null = null
    let output: FilesOutput | null = null
    let failure: string | null = null
    try {
      const requestTimeoutMs = Math.min(this.filesTimeoutMs, 30_000)
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Listing data files timed out (over ${Math.round(this.filesTimeoutMs / 1000)}s). Check directory size or network connection and retry.`))
        }, this.filesTimeoutMs)
        ;(timer as { unref?: () => void }).unref?.()
      })
      output = await Promise.race([
        this.deps.request('workbench.files', { workspaceId }, { timeoutMs: requestTimeoutMs }),
        timeoutPromise
      ])
    } catch (error) {
      failure = messageOf(error)
    } finally {
      if (timer !== null) clearTimeout(timer)
      if (seq === this.filesSeq) {
        if (output !== null) {
          this.set({
            root: output.root,
            files: output.files,
            filesTruncated: output.truncated,
            filesNote: output.note ?? null,
            filesError: null,
            choices: output.choices ?? [],
            filesLoading: false
          })
        } else {
          this.set({
            root: null,
            files: [],
            filesTruncated: false,
            filesNote: null,
            filesError: failure ?? 'Could not list data files.',
            choices: [],
            filesLoading: false
          })
        }
      }
    }
  }

  /** Sends the SQL to the worker and returns once the run has an id; its end arrives as a post. */
  async run(input: { workspaceId: string | null; sql: string; autoLimit?: boolean; limit?: number; offset?: number }): Promise<void> {
    const sql = input.sql.trim()
    if (sql === '' || this.busy()) return
    const autoLimit = input.autoLimit ?? this.state.autoLimit
    const startedAt = Date.now()
    this.pageSeq++
    this.ask = { page: 1 }
    this.set({ phase: 'running', runId: null, startedAt, elapsedMs: null, result: null, error: null, schema: null, stats: null, page: EMPTY_PAGE })
    let runId: string
    try {
      // With the limit on, the setting says how many rows; so it is only named when it is off or overridden.
      const payload: PluginRequestInput<'workbench.run'> = autoLimit
        ? { client: this.clientId, workspaceId: input.workspaceId, sql }
        : { client: this.clientId, workspaceId: input.workspaceId, sql, autoLimit: false }
      if (input.limit !== undefined) payload.limit = input.limit
      if (input.offset !== undefined && input.offset > 0) payload.offset = input.offset
      const started = await this.deps.request('workbench.run', payload)
      runId = started.runId
    } catch (error) {
      this.set({ phase: 'error', elapsedMs: Date.now() - startedAt, error: { message: messageOf(error) } })
      return
    }
    // Cancelled here while the request was on its way: its result is not wanted.
    if (this.state.phase !== 'running') return
    const early = this.early.get(runId)
    this.early.delete(runId)
    if (early) this.finish(early)
    else this.set({ runId })
  }

  /** Whether queries without a LIMIT of their own get one added. */
  setAutoLimit(on: boolean): void {
    this.set({ autoLimit: on })
  }

  /** Sorts the whole result by one column: up first, then down, then no longer by it. */
  async sortBy(column: string): Promise<void> {
    const current = this.state.page.sort?.find((spec) => spec.column === column)
    const direction = !current ? 'asc' : current.direction === 'asc' ? 'desc' : null
    await this.loadPage(1, { sort: direction ? [{ column, direction }] : undefined })
  }

  /** Keeps the rows that contain the text anywhere, in any column, ignoring case. */
  async search(text: string): Promise<void> {
    await this.loadPage(1, { search: text.trim() || undefined })
  }

  /** Applies column-level filters server/engine-side before LIMIT/OFFSET. */
  async setFilters(filters: ColumnFilter[]): Promise<void> {
    await this.loadPage(1, { filters: filters.length > 0 ? filters : undefined })
  }

  /** Asks the worker to stop the run; the worker posts when it has. */
  async cancel(): Promise<void> {
    if (this.state.phase !== 'running') return
    const runId = this.state.runId
    if (runId === null) {
      // Nothing to tell apart from a later run yet: give up here, and drop whatever it posts.
      this.set({ phase: 'cancelled' })
      return
    }
    let answer: { cancelled: boolean }
    try {
      answer = await this.deps.request('workbench.cancel', { runId })
    } catch {
      answer = { cancelled: false }
    }
    // The worker no longer knows the run, so it will never post about it.
    if (answer.cancelled === false) {
      if (this.state.phase === 'running' && this.state.runId === runId) this.set({ phase: 'cancelled' })
      return
    }
    // It said it stopped the run and will post that; should that post go missing, give up on it.
    this.after(this.cancelGraceMs, () => {
      if (this.state.phase === 'running' && this.state.runId === runId) this.set({ phase: 'cancelled' })
    })
  }

  /** Loads a page of the finished run on show. */
  async loadPage(page: number, ask: Omit<PageAsk, 'page'> = {}): Promise<void> {
    const { runId, phase } = this.state
    if (runId === null || phase !== 'done') return
    this.ask = { ...this.ask, ...ask, page }
    const { sort, search, filters } = this.ask
    const seq = ++this.pageSeq
    const pageSize = this.pageSize
    // Every answer about this request is labelled with what was asked, in the terms of the grid.
    const view = (state: Pick<PageView, 'status' | 'data' | 'note' | 'error'>): PageView => ({
      page,
      sort,
      search,
      filters,
      loadingMore: false,
      moreError: null,
      ...state
    })
    this.set({ page: view({ status: 'loading', data: null, note: null, error: null }) })
    let output: Awaited<ReturnType<RequestFn>>
    try {
      // Only what was asked for: the host checks the request against the declared shape, and a
      // key set to `undefined` is not the same thing as a key left out.
      const req: PageInput = { runId, page, pageSize }
      if (sort !== undefined) req.sort = sort
      if (search !== undefined) req.search = search
      if (filters !== undefined && filters.length > 0) req.filters = filters
      output = await this.deps.request('workbench.page', req)
    } catch (error) {
      if (seq === this.pageSeq) this.set({ page: view({ status: 'failed', data: null, note: null, error: messageOf(error) }) })
      return
    }
    if (seq !== this.pageSeq) return
    this.set({
      page:
        output.unavailable !== undefined
          ? view({ status: 'unavailable', data: null, note: output.unavailable, error: null })
          : view({ status: 'ready', data: output, note: null, error: null })
    })
  }

  /** Adds to the page on show the rows a shortened answer left out, keeping the page it is. */
  async more(): Promise<void> {
    const { runId, phase, page } = this.state
    const data = page.data
    if (runId === null || phase !== 'done' || page.status !== 'ready' || !data?.shortened || page.loadingMore) return
    const seq = ++this.pageSeq
    this.set({ page: { ...page, loadingMore: true, moreError: null } })
    try {
      const ask: PageInput = {
        runId,
        page: data.page,
        pageSize: this.pageSize,
        offset: (data.page - 1) * data.pageSize + data.rows.length
      }
      if (page.sort !== undefined) ask.sort = page.sort
      if (page.search !== undefined) ask.search = page.search
      if (page.filters !== undefined && page.filters.length > 0) ask.filters = page.filters
      const output = await this.deps.request('workbench.page', ask)
      // Another page was asked for meanwhile; this one is no longer on show.
      if (seq !== this.pageSeq) return
      if (output.unavailable !== undefined) {
        this.set({ page: { ...page, loadingMore: false, moreError: output.unavailable } })
        return
      }
      this.set({
        page: {
          ...page,
          loadingMore: false,
          data: { ...data, rows: [...data.rows, ...output.rows], returned: data.returned + output.returned, shortened: output.shortened }
        }
      })
    } catch (error) {
      if (seq === this.pageSeq) this.set({ page: { ...page, loadingMore: false, moreError: messageOf(error) } })
    }
  }

  /** Reads the columns of the result on show, for its schema view. */
  async loadSchema(): Promise<void> {
    const { runId, phase } = this.state
    if (runId === null || phase !== 'done') return
    this.set({ schema: null })
    try {
      const answer = await this.deps.request('workbench.describe', { runId })
      this.set({ schema: { columns: answer.columns, unavailable: answer.unavailable ?? null } })
    } catch (error) {
      this.set({ schema: { columns: [], unavailable: messageOf(error) } })
    }
  }

  /** Computes basic summary statistics (`SUMMARIZE`) for the result on show. */
  async loadStats(): Promise<void> {
    const { runId, phase } = this.state
    if (runId === null || phase !== 'done') return
    this.set({ stats: null })
    try {
      const answer = await this.deps.request('workbench.summarize', { runId })
      this.set({ stats: { table: answer.table, unavailable: answer.unavailable ?? null } })
    } catch (error) {
      this.set({ stats: { table: { title: 'Summary Statistics', columns: [], rows: [] }, unavailable: messageOf(error) } })
    }
  }

  setPageSize(pageSize: number): Promise<void> {
    this.pageSize = pageSize
    return this.loadPage(1)
  }

  private receive(state: RunState): void {
    // Another frame's run, or one this editor never asked for.
    if (state.client !== this.clientId) return
    if (this.state.phase !== 'running') return
    if (this.state.runId === null) {
      this.early.set(state.runId, state)
      if (this.early.size > 16) this.early.delete(this.early.keys().next().value as string)
      return
    }
    if (this.state.runId !== state.runId) return
    this.finish(state)
  }

  private finish(state: RunState): void {
    if (state.state === 'done') {
      this.set({ phase: 'done', runId: state.runId, elapsedMs: state.elapsedMs, result: state })
      void this.loadPage(1)
    } else if (state.state === 'error') {
      this.set({ phase: 'error', runId: state.runId, elapsedMs: state.elapsedMs, error: state.error })
    } else {
      this.set({ phase: 'cancelled', runId: state.runId })
    }
  }
}
