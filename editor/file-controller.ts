// Drives a directly-opened data file (Parquet, CSV/TSV, JSON/NDJSON, Avro, SQLite, DuckDB):
// locates the file by fingerprint, reads schema/metadata and LIMIT/OFFSET preview batches with
// strict timeout guards, single-flight page reads, sequence tokens, and recoverable Retry hooks.
import type {
  CancelInput,
  DataFile,
  FileFingerprint,
  InspectInput,
  InspectOutput,
  LocateInput,
  LocateOutput,
  PageInput,
  PageOutput,
  RunInput,
  RunStarted,
  RunState
} from '../src/protocol'
import { fingerprintOf } from '../src/fingerprint'
import { MAX_DIRECT_BYTES, formatBytes } from './datafile'
import { emptyAnswer, type DataFileView } from './datafile-view'
import { readerFor, sqlText } from './format'
import { messages } from './i18n'

/** The pages of rows this frame fetches at a time (strict LIMIT/OFFSET batching). */
export const DATA_FILE_PAGE = 100

/** Default timeout for locate / inspect / run / page calls so loading never hangs forever. */
export const DEFAULT_TIMEOUT_MS = 15_000

/** Default fallback poll cadence when waiting on workbench.runState. */
export const DEFAULT_POLL_MS = 400

/** The kind of a file, from its suffix, as the data file list names it. */
export function kindOfDataFile(filePath: string): DataFile['kind'] {
  const lower = filePath.toLowerCase()
  if (/\.(csv|tsv)$/.test(lower)) return 'csv'
  if (/\.(json|ndjson|jsonl)$/.test(lower)) return 'json'
  if (/\.avro$/.test(lower)) return 'avro'
  if (/\.(sqlite|sqlite3|db)$/.test(lower)) return 'sqlite'
  if (/\.(duckdb|ddb)$/.test(lower)) return 'duckdb'
  return 'parquet'
}

/** The statement that reads the file, as a query document would hold it. */
export function queryFor(filePath: string, rows = DATA_FILE_PAGE, table?: string): string {
  const kind = kindOfDataFile(filePath)
  if (kind === 'sqlite') {
    const target = table ? `"${table.replace(/"/g, '""')}"` : 'sqlite_master'
    return `-- @sqlite ${sqlText(filePath)}\nSELECT *\nFROM ${target}\nLIMIT ${rows};\n`
  }
  if (kind === 'duckdb') {
    const target = table ? `db.${table}` : "duckdb_tables() WHERE database_name = 'db'"
    return `-- ${filePath}\nATTACH ${sqlText(filePath)} AS db (READ_ONLY);\nSELECT *\nFROM ${target}\nLIMIT ${rows};\n`
  }
  return `-- ${filePath}\nSELECT *\nFROM ${readerFor(kind)}(${sqlText(filePath)})\nLIMIT ${rows};\n`
}

export function pageSqlFor(filePath: string, batchOffset: number, table: string | null, pageSize = DATA_FILE_PAGE): string {
  const kind = kindOfDataFile(filePath)
  const lim = `LIMIT ${pageSize + 1} OFFSET ${batchOffset}`
  if (kind === 'sqlite') {
    const target = table ? `"${table.replace(/"/g, '""')}"` : 'sqlite_master'
    return `-- @sqlite ${sqlText(filePath)}\nSELECT * FROM ${target} ${lim}`
  }
  if (kind === 'duckdb') {
    const target = table ? `db.${table}` : "duckdb_tables() WHERE database_name = 'db'"
    return `ATTACH ${sqlText(filePath)} AS db (READ_ONLY);\nSELECT * FROM ${target} ${lim}`
  }
  return `SELECT * FROM ${readerFor(kind)}(${sqlText(filePath)}) ${lim}`
}

