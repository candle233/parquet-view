// Opens a directly-opened data file (Parquet, CSV/TSV, JSON/NDJSON, Avro, SQLite, DuckDB)
// straight into the full Query Workbench: locates the workspace file by byte fingerprint,
// pre-fills an auto-limited SQL query without ever modifying the data file, and runs it.
import { fingerprintOf } from '../src/fingerprint'
import type { DataFile, FileFingerprint, InspectInput, InspectOutput, LocateInput, LocateOutput } from '../src/protocol'
import { MAX_DIRECT_BYTES, notFound, unlocated, type Unlocated } from './datafile'
import { readerFor, sqlText } from './format'
import { messages, type Locale } from './i18n'

/** Default timeout for locate and database table-discovery calls so opening never hangs. */
export const DEFAULT_LOCATE_TIMEOUT_MS = 15_000

/** The kind of a file, from its suffix, matching the workspace file list. */
export function kindOfDataFile(filePath: string): DataFile['kind'] {
  const lower = filePath.toLowerCase()
  if (/\.(csv|tsv)$/.test(lower)) return 'csv'
  if (/\.(json|ndjson|jsonl)$/.test(lower)) return 'json'
  if (/\.avro$/.test(lower)) return 'avro'
  if (/\.(sqlite|sqlite3|db)$/.test(lower)) return 'sqlite'
  if (/\.(duckdb|ddb)$/.test(lower)) return 'duckdb'
  return 'parquet'
}

/** Extracts user-facing table names from an inspect result for SQLite / DuckDB files. */
export function extractTableNames(kind: 'sqlite' | 'duckdb', inspected: InspectOutput): string[] {
  const tableMeta = inspected.metadata.find((m) => /tables/i.test(m.title))
  if (!tableMeta) return []
  const nameIdx = tableMeta.columns.findIndex((c) => c === 'table_name' || c === 'name')
  const schemaIdx = tableMeta.columns.findIndex((c) => c === 'schema_name')
  if (nameIdx < 0) return []
  return tableMeta.rows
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

/**
 * Initial SQL pre-filled in the query editor when opening a data file directly.
 * Deliberately omits a hard LIMIT clause so the workbench's Auto LIMIT + batch pager
 * (`上一批 / 下一批`, limit switcher) and subsequent WHERE edits work seamlessly.
 */
export function initialQueryFor(filePath: string, options?: { table?: string; tables?: string[] }): string {
  const kind = kindOfDataFile(filePath)
  const tablesNote =
    options?.tables && options.tables.length > 1 ? `-- Tables: ${options.tables.slice(0, 12).join(', ')}${options.tables.length > 12 ? ', ...' : ''}\n` : ''
  if (kind === 'sqlite') {
    const target = options?.table ? `"${options.table.replace(/"/g, '""')}"` : 'sqlite_master'
    return `-- @sqlite ${sqlText(filePath)}\n${tablesNote}SELECT *\nFROM ${target};\n`
  }
  if (kind === 'duckdb') {
    const target = options?.table ? `db.${options.table}` : "duckdb_tables() WHERE database_name = 'db'"
    return `-- ${filePath}\n${tablesNote}ATTACH ${sqlText(filePath)} AS db (READ_ONLY);\nSELECT *\nFROM ${target};\n`
  }
  return `-- ${filePath}\nSELECT *\nFROM ${readerFor(kind)}(${sqlText(filePath)});\n`
}

/** Standalone LIMIT-capped query document template for Save As `.duck.sql`. */
export function queryFor(filePath: string, rows = 100, table?: string): string {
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

/** Resolves an actionable Unlocated explanation for a locate miss. */
export function emptyLocateAnswer(bytes: number, found: LocateOutput, locale: Locale = 'zh'): Unlocated {
  return unlocated(found.note, bytes, locale) ?? notFound(bytes, found.truncated, locale)
}

/** Contextual banner rendered in the Query Workbench result pane while locating or disambiguating a data file. */
export type DataFileBanner =
  | { kind: 'searching' }
  | { kind: 'too-large'; bytes: number }
  | { kind: 'unlocated'; bytes: number; located: LocateOutput }
  | { kind: 'choose-workspace'; choices: { id: string; name: string; path: string }[]; pick: (id: string) => void }
  | { kind: 'conflict'; matches: string[]; bytes: number; pick: (path: string) => void }
  | { kind: 'error'; message: string; retry: () => void }

export interface DataFileOpenerHost {
  locate(input: LocateInput): Promise<LocateOutput>
  inspect(input: InspectInput): Promise<InspectOutput>
  /** Optional read-only staging fallback when the file lives outside all local workspaces (e.g. remote host or standalone folder). */
  stageBytes?(bytes: Uint8Array, extension?: string): Promise<{ workspaceId: string; filePath: string }>
}

export interface DataFileOpenerTarget {
  getLocale(): Locale
  getSql(): string
  setSql(sql: string): void
  setWorkspace(workspaceId: string | null): void
  loadFiles(workspaceId: string | null): Promise<void>
  setActiveFile(file: DataFile | null): void
  setBanner(banner: DataFileBanner | null): void
  notice(message: string): void
  runSql(sql: string, options?: { autoLimit?: boolean }): Promise<void>
  seedColumns?(columns: string[]): void
}

export interface DataFileOpenerOptions {
  extension?: string
  initialWorkspaceId: string | null
  displayName?: string
  branch?: string
  timeoutMs?: number
  fingerprint?: (bytes: Uint8Array) => Promise<FileFingerprint>
}

export interface DataFileOpener {
  start(bytes: Uint8Array): Promise<void>
  reload(bytes: Uint8Array): Promise<void>
  dispose(): void
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, makeMessage: () => string): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(makeMessage())), timeoutMs)
  })
  ;(timer as { unref?: () => void } | undefined)?.unref?.()
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