export interface DataFileHost {
  locate(input: LocateInput): Promise<LocateOutput>
  inspect(input: InspectInput): Promise<InspectOutput>
  run(input: RunInput): Promise<RunStarted>
  page(input: PageInput): Promise<PageOutput>
  cancel(input: CancelInput): Promise<{ cancelled: boolean }>
  onRunState(handler: (state: RunState) => void): () => void
  saveQuery?(filePath: string, sql: string): void
}

export interface DataFileControllerOptions {
  extension?: string
  initialWorkspaceId: string | null
  pageSize?: number
  timeoutMs?: number
  pollIntervalMs?: number
  fingerprint?: (bytes: Uint8Array) => Promise<FileFingerprint>
}

export interface DataFileController {
  start(bytes: Uint8Array): Promise<void>
  reload(bytes: Uint8Array): Promise<void>
  retryInspect(): Promise<void>
  retryRows(): Promise<void>
  nextPage(): Promise<void>
  prevPage(): Promise<void>
  selectTable(tableName: string): Promise<void>
  saveQuery(filePath: string): void
  dispose(): void
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, makeMessage: () => string): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(makeMessage())), timeoutMs)
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

export function createDataFileController(host: DataFileHost, view: DataFileView, options: DataFileControllerOptions): DataFileController {
  const pageSize = options.pageSize ?? DATA_FILE_PAGE
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_MS
  const computeFingerprint = options.fingerprint ?? fingerprintOf

  let workspaceId: string | null = options.initialWorkspaceId
  let currentBytes: Uint8Array = new Uint8Array(0)
  let currentPrint: FileFingerprint | null = null
  let activePath: string | null = null
  let activeTable: string | null = null
  let knownTables: string[] = []
  let offset = 0
  let disposed = false

  // Monotonic tokens prevent stale responses, retries, or Reload from Disk from clobbering newer state.
  let openGen = 0
  let inspectGen = 0
  let rowsGen = 0

  // Subscribe to runState once up front and buffer states that arrive before workbench.run returns
  // its runId, avoiding any race where a fast DuckDB query finishes before a listener attaches.
  const earlyRunStates = new Map<string, RunState>()
  const runWaiters = new Map<string, (state: RunState) => void>()
  const unsubscribeRunState = host.onRunState((state) => {
    const waiter = runWaiters.get(state.runId)
    if (waiter) {
      runWaiters.delete(state.runId)
      waiter(state)
      return
    }
    earlyRunStates.set(state.runId, state)
    if (earlyRunStates.size > 32) {
      const oldest = earlyRunStates.keys().next().value as string | undefined
      if (oldest !== undefined) earlyRunStates.delete(oldest)
    }
  })

  const renderInspectSafe = (answer: InspectOutput): void => {
    try {
      view.inspected(answer)
    } catch (error) {
      view.inspected({
        path: answer.path,
        schema: { title: '', columns: [], rows: [] },
        metadata: [],
        error: { message: messages(view.locale).fileRenderInspectError(messageOf(error)) }
      })
    }
  }

  const runInspect = async (): Promise<InspectOutput | null> => {
    if (disposed || activePath === null) return null
    const file = activePath
    const myGen = ++inspectGen
    view.inspecting?.()
    let inspected: InspectOutput
    try {
      inspected = await withTimeout(host.inspect({ workspaceId, path: file }), timeoutMs, () => {
        const m = messages(view.locale)
        return m.fileTimeoutError(m.fileOpInspect, Math.round(timeoutMs / 1000))
      })
    } catch (error) {
      inspected = { path: file, schema: { title: '', columns: [], rows: [] }, metadata: [], error: { message: messageOf(error) } }
    }
    if (disposed || myGen !== inspectGen) return null
    renderInspectSafe(inspected)
    return inspected
  }

  const fetchBatch = async (): Promise<void> => {
    if (disposed || activePath === null) return
    const file = activePath
    const batchOffset = offset
    const table = activeTable
    const myGen = ++rowsGen
    const isStale = (): boolean => disposed || myGen !== rowsGen

    view.rows(null, null)

    let started: RunStarted
    try {
      started = await withTimeout(
        host.run({
          client: 'data-file',
          workspaceId,
          sql: pageSqlFor(file, batchOffset, table, pageSize),
          autoLimit: false
        }),
        timeoutMs,
        () => {
          const m = messages(view.locale)
          return m.fileTimeoutError(m.fileOpStartPreview, Math.round(timeoutMs / 1000))
        }
      )
    } catch (error) {
      if (!isStale()) view.rows(null, messageOf(error))
      return
    }
    if (isStale()) {
      void host.cancel({ runId: started.runId }).catch(() => undefined)
      return
    }

    const currentRunId = started.runId

    const renderPageAnswer = (answer: PageOutput): boolean => {
      if (answer.unavailable !== undefined) return false
      const hasMore = answer.rows.length > pageSize
      const displayRows = (hasMore ? answer.rows.slice(0, pageSize) : answer.rows).map((row, idx) => [batchOffset + idx + 1, ...row.slice(1)])
      try {
        view.rows({ ...answer, rows: displayRows, returned: displayRows.length, from: batchOffset, hasMore }, null)
      } catch (error) {
        view.rows(null, messages(view.locale).fileRenderRowsError(messageOf(error)))
      }
      return true
    }

    // Coordinate runState delivery with a gentle single-flight fallback poll so:
    // 1. Fast runState events immediately read the page without duplicate concurrent workbench.page calls.
    // 2. Dropped/delayed panel events still recover cleanly via fallback polling.
    // 3. Hard deadline ALWAYS clears loading state and renders an actionable timeout error with Retry.
    let settled = false
    let inFlightPage: Promise<void> | null = null
    let pollTimer: ReturnType<typeof setTimeout> | null = null
    let wakePoll: (() => void) | null = null
    let releaseEventWaiter: (() => void) | null = null
    const deadline = Date.now() + timeoutMs

    const settle = (): void => {
      if (settled) return
      settled = true
      runWaiters.delete(currentRunId)
      if (pollTimer !== null) {
        clearTimeout(pollTimer)
        pollTimer = null
      }
      wakePoll?.()
      wakePoll = null
      releaseEventWaiter?.()
      releaseEventWaiter = null
    }

    const sleepUntilWake = (ms: number): Promise<void> =>
      new Promise<void>((resolve) => {
        if (settled || isStale()) {
          resolve()
          return
        }
        wakePoll = resolve
        pollTimer = setTimeout(() => {
          pollTimer = null
          wakePoll = null
          resolve()
        }, ms)
      })

    const finishWithError = (msg: string): void => {
      if (settled || isStale()) return
      settle()
      view.rows(null, msg)
    }

    const fetchAndRenderPage = async (): Promise<void> => {
      if (inFlightPage !== null) await inFlightPage
      if (settled || isStale()) return
      let work!: Promise<void>
      work = (async () => {
        try {
          const remaining = Math.max(2_000, deadline - Date.now())
          const answer = await withTimeout(host.page({ runId: currentRunId, page: 1, pageSize: pageSize + 1 }), remaining, () => {
            const m = messages(view.locale)
            return m.fileTimeoutError(m.fileOpReadPage, Math.round(remaining / 1000))
          })
          if (settled || isStale()) return
          if (renderPageAnswer(answer)) {
            settle()
          } else {
            finishWithError(answer.unavailable ?? messages(view.locale).filePageReadFailed)
          }
        } catch (error) {
          finishWithError(messageOf(error))
        } finally {
          if (inFlightPage === work) inFlightPage = null
        }
      })()
      inFlightPage = work
      await work
    }

    const waitStateOrSettle = (): Promise<RunState | null> =>
      new Promise<RunState | null>((resolve) => {
        const already = earlyRunStates.get(currentRunId)
        if (already !== undefined) {
          earlyRunStates.delete(currentRunId)
          resolve(already)
          return
        }
        releaseEventWaiter = () => resolve(null)
        runWaiters.set(currentRunId, (state) => {
          releaseEventWaiter = null
          resolve(state)
        })
      })

    const eventPromise = waitStateOrSettle().then(async (state) => {
      if (state === null || settled || isStale()) return
      if (state.state === 'done') {
        await fetchAndRenderPage()
      } else if (state.state === 'error') {
        finishWithError(state.error.hint ? `${state.error.message}\n\n${state.error.hint}` : state.error.message)
      } else {
        finishWithError(messages(view.locale).fileQueryCancelled)
      }
    })

    const fallbackPoll = (async () => {
      while (!settled && !isStale() && Date.now() < deadline) {
        const sleepMs = Math.min(pollIntervalMs, Math.max(20, deadline - Date.now()))
        await sleepUntilWake(sleepMs)
        if (settled || isStale()) return
        if (inFlightPage !== null) continue
        let pollWork!: Promise<void>
        pollWork = (async () => {
          let answer: PageOutput | null = null
          try {
            const remaining = Math.max(1_000, deadline - Date.now())
            answer = await withTimeout(host.page({ runId: currentRunId, page: 1, pageSize: pageSize + 1 }), remaining, () => {
              const m = messages(view.locale)
              return m.fileTimeoutError(m.fileOpReadPage, Math.round(remaining / 1000))
            })
          } catch {
            answer = null
          } finally {
            if (inFlightPage === pollWork) inFlightPage = null
          }
          if (settled || isStale() || answer === null) return
          if (renderPageAnswer(answer)) {
            settle()
            return
          }
          if (answer.unavailable && !/still running/i.test(answer.unavailable)) {
            finishWithError(answer.unavailable)
          }
        })()
        inFlightPage = pollWork
        await pollWork
      }
      if (!settled && !isStale()) {
        void host.cancel({ runId: currentRunId }).catch(() => undefined)
        const m = messages(view.locale)
        finishWithError(m.fileTimeoutError(m.fileOpPreview, Math.round(timeoutMs / 1000)))
      }
    })()

    await Promise.allSettled([eventPromise, fallbackPoll])
  }

  const show = async (found: string, expectedOpenGen: number): Promise<void> => {
    if (disposed || expectedOpenGen !== openGen) return
    activePath = found
    activeTable = null
    knownTables = []
    offset = 0
    const kind = kindOfDataFile(found)
    view.found(found, { path: found, kind, size: currentBytes.length })

    if (kind === 'sqlite' || kind === 'duckdb') {
      const inspected = await runInspect()
      if (disposed || expectedOpenGen !== openGen) return
      const tableMeta = inspected?.metadata.find((m) => /tables/i.test(m.title))
      if (tableMeta) {
        const nameIdx = tableMeta.columns.findIndex((c) => c === 'table_name' || c === 'name')
        const schemaIdx = tableMeta.columns.findIndex((c) => c === 'schema_name')
        if (nameIdx >= 0) {
          knownTables = tableMeta.rows
            .map((row) => {
              const tbl = String(row[nameIdx] ?? '')
              if (!tbl) return ''
              if (kind === 'duckdb' && schemaIdx >= 0 && row[schemaIdx]) {
                return `"${String(row[schemaIdx]).replace(/"/g, '""')}"."${tbl.replace(/"/g, '""')}"`
              }
              return tbl
            })
            .filter(Boolean)
        }
      }
      if (knownTables.length > 0) {
        activeTable = knownTables[0]
        view.tables?.(knownTables, activeTable)
      }
      await fetchBatch()
      return
    }

    // For single-table data files (Parquet, CSV, TSV, JSON, NDJSON, Avro), run inspect and first-page
    // preview in parallel so neither waits on the other and both slots stay independently recoverable.
    await Promise.all([runInspect(), fetchBatch()])
  }

  const locateIn = async (id: string, expectedOpenGen: number): Promise<void> => {
    if (disposed || expectedOpenGen !== openGen || currentPrint === null) return
    workspaceId = id
    view.searching()
    const found = await withTimeout(
      host.locate({ workspaceId: id, fingerprint: currentPrint, extension: options.extension }),
      timeoutMs,
      () => {
        const m = messages(view.locale)
        return m.fileTimeoutError(m.fileOpLocate, Math.round(timeoutMs / 1000))
      }
    ).catch((): LocateOutput => ({ root: null, matches: [], truncated: false, note: 'unknown-workspace' }))
    if (disposed || expectedOpenGen !== openGen) return
    if (found.workspaceId) workspaceId = found.workspaceId
    if (found.matches.length === 0) {
      view.explain((loc) => emptyAnswer(currentBytes.length, found, loc))
      return
    }
    if (found.matches.length > 1) {
      view.conflict(found.matches, currentBytes.length, (picked: string) => void show(picked, expectedOpenGen))
      return
    }
    await show(found.matches[0], expectedOpenGen)
  }

  const openBytes = async (bytes: Uint8Array): Promise<void> => {
    const myOpenGen = ++openGen
    // Invalidate any in-flight inspect or rows batch from an earlier open/reload.
    inspectGen++
    rowsGen++
    currentBytes = bytes

    if (bytes.length > MAX_DIRECT_BYTES) {
      activePath = null
      view.explain((loc) => {
        const m = messages(loc)
        return {
          title: m.fileTooLargeTitle,
          body: m.fileTooLargeBody(formatBytes(bytes.length), formatBytes(MAX_DIRECT_BYTES)),
          hint: m.fileTooLargeHint
        }
      })
      return
    }

    const print = await computeFingerprint(bytes)
    if (disposed || myOpenGen !== openGen) return
    const sameFile =
      activePath !== null &&
      workspaceId !== null &&
      currentPrint !== null &&
      currentPrint.bytes === print.bytes &&
      currentPrint.head === print.head &&
      currentPrint.tail === print.tail
    currentPrint = print

    if (sameFile && activePath !== null) {
      await show(activePath, myOpenGen)
      return
    }

    view.searching()
    const located = await withTimeout(
      host.locate({ workspaceId, fingerprint: print, extension: options.extension }),
      timeoutMs,
      () => {
        const m = messages(view.locale)
        return m.fileTimeoutError(m.fileOpLocate, Math.round(timeoutMs / 1000))
      }
    ).catch((): LocateOutput => ({ root: null, matches: [], truncated: false, note: 'unknown-workspace' }))
    if (disposed || myOpenGen !== openGen) return

    if (located.workspaceId) workspaceId = located.workspaceId
    if (located.matches.length === 0) {
      if (located.note === 'no-workspace' && (located.choices?.length ?? 0) > 0) {
        view.chooseWorkspace(located.choices ?? [], (id) => void locateIn(id, myOpenGen))
        return
      }
      view.explain((loc) => emptyAnswer(bytes.length, located, loc))
      return
    }
    if (located.matches.length > 1) {
      view.conflict(located.matches, bytes.length, (picked: string) => void show(picked, myOpenGen))
      return
    }
    await show(located.matches[0], myOpenGen)
  }

  return {
    start: (bytes) => openBytes(bytes),
    reload: (bytes) => openBytes(bytes),
    retryInspect: async () => {
      await runInspect()
    },
    retryRows: () => fetchBatch(),
    nextPage: () => {
      offset += pageSize
      return fetchBatch()
    },
    prevPage: () => {
      offset = Math.max(0, offset - pageSize)
      return fetchBatch()
    },
    selectTable: (tableName) => {
      activeTable = tableName
      offset = 0
      view.tables?.(knownTables, activeTable)
      return fetchBatch()
    },
    saveQuery: (filePath) => {
      host.saveQuery?.(filePath, queryFor(filePath, pageSize, activeTable ?? undefined))
    },
    dispose: () => {
      disposed = true
      openGen++
      inspectGen++
      rowsGen++
      runWaiters.clear()
      earlyRunStates.clear()
      unsubscribeRunState()
    }
  }
}