export function createDataFileOpener(
  host: DataFileOpenerHost,
  target: DataFileOpenerTarget,
  options: DataFileOpenerOptions
): DataFileOpener {
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCATE_TIMEOUT_MS
  const computeFingerprint = options.fingerprint ?? fingerprintOf

  let workspaceId: string | null = options.initialWorkspaceId
  let currentBytes: Uint8Array = new Uint8Array(0)
  let currentPrint: FileFingerprint | null = null
  let activeFile: DataFile | null = null
  let lastGeneratedSql: string | null = null
  let openGen = 0
  let disposed = false

  const isStale = (gen: number): boolean => disposed || gen !== openGen

  const openMatchedFile = async (
    filePath: string,
    gen: number,
    isReload: boolean,
    opts?: { staged?: boolean }
  ): Promise<void> => {
    if (isStale(gen)) return
    const kind = kindOfDataFile(filePath)
    const file: DataFile = { path: filePath, kind, size: currentBytes.length }
    activeFile = file
    target.setWorkspace(workspaceId)
    target.setActiveFile(file)
    target.setBanner(null)

    // Populate the workspace file tree in parallel so the sidebar is ready immediately.
    const filesPromise = target.loadFiles(workspaceId).catch(() => undefined)

    let table: string | undefined
    let tables: string[] | undefined
    if (kind === 'sqlite' || kind === 'duckdb') {
      const inspected = await withTimeout(
        host.inspect({ workspaceId, path: filePath }),
        timeoutMs,
        () => {
          const m = messages(target.getLocale())
          return m.fileTimeoutError(m.fileOpInspect, Math.round(timeoutMs / 1000))
        }
      ).catch(() => null)
      if (isStale(gen)) return
      if (inspected) {
        tables = extractTableNames(kind, inspected)
        if (tables.length > 0) table = tables[0]
        const nameCol = inspected.schema.columns.findIndex((c) => c === 'column_name' || c === 'name')
        if (nameCol >= 0) {
          const cols = inspected.schema.rows
            .map((row) => row[nameCol])
            .filter((v): v is string => typeof v === 'string' && v.trim() !== '')
          if (cols.length > 0) target.seedColumns?.(cols)
        }
      }
    }

    const generated = initialQueryFor(filePath, { table, tables })
    const currentEditorSql = target.getSql().trim()
    const userCustomized = isReload && lastGeneratedSql !== null && currentEditorSql !== '' && currentEditorSql !== lastGeneratedSql.trim()
    const sqlToRun = userCustomized ? target.getSql() : generated
    if (!userCustomized) {
      lastGeneratedSql = generated
      target.setSql(generated)
    }

    const m = messages(target.getLocale())
    target.notice(
      isReload ? m.noticeFileReloaded(filePath) : opts?.staged ? m.noticeFileOpenedStaged : m.noticeFileOpened(filePath)
    )
    await Promise.all([target.runSql(sqlToRun, { autoLimit: true }), filesPromise])
  }

  const handleLocateResult = async (located: LocateOutput, bytes: Uint8Array, gen: number, isReload: boolean): Promise<void> => {
    if (isStale(gen)) return
    if (located.workspaceId) workspaceId = located.workspaceId
    target.setWorkspace(workspaceId)

    if (located.matches.length === 1) {
      await openMatchedFile(located.matches[0], gen, isReload)
      return
    }

    activeFile = null
    target.setActiveFile(null)

    if (located.matches.length > 1) {
      target.setBanner({
        kind: 'conflict',
        matches: located.matches,
        bytes: bytes.length,
        pick: (picked) => void openMatchedFile(picked, gen, false)
      })
      await target.loadFiles(workspaceId).catch(() => undefined)
      return
    }

    if (located.note === 'no-workspace' && (located.choices?.length ?? 0) > 0) {
      target.setBanner({
        kind: 'choose-workspace',
        choices: located.choices ?? [],
        pick: (id) => void locateIn(id, gen)
      })
      await target.loadFiles(null).catch(() => undefined)
      return
    }

    // Not found in any local workspace (e.g. file lives on a remote host or outside registered workspaces):
    // stage the received bytes read-only so the query workbench opens and previews immediately!
    if (host.stageBytes && bytes.length <= MAX_DIRECT_BYTES) {
      try {
        const staged = await host.stageBytes(bytes, options.extension)
        if (isStale(gen)) return
        workspaceId = staged.workspaceId
        await openMatchedFile(staged.filePath, gen, isReload, { staged: true })
        return
      } catch (error) {
        if (isStale(gen)) return
        target.setBanner({
          kind: 'error',
          message: messageOf(error),
          retry: () => void openBytes(bytes, isReload)
        })
        return
      }
    }

    target.setBanner({ kind: 'unlocated', bytes: bytes.length, located })
    if (workspaceId !== null) await target.loadFiles(workspaceId).catch(() => undefined)
  }

  const locateIn = async (id: string, gen: number): Promise<void> => {
    if (isStale(gen) || currentPrint === null) return
    workspaceId = id
    target.setWorkspace(id)
    target.setBanner({ kind: 'searching' })
    let found: LocateOutput
    try {
      found = await withTimeout(
        host.locate({ workspaceId: id, fingerprint: currentPrint, extension: options.extension }),
        timeoutMs,
        () => {
          const m = messages(target.getLocale())
          return m.fileTimeoutError(m.fileOpLocate, Math.round(timeoutMs / 1000))
        }
      )
    } catch (error) {
      if (isStale(gen)) return
      target.setBanner({
        kind: 'error',
        message: messageOf(error),
        retry: () => void locateIn(id, gen)
      })
      return
    }
    await handleLocateResult(found, currentBytes, gen, false)
  }

  const openBytes = async (bytes: Uint8Array, isReload: boolean): Promise<void> => {
    const gen = ++openGen
    currentBytes = bytes

    if (bytes.length > MAX_DIRECT_BYTES) {
      activeFile = null
      target.setActiveFile(null)
      target.setBanner({ kind: 'too-large', bytes: bytes.length })
      // Still load the workspace file tree so the user can click the file in the sidebar and query it in place.
      await target.loadFiles(workspaceId).catch(() => undefined)
      return
    }

    const print = await computeFingerprint(bytes)
    if (isStale(gen)) return
    const sameActive =
      isReload &&
      activeFile !== null &&
      workspaceId !== null &&
      currentPrint !== null &&
      currentPrint.bytes === print.bytes &&
      currentPrint.head === print.head &&
      currentPrint.tail === print.tail
    currentPrint = print

    if (sameActive && activeFile !== null) {
      await openMatchedFile(activeFile.path, gen, true)
      return
    }

    target.setBanner({ kind: 'searching' })
    let located: LocateOutput
    try {
      located = await withTimeout(
        host.locate({
          workspaceId,
          fingerprint: print,
          extension: options.extension,
          ...(options.displayName ? { displayName: options.displayName } : {}),
          ...(options.branch ? { branch: options.branch } : {})
        }),
        timeoutMs,
        () => {
          const m = messages(target.getLocale())
          return m.fileTimeoutError(m.fileOpLocate, Math.round(timeoutMs / 1000))
        }
      )
    } catch (error) {
      if (isStale(gen)) return
      target.setBanner({
        kind: 'error',
        message: messageOf(error),
        retry: () => void openBytes(bytes, isReload)
      })
      return
    }

    await handleLocateResult(located, bytes, gen, isReload)
  }

  return {
    start: (bytes) => openBytes(bytes, false),
    reload: (bytes) => openBytes(bytes, true),
    dispose: () => {
      disposed = true
      openGen++
    }
  }
}
