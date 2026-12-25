// The worker side of the workbench: what the editor asks for, and the states posted back to it.
// The worker's own folder is Orca's, never the workspace's, so every engine session is given its
// folder explicitly.
import { randomBytes } from 'node:crypto'
import { appendFile, mkdir, open, rm, stat, writeFile, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { OrcaWorkerApi, PanelCaller, PanelRequestContext } from 'orca/worker'
import { checkPaths } from './engine/diagnostics'
import { dataFileKind, listDataFiles } from './engine/files'
import { locateFile } from './engine/locate'
import type { RemoteChoices } from './engine/remote/choices'
import { remoteKind } from './engine/remote/files'
import {
  decodeSshWorkspaceId,
  encodeSshWorkspaceId,
  listAllSshSources,
  sshHostIdOf,
  validateSshTarget,
  type CliJsonRunner,
  type SshProfileStore,
  type SshTarget
} from './engine/remote/ssh-discovery'
import { SshEngine, type SshRunner } from './engine/remote/ssh-engine'
import { SqliteEngine } from './engine/sqlite'
import { findDataPaths } from './engine/sql-paths'
import { parseSqliteDirective } from './engine/statements'
import { EngineError, PAGE_BUDGET_BYTES, type ExportFormat, type PageData, type PageQuery, type RunSpec, type SqlEngine } from './engine/types'
import type {
  CancelInput,
  DeleteSshProfileInput,
  DescribeInput,
  DescribeOutput,
  ErrorInfo,
  ExportChunkInput,
  ExportChunkOutput,
  ExportInput,
  ExportPlan,
  FilesInput,
  FilesOutput,
  InspectInput,
  InspectOutput,
  LocateInput,
  LocateOutput,
  PageInput,
  PageOutput,
  ReleaseInput,
  RemoteEngineInput,
  RemoteEngineOutput,
  RunEnd,
  RunInput,
  RunStarted,
  SaveSshProfileInput,
  SetRemoteEngineInput,
  SshProfile,
  SshSourcesOutput,
  StageBytesInput,
  StageBytesOutput,
  SummarizeInput,
  SummarizeOutput
} from './protocol'
import { MAX_AUTO_LIMIT, MAX_PAGE_SIZE, readSettings, timeZoneFor } from './settings'

/** Hard safety cap when autoLimit is disabled and a query has no top-level LIMIT, guarding against OOM. */
export const DEFAULT_SAFETY_LIMIT = 50_000

export interface WorkbenchDeps {
  engine: SqlEngine
  /** Optional startup barrier awaited before the default engine handles its first request. */
  ready?: Promise<void>
  /** Local read-only SQLite engine (defaults to Node built-in `node:sqlite`). */
  sqliteEngine?: SqlEngine
  /** Where a query for a file outside every workspace runs. */
  scratchDir?: string
  newId?: () => string
  /**
   * What names the editor that asked, as the owner of its runs and the target of its posts.
   * Orca gives each open editor tab an `id` of its own; the test kit varies only `contributionId`.
   */
  callerKey?: (caller: PanelCaller) => string
  log?: (message: string) => void
  /**
   * An engine for a workspace whose files are on another machine: given the workspace's host and
   * the folder there, it answers one that runs its queries beside the data. It may read the store
   * first, since a person can give each machine a DuckDB path of its own. Without this, such a
   * workspace is reported as one this worker cannot read.
   */
  remoteEngine?: (hostId: string, folder: string, workspaceId: string) => SqlEngine | Promise<SqlEngine>
  /** Optional custom factory for direct SSH engines (used by tests or custom runners). */
  sshEngine?: (target: SshTarget, hostId: string) => SqlEngine | Promise<SqlEngine>
  /** Optional SSH runner injected into default SshEngine instances. */
  sshRunner?: SshRunner
  /** Persisted custom remote server profiles. */
  sshProfiles?: SshProfileStore
  /** Optional Orca CLI runner for discovering connected Orca remote environments/worktrees. */
  runOrcaCli?: CliJsonRunner
  /** Closes the terminals those remote engines use, when the worker stops. */
  closeRemotes?: () => Promise<void>
  /** Per-machine choices, so each server can have a DuckDB path of its own. */
  remoteChoices?: RemoteChoices
  /** How long an editor tab may go without asking anything before its runs and staged files are freed. */
  ownerIdleMs?: number
}

/** A thrown error whose `code` reaches the panel with it. */
export function refusal(code: 'invalid_params' | 'conflict', message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}

const NOT_YOURS = 'This result belongs to another editor tab.'
const GONE = 'This result is no longer available. Run the query again.'
const RUNNING = 'The query is still running.'
const NO_ROWS = 'The statement ran. It returns no rows.'

/** An answer with no page: every field the editor reads is there, and `unavailable` says why. */
const noPage = (reason: string, page = 1, pageSize = 0): PageOutput => ({
  columns: [],
  types: [],
  rows: [],
  rowCount: 0,
  page,
  pageCount: 1,
  pageSize,
  returned: 0,
  shortened: false,
  unavailable: reason
})

/** How long a workspace id keeps its folder before Orca is asked again. */
const ROOT_TTL_MS = 5_000

/** What `files.saveAs` accepts; a larger export stays where the worker wrote it, with its path shown. */
const MAX_SAVE_AS_BYTES = 16 * 1024 * 1024
/** Hard ceiling on staged read-only bytes per directly-opened data file (matches MAX_DIRECT_BYTES). */
const MAX_STAGE_BYTES = 64 * 1024 * 1024
/** A 64 MiB file in 512 KiB chunks is 128 chunks; allow plenty of headroom without an unbounded count. */
const MAX_STAGE_CHUNKS = 1024
/** Uploads one editor tab may keep open at once; abandoned tokens are dropped beyond this. */
const MAX_STAGE_UPLOADS_PER_OWNER = 4
/** Total staged bytes one editor tab may hold (completed workspaces and in-flight uploads). */
const MAX_STAGED_BYTES_PER_OWNER = 256 * 1024 * 1024
/** Base64 makes a chunk a third larger, so this keeps one answer well inside 1 MiB. */
const EXPORT_CHUNK_BYTES = 512 * 1024
/** An editor that stops asking for this long has likely closed without telling us; free its resources. */
const DEFAULT_OWNER_IDLE_MS = 30 * 60 * 1000

/** Picks a safe data extension from an explicit hint or the leading magic bytes of the opened file. */
function stagedExtensionFor(hint: string | undefined, firstChunk: Buffer): string {
  const cleaned = typeof hint === 'string' ? hint.trim().toLowerCase() : ''
  const dotted = cleaned === '' ? '' : cleaned.startsWith('.') ? cleaned : `.${cleaned}`
  if (/^\.[a-z0-9]{1,12}$/.test(dotted) && dataFileKind(`data${dotted}`) !== null) return dotted
  if (firstChunk.length >= 4 && firstChunk.subarray(0, 4).toString('ascii') === 'PAR1') return '.parquet'
  if (firstChunk.length >= 16 && firstChunk.subarray(0, 16).toString('ascii') === 'SQLite format 3\0') return '.sqlite'
  if (firstChunk.length >= 4 && firstChunk[0] === 0x4f && firstChunk[1] === 0x62 && firstChunk[2] === 0x6a && firstChunk[3] === 0x01) {
    return '.avro'
  }
  if (firstChunk.length >= 12 && firstChunk.subarray(8, 12).toString('ascii') === 'DUCK') return '.duckdb'
  const head = firstChunk.subarray(0, 64).toString('utf8').trimStart()
  if (head.startsWith('{') || head.startsWith('[')) return '.json'
  return '.csv'
}

const EXPORT_MIME: Record<ExportFormat, string> = {
  csv: 'text/csv',
  parquet: 'application/vnd.apache.parquet',
  json: 'application/x-ndjson'
}

/** A readable file name for an export: the run's id, made from the moment it started. */
const epochOf = (runId: string): string => (/^([0-9a-f]{8})/.exec(runId)?.[1] ?? 'result').slice(0, 8)

interface Run {
  id: string
  /** The editor that asked; the target of its posts. */
  owner: string
  client: string
  state: 'running' | 'done' | 'error' | 'cancelled'
  /** True once the engine was handed the query, so a cancel has something to stop. */
  launched: boolean
  /** The engine this run went to: a remote workspace's own engine, or the local one. */
  engine?: SqlEngine
  outcome?: { statements: 'captured' | 'executed' }
  /** False until the editor was told how the run ended; it is told once. */
  notified: boolean
  /** The file the last export of this result wrote, and its format, for reading back in chunks. */
  exportPath?: string
  exportFormat?: ExportFormat
  /** True when that file is on the other machine, so the worker cannot read it back itself. */
  exportRemote?: boolean
}

/** A query ready for the engine, and the folder it will read files from. */
interface Prepared {
  spec: RunSpec
  /** The workspace folder, for hints; null for a file outside every workspace. */
  root: string | null
  /** Set when this query routes to a non-default engine (SSH remote or local SQLite). */
  engineOverride?: SqlEngine
  /** True when the run executes on a remote machine. */
  isRemote?: boolean
}

const isLocalHost = (hostId: string | null): boolean => hostId === null || hostId === 'local'

/** A folder as forward slashes, trimmed of trailing slashes/prefixes, and lowercased for Windows/POSIX matching. */
const normalizePath = (value: string): string =>
  value
    .trim()
    .replace(/^path:/i, '')
    .replace(/^file:\/\/\//i, '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase()

/** True for a workspace whose files are on another machine: Orca reaches it over SSH or a runtime. */
const isRemoteHost = (hostId: string | null): boolean => hostId !== null && /^(ssh|runtime)[:/]/i.test(hostId)

function toErrorInfo(error: unknown, root: string | null): ErrorInfo {
  const message = error instanceof Error ? error.message : String(error)
  if (!(error instanceof EngineError)) return { message, hint: 'Run the query again. If it keeps failing, close and reopen the editor tab.' }
  let hint = error.hint
  if (!hint && root !== null && /No files found that match the pattern/i.test(message)) hint = `Relative paths resolve from the workspace root: ${root}`
  if (!hint && error.code === 'engine-exited') {
    hint = 'It may have run out of memory. Run the query again; if it keeps stopping, select fewer rows or columns, or switch to the DuckDB CLI engine in Settings.'
  }
  return hint ? { message, hint } : { message }
}

/** The editor <-> worker handlers: runs, pages, files, and the run states posted back. */
export class Workbench {
  private engine: SqlEngine
  private readonly ready?: Promise<void>
  private readonly sqliteEngine: SqlEngine
  private readonly scratchDir: string
  private readonly newId: () => string
  private readonly callerKey: (caller: PanelCaller) => string
  private readonly log?: (message: string) => void
  private readonly remoteEngine?: WorkbenchDeps['remoteEngine']
  private readonly sshEngineFactory?: WorkbenchDeps['sshEngine']
  private readonly sshRunner?: SshRunner
  private readonly sshProfiles?: SshProfileStore
  private readonly runOrcaCli?: CliJsonRunner
  private readonly remoteChoices?: RemoteChoices
  private readonly closeRemotes?: () => Promise<void>
  /** The engine serving each remote workspace, kept so its terminal or SSH config outlives a page or a run. */
  private readonly remotes = new Map<string, SqlEngine>()
  private orca: OrcaWorkerApi | null = null
  private readonly runs = new Map<string, Run>()
  /** The run each editor asked for last; an older one still preparing is dropped. */
  private readonly latest = new Map<string, string>()
  private readonly roots = new Map<string, { root: string; at: number }>()
  /** Idle timers per editor tab; a tab that stops asking is cleaned up after `ownerIdleMs`. */
  private readonly ownerTimers = new Map<string, NodeJS.Timeout>()
  private readonly ownerIdleMs: number
  /** Private read-only staged workspaces created for directly-opened files outside local workspaces. */
  private readonly staged = new Map<string, { owner: string; dir: string; fileName: string; bytes: number }>()
  private readonly stagingUploads = new Map<string, { owner: string; dir: string; fileName: string; fullPath: string; bytes: number; nextChunk: number }>()

  constructor(deps: WorkbenchDeps) {
    this.engine = deps.engine
    this.ready = deps.ready
    this.sqliteEngine = deps.sqliteEngine ?? new SqliteEngine()
    this.scratchDir = deps.scratchDir ?? path.join(tmpdir(), 'data-workbench')
    this.newId = deps.newId ?? (() => randomBytes(8).toString('hex'))
    this.callerKey = deps.callerKey ?? ((caller) => caller.id)
    this.log = deps.log
    this.remoteEngine = deps.remoteEngine
    this.sshEngineFactory = deps.sshEngine
    this.sshRunner = deps.sshRunner
    this.sshProfiles = deps.sshProfiles
    this.runOrcaCli = deps.runOrcaCli
    this.remoteChoices = deps.remoteChoices
    this.closeRemotes = deps.closeRemotes
    this.ownerIdleMs = deps.ownerIdleMs ?? DEFAULT_OWNER_IDLE_MS
  }

  register(orca: OrcaWorkerApi): void {
    this.orca = orca
    orca.panels.handle('workbench.files', (input: FilesInput, ctx) => this.files(input, ctx))
    orca.panels.handle('workbench.run', (input: RunInput, ctx) => this.start(input, ctx))
    orca.panels.handle('workbench.cancel', (input: CancelInput, ctx) => this.cancel(input, ctx))
    orca.panels.handle('workbench.page', (input: PageInput, ctx) => this.page(input, ctx))
    orca.panels.handle('workbench.release', (input: ReleaseInput, ctx) => this.release(input, ctx))
    orca.panels.handle('workbench.describe', (input: DescribeInput, ctx) => this.describe(input, ctx))
    orca.panels.handle('workbench.summarize', (input: SummarizeInput, ctx) => this.summarize(input, ctx))
    orca.panels.handle('workbench.inspect', (input: InspectInput, ctx) => this.inspect(input, ctx))
    orca.panels.handle('workbench.export', (input: ExportInput, ctx) => this.exportRun(input, ctx))
    orca.panels.handle('workbench.exportChunk', (input: ExportChunkInput, ctx) => this.exportChunk(input, ctx))
    orca.panels.handle('workbench.locate', (input: LocateInput) => this.locate(input))
    orca.panels.handle('workbench.stageBytes', (input: StageBytesInput, ctx) => this.stageBytes(input, ctx))
    orca.panels.handle('workbench.remoteEngine', (input: RemoteEngineInput) => this.remoteEngineState(input))
    orca.panels.handle('workbench.setRemoteEngine', (input: SetRemoteEngineInput) => this.setRemoteEngine(input))
    orca.panels.handle('workbench.sshSources', () => this.sshSources())
    orca.panels.handle('workbench.saveSshProfile', (input: SaveSshProfileInput) => this.saveSshProfile(input))
    orca.panels.handle('workbench.deleteSshProfile', (input: DeleteSshProfileInput) => this.deleteSshProfile(input))
    orca.panels.handle('workbench.close', (_input, ctx) => this.closeOwner(this.callerKey(ctx.panel)))
  }

  /** Swaps in the engine the settings chose; results from the old one go with it. */
  async useEngine(next: SqlEngine): Promise<void> {
    if (next === this.engine) return
    const previous = this.engine
    this.engine = next
    await previous.dispose().catch(() => undefined)
  }

  /** The editor closed: stop its query, drop its results, free its engine process. */
  async closed(owner: string): Promise<void> {
    const timer = this.ownerTimers.get(owner)
    if (timer) {
      clearTimeout(timer)
      this.ownerTimers.delete(owner)
    }
    this.latest.delete(owner)
    for (const [id, run] of this.runs) if (run.owner === owner) this.runs.delete(id)
    await this.engine.close(owner)
    await this.sqliteEngine.close(owner).catch(() => undefined)
    // A remote workspace's terminal or SSH session is the editor's, so it goes with the editor.
    for (const engine of this.remotes.values()) await engine.close(owner).catch(() => undefined)
    // Remove staged temporary files after engines have released their file handles.
    await this.cleanupStagedForOwner(owner)
  }

  /** An explicit close request from the editor frame; answers after cleanup starts. */
  private async closeOwner(owner: string): Promise<{ ok: true }> {
    void this.closed(owner)
    return { ok: true }
  }

  /** The worker is stopping: every engine process goes with it, and every terminal it opened. */
  async dispose(): Promise<void> {
    this.runs.clear()
    for (const timer of this.ownerTimers.values()) clearTimeout(timer)
    this.ownerTimers.clear()
    for (const engine of this.remotes.values()) await engine.dispose().catch(() => undefined)
    this.remotes.clear()
    await this.sqliteEngine.dispose().catch(() => undefined)
    await this.engine.dispose()
    await this.closeRemotes?.().catch(() => undefined)
    await this.cleanupAllStaged()
  }

  private async cleanupStagedForOwner(owner: string, keepWorkspaceId?: string): Promise<void> {
    const dirsToRemove: string[] = []
    for (const [id, entry] of this.staged) {
      if (entry.owner === owner && id !== keepWorkspaceId) {
        this.staged.delete(id)
        dirsToRemove.push(entry.dir)
      }
    }
    for (const [key, upload] of this.stagingUploads) {
      if (upload.owner === owner) {
        this.stagingUploads.delete(key)
        dirsToRemove.push(upload.dir)
      }
    }
    await Promise.all(dirsToRemove.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)))
  }

  private async cleanupAllStaged(): Promise<void> {
    const dirsToRemove = [...[...this.staged.values()].map((e) => e.dir), ...[...this.stagingUploads.values()].map((e) => e.dir)]
    this.staged.clear()
    this.stagingUploads.clear()
    await Promise.all(dirsToRemove.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)))
  }

  /**
   * Notes that an editor tab is still in use. Orca's request signal aborts on a request timeout
   * as well as on a panel close, so it cannot be used to decide the editor is gone: a slow run
   * must survive its start request timing out. A tab that stops asking for `ownerIdleMs` is
   * freed instead, and the frame can also send `workbench.close` on unload.
   */
  private touchOwner(owner: string): void {
    const existing = this.ownerTimers.get(owner)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      this.ownerTimers.delete(owner)
      void this.closed(owner)
    }, this.ownerIdleMs)
    timer.unref?.()
    this.ownerTimers.set(owner, timer)
  }

  /** The folder of a workspace Orca lists, or a direct SSH target, or why it cannot be used from here. */
  private async place(workspaceId: string): Promise<{
    root: string | null
    note?: FilesOutput['note']
    remote?: { hostId: string; folder: string; sshTarget?: SshTarget }
  }> {
    const sshTarget = decodeSshWorkspaceId(workspaceId)
    if (sshTarget !== null) {
      const problem = validateSshTarget(sshTarget)
      if (problem !== null) throw refusal('invalid_params', problem)
      return {
        root: sshTarget.path,
        remote: { hostId: sshHostIdOf(sshTarget), folder: sshTarget.path, sshTarget }
      }
    }
    const staged = this.staged.get(workspaceId)
    if (staged !== undefined) return { root: staged.dir }
    const cached = this.roots.get(workspaceId)
    if (cached && Date.now() - cached.at < ROOT_TTL_MS) return { root: cached.root }
    const { workspaces } = await this.orca!.host.call('workspace.list', {})
    const workspace = workspaces.find((row) => row.id === workspaceId)
    if (!workspace) {
      // The frame and the list name the same folder by different ids or slash/drive casing; match
      // normalized paths cleanly so Windows drive case (`C:\` vs `c:/`) or prefixes still resolve.
      const wanted = normalizePath(workspaceId)
      const matching = workspaces.filter((row) => {
        const candidate = normalizePath(row.path)
        if (!candidate) return false
        return wanted === candidate || wanted.endsWith(`/${candidate}`) || wanted.endsWith(`::${candidate}`) || wanted.endsWith(candidate)
      })
      // Two machines can hold the same folder path; guessing between them is worse than saying so.
      const byPath = matching.find((row) => isLocalHost(row.hostId)) ?? (matching.length === 1 ? matching[0] : undefined)
      if (byPath !== undefined) return this.placed(workspaceId, byPath)
      if (this.orca!.host.has('project.list')) {
        const listed = await this.orca!.host.call('project.list', {}).catch(() => null)
        const proj = listed?.projects.find((row) => isLocalHost(row.hostId) && (row.id === workspaceId || normalizePath(row.path) === wanted))
        if (proj) return this.placed(workspaceId, { path: proj.path, hostId: proj.hostId })
      }
      this.log?.(`no workspace ${workspaceId}; Orca lists ${workspaces.map((row) => `${row.id} → ${row.path}`).join(' | ')}`)
      return { root: null, note: 'unknown-workspace' }
    }
    return this.placed(workspaceId, workspace)
  }

  /** What a listed workspace can be used for from here. A workspace on another machine has its
   *  own folder *there*: the path Orca records is the one that machine uses. */
  private placed(
    workspaceId: string,
    workspace: { path: string; hostId: string | null }
  ): { root: string | null; note?: FilesOutput['note']; remote?: { hostId: string; folder: string; sshTarget?: SshTarget } } {
    if (isRemoteHost(workspace.hostId)) return { root: workspace.path, remote: { hostId: workspace.hostId ?? '', folder: workspace.path } }
    this.roots.set(workspaceId, { root: workspace.path, at: Date.now() })
    return { root: workspace.path }
  }

  /** All local workspaces (and local project folders) Orca knows about, deduplicated by path. */
  private async allLocalWorkspaces(): Promise<{ id: string; name: string; path: string; branch: string | null }[]> {
    const { workspaces } = await this.orca!.host.call('workspace.list', {})
    const out: { id: string; name: string; path: string; branch: string | null }[] = []
    const seen = new Set<string>()
    for (const row of workspaces) {
      if (!isLocalHost(row.hostId)) continue
      const norm = normalizePath(row.path)
      if (!norm || seen.has(norm)) continue
      seen.add(norm)
      out.push({ id: row.id, name: row.name, path: row.path, branch: row.branch ?? null })
    }
    if (this.orca!.host.has('project.list')) {
      const listed = await this.orca!.host.call('project.list', {}).catch(() => null)
      for (const proj of listed?.projects ?? []) {
        if (!isLocalHost(proj.hostId)) continue
        const norm = normalizePath(proj.path)
        if (!norm || seen.has(norm)) continue
        seen.add(norm)
        out.push({ id: proj.path, name: proj.name, path: proj.path, branch: null })
      }
    }
    return out
  }

  /** The local workspaces Orca lists, for a frame that could not name one. */
  private async localChoices(): Promise<{ id: string; name: string; path: string }[]> {
    return (await this.allLocalWorkspaces()).slice(0, 12).map(({ id, name, path: folder }) => ({ id, name, path: folder }))
  }

  /** The workspace on another machine, and the engine that reads it there. */
  private async remotePlace(
    workspaceId: string,
    place: { remote?: { hostId: string; folder: string; sshTarget?: SshTarget } }
  ): Promise<{ engine: SqlEngine; folder: string }> {
    const remote = place.remote
    if (remote === undefined) throw new Error('no remote place')
    const held = this.remotes.get(workspaceId)
    if (held !== undefined) return { engine: held, folder: remote.folder }
    if (remote.sshTarget !== undefined) {
      let engine: SqlEngine
      if (this.sshEngineFactory !== undefined) {
        engine = await this.sshEngineFactory(remote.sshTarget, remote.hostId)
      } else {
        const own = this.remoteChoices === undefined ? null : await this.remoteChoices.engineFor(remote.hostId)
        const settings = readSettings(await this.orca!.settings.get().catch(() => ({})))
        const resolved = own ?? remote.sshTarget.engine ?? settings.remoteCliPath.trim()
        engine = new SshEngine({ target: remote.sshTarget, engine: resolved, runner: this.sshRunner, log: this.log })
      }
      this.remotes.set(workspaceId, engine)
      this.log?.(`direct SSH engine for ${remote.hostId} at ${remote.folder}`)
      return { engine, folder: remote.folder }
    }
    if (this.remoteEngine === undefined) {
      throw new EngineError('engine', 'This is a remote workspace: the query engine reads files on this computer only.', 'Update Data Workbench to a version that can run queries on the machine the workspace is on.')
    }
    const engine = await this.remoteEngine(remote.hostId, remote.folder, workspaceId)
    this.remotes.set(workspaceId, engine)
    this.log?.(`remote engine for ${workspaceId} at ${remote.folder} (${remote.hostId})`)
    return { engine, folder: remote.folder }
  }

  private async files(input: FilesInput, ctx: PanelRequestContext): Promise<FilesOutput> {
    this.touchOwner(this.callerKey(ctx.panel))
    const nothing = { files: [], truncated: false, scanned: { dirs: 0, files: 0 } }
    if (!input || typeof input.workspaceId !== 'string') {
      // An editor frame is given no workspace of its own; the person picks one from what Orca lists.
      const choices = await this.localChoices().catch(() => [])
      return choices.length > 0 ? { root: null, ...nothing, note: 'no-workspace', choices } : { root: null, ...nothing, note: 'no-workspace' }
    }
    const place = await this.place(input.workspaceId)
    if (place.root === null) return { root: null, ...nothing, note: place.note }
    if (place.remote !== undefined) {
      // The files are on that machine, so that machine lists them; this one cannot walk them.
      if (place.remote.sshTarget === undefined && this.remoteEngine === undefined) return { root: place.root, ...nothing, note: 'remote-workspace' }
      const { engine, folder } = await this.remotePlace(input.workspaceId, place)
      const lister = engine as SqlEngine & { list?(owner: string, cwd: string): Promise<{ files: { path: string; size: number }[]; truncated: boolean }> }
      if (lister.list === undefined) return { root: folder, ...nothing, note: 'remote-workspace' }
      const listed = await lister.list(this.callerKey(ctx.panel), folder)
      const files = listed.files.flatMap((file) => {
        const kind = remoteKind(file.path)
        return kind === null ? [] : [{ path: file.path, kind, size: file.size }]
      })
      return { root: folder, files, truncated: listed.truncated, scanned: { dirs: 0, files: listed.files.length } }
    }
    const listing = await listDataFiles(place.root)
    if (this.ready) await this.ready
    this.engine
      .warm(place.root)
      .catch((error) => this.log?.(`could not start an engine for ${place.root}: ${error instanceof Error ? error.message : String(error)}`))
    return {
      root: place.root,
      files: listing.files,
      truncated: listing.truncated,
      scanned: listing.scanned,
      ...(listing.error ? { note: listing.error } : {})
    }
  }

  /** Reads the settings and the workspace folder, and names a missing file before DuckDB does. */
  private async prepare(
    owner: string,
    runId: string,
    workspaceId: string | null,
    sql: string,
    autoLimit: boolean | undefined,
    limitOverride: number | undefined,
    offsetOverride: number | undefined
  ): Promise<Prepared> {
    if (this.ready) await this.ready
    const settings = readSettings(await this.orca!.settings.get())
    let cwd = this.scratchDir
    let root: string | null = null
    let engineOverride: SqlEngine | undefined
    let isRemote = false
    const isSqlite = parseSqliteDirective(sql) !== null
    this.log?.(`run in workspace ${JSON.stringify(workspaceId)}`)
    if (typeof workspaceId === 'string') {
      const place = await this.place(workspaceId)
      if (place.root === null) {
        throw new EngineError('engine', 'Orca no longer lists this workspace. Reopen the file and run the query again.')
      }
      root = place.root
      cwd = root
      if (place.remote !== undefined) {
        // The files are on the other machine: the engine there runs the query, beside them.
        const remote = await this.remotePlace(workspaceId, place)
        engineOverride = remote.engine
        isRemote = true
      } else if (isSqlite) {
        engineOverride = this.sqliteEngine
      } else {
        const problem = await checkPaths(root, sql)
        if (problem) throw new EngineError('sql', problem.message, problem.hint)
      }
    } else if (isSqlite) {
      engineOverride = this.sqliteEngine
    }
    const requestedLimit =
      typeof limitOverride === 'number' && Number.isInteger(limitOverride) && limitOverride >= 1
        ? Math.min(limitOverride, MAX_AUTO_LIMIT)
        : settings.defaultLimit
    const requestedOffset =
      typeof offsetOverride === 'number' && Number.isInteger(offsetOverride) && offsetOverride > 0 ? offsetOverride : undefined
    const effectiveAutoLimit = settings.autoLimit && autoLimit !== false ? requestedLimit : null
    // When autoLimit is disabled, still protect against unbounded OOM scans with a hard safety cap.
    const safetyLimit = effectiveAutoLimit === null ? Math.max(settings.defaultLimit, DEFAULT_SAFETY_LIMIT) : null
    return {
      spec: {
        owner,
        runId,
        sql,
        cwd,
        autoLimit: effectiveAutoLimit,
        ...(safetyLimit !== null ? { safetyLimit } : {}),
        ...(requestedOffset !== undefined ? { offset: requestedOffset } : {}),
        timeZone: timeZoneFor(settings.utc),
        dateTimeFormat: settings.dateTimeFormat
      },
      root,
      engineOverride,
      isRemote
    }
  }
  private async start(input: RunInput, ctx: PanelRequestContext): Promise<RunStarted> {
    const owner = this.callerKey(ctx.panel)
    this.touchOwner(owner)
    if (!input || typeof input.sql !== 'string') throw refusal('invalid_params', 'workbench.run needs the SQL text to run.')
    const run: Run = { id: this.newId(), owner, client: typeof input.client === 'string' ? input.client : '', state: 'running', launched: false, notified: false }
    this.runs.set(run.id, run)
    this.latest.set(owner, run.id)
    const started = Date.now()
    try {
      // Answered once the engine has the query, so the editor's runId always names a started run.
      const { spec, root, engineOverride, isRemote } = await this.prepare(
        owner,
        run.id,
        input.workspaceId ?? null,
        input.sql,
        input.autoLimit,
        input.limit,
        input.offset
      )
      run.engine = engineOverride ?? this.engine
      run.exportRemote = isRemote === true
      if (this.latest.get(owner) !== run.id) {
        this.end(run, { state: 'cancelled' })
        return { runId: run.id }
      }
      // One query at a time per editor: the one still running makes way for this one.
      for (const other of this.runs.values()) if (other.owner === owner && other !== run && other.state === 'running') await this.halt(other)
      if (run.state === 'running') void this.launch(run, spec, root, started)
    } catch (error) {
      this.fail(run, error, null, started)
    }
    return { runId: run.id }
  }

  /** The engine a run went to: its own, for a remote workspace, or the one every local run uses. */
  private engineOf(run: Run): SqlEngine {
    return run.engine ?? this.engine
  }

  private async launch(run: Run, spec: RunSpec, root: string | null, started: number): Promise<void> {
    run.launched = true
    const engine = this.engineOf(run)
    try {
      const outcome = await engine.run(spec)
      // Cancelled while it was finishing: nobody is waiting for this result.
      if (run.state === 'cancelled') {
        await engine.release(run.owner, run.id).catch(() => undefined)
        return
      }
      run.outcome = { statements: outcome.statements }
      run.state = 'done'
      this.end(run, {
        state: 'done',
        rowCount: outcome.rowCount,
        columnCount: outcome.columnCount,
        elapsedMs: outcome.elapsedMs,
        truncated: outcome.truncated,
        ...(outcome.appliedLimit !== undefined ? { appliedLimit: outcome.appliedLimit } : {}),
        ...(outcome.appliedOffset !== undefined ? { appliedOffset: outcome.appliedOffset } : {}),
        ...(outcome.limitKind !== undefined ? { limitKind: outcome.limitKind } : {}),
        engine: engine.name
      })
      // An editor shows one result: the one this replaced is let go.
      for (const [id, other] of this.runs) {
        if (other === run || other.owner !== run.owner || other.state === 'running') continue
        this.runs.delete(id)
        await this.engineOf(other).release(run.owner, id).catch(() => undefined)
      }
    } catch (error) {
      this.fail(run, error, root, started)
    }
  }

  /** Tells the editor, once, how its run ended. */
  private end(run: Run, state: RunEnd): void {
    run.state = state.state
    if (run.notified) return
    run.notified = true
    this.orca?.panels.post('workbench.runState', { runId: run.id, client: run.client, ...state }, { panel: run.owner })
  }

  private fail(run: Run, error: unknown, root: string | null, started: number): void {
    if (run.state === 'cancelled' || (error instanceof EngineError && error.code === 'cancelled')) {
      this.end(run, { state: 'cancelled' })
      return
    }
    this.end(run, { state: 'error', error: toErrorInfo(error, root), elapsedMs: Date.now() - started })
  }

  /** Stops a running query and tells its editor. One still being prepared is only marked: the
   *  engine never sees it. */
  private async halt(run: Run): Promise<void> {
    this.end(run, { state: 'cancelled' })
    if (!run.launched) return
    await this.engineOf(run).cancel(run.owner, run.id).catch((error) => this.log?.(`could not stop a query: ${error instanceof Error ? error.message : String(error)}`))
  }

  private async cancel(input: CancelInput, ctx: PanelRequestContext): Promise<{ cancelled: boolean }> {
    this.touchOwner(this.callerKey(ctx.panel))
    const run = this.runs.get(input?.runId)
    if (!run || run.owner !== this.callerKey(ctx.panel) || run.state !== 'running') return { cancelled: false }
    await this.halt(run)
    return { cancelled: true }
  }

  private async page(input: PageInput, ctx: PanelRequestContext): Promise<PageOutput> {
    const owner = this.callerKey(ctx.panel)
    this.touchOwner(owner)
    const run = this.runs.get(input?.runId)
    if (run && run.owner !== owner) return noPage(NOT_YOURS)
    if (!run) return noPage(GONE)
    if (run.state === 'running') return noPage(RUNNING)
    if (run.state === 'cancelled') return noPage('The query was cancelled. Run it again.')
    if (run.state === 'error') return noPage('The query failed. Fix it and run it again.')
    if (run.outcome?.statements !== 'captured') return noPage(NO_ROWS)
    const { page, pageSize } = input
    if (!Number.isInteger(page) || page < 1 || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
      throw refusal('invalid_params', 'Pages start at 1. Rows per page can be 1 to 5000.')
    }
    const { dateTimeFormat } = readSettings(await this.orca!.settings.get())
    const query: PageQuery = {
      owner,
      runId: run.id,
      offset: Number.isInteger(input.offset) && input.offset! >= 0 ? input.offset! : (page - 1) * pageSize,
      limit: pageSize,
      budgetBytes: PAGE_BUDGET_BYTES,
      dateTimeFormat,
      sort: input.sort,
      search: input.search,
      ...(input.filters !== undefined ? { filters: input.filters } : {})
    }
    let data: PageData
    try {
      data = await this.engineOf(run).page(query)
    } catch (error) {
      // The engine process that held the result is gone: the result is too.
      if (error instanceof EngineError && (error.code === 'unknown-run' || error.code === 'engine-exited')) {
        this.runs.delete(run.id)
        return noPage(GONE)
      }
      throw error
    }
    return {
      columns: data.columns,
      types: data.types,
      rows: data.rows,
      rowCount: data.rowCount,
      page,
      pageCount: Math.max(1, Math.ceil(data.rowCount / pageSize)),
      pageSize,
      returned: data.returned,
      shortened: data.shortened
    }
  }

  private async release(input: ReleaseInput, ctx: PanelRequestContext): Promise<{ ok: true }> {
    this.touchOwner(this.callerKey(ctx.panel))
    const run = this.runs.get(input?.runId)
    if (run && run.owner === this.callerKey(ctx.panel)) {
      this.runs.delete(run.id)
      await this.engineOf(run).release(run.owner, run.id)
    }
    return { ok: true }
  }

  /** The columns of a finished result, for its schema view. */
  private async describe(input: DescribeInput, ctx: PanelRequestContext): Promise<DescribeOutput> {
    const owner = this.callerKey(ctx.panel)
    this.touchOwner(owner)
    const run = this.runs.get(input?.runId)
    if (run && run.owner !== owner) return { columns: [], unavailable: 'This result belongs to another editor tab.' }
    if (!run) return { columns: [], unavailable: 'This result is no longer available. Run the query again.' }
    if (run.state === 'running') return { columns: [], unavailable: 'The query is still running.' }
    if (run.outcome?.statements !== 'captured') return { columns: [], unavailable: 'This statement returns no rows, so it has no columns.' }
    try {
      return { columns: await this.engineOf(run).describe(owner, run.id) }
    } catch (error) {
      if (error instanceof EngineError && (error.code === 'unknown-run' || error.code === 'engine-exited')) {
        this.runs.delete(run.id)
        return { columns: [], unavailable: 'This result is no longer available. Run the query again.' }
      }
      throw error
    }
  }

  /** Basic per-column statistics (`SUMMARIZE`) for a finished result. */
  private async summarize(input: SummarizeInput, ctx: PanelRequestContext): Promise<SummarizeOutput> {
    const empty = { title: 'Summary Statistics', columns: [], rows: [] }
    const owner = this.callerKey(ctx.panel)
    this.touchOwner(owner)
    const run = this.runs.get(input?.runId)
    if (run && run.owner !== owner) return { table: empty, unavailable: 'This result belongs to another editor tab.' }
    if (!run) return { table: empty, unavailable: 'This result is no longer available. Run the query again.' }
    if (run.state === 'running') return { table: empty, unavailable: 'The query is still running.' }
    if (run.outcome?.statements !== 'captured') return { table: empty, unavailable: 'This statement returns no rows, so it has no statistics.' }
    const engine = this.engineOf(run)
    if (!engine.summarize) return { table: empty, unavailable: 'The current engine does not support summary statistics yet.' }
    try {
      return { table: await engine.summarize(owner, run.id) }
    } catch (error) {
      if (error instanceof EngineError && (error.code === 'unknown-run' || error.code === 'engine-exited')) {
        this.runs.delete(run.id)
        return { table: empty, unavailable: 'This result is no longer available. Run the query again.' }
      }
      return { table: empty, unavailable: error instanceof Error ? error.message : String(error) }
    }
  }

  /** The workspace file a bytes document came from: same size, same ends. */
  private async locate(input: LocateInput): Promise<LocateOutput> {
    const nothing = { root: null, matches: [], truncated: false }
    const print = input?.fingerprint
    if (!print || !Number.isInteger(print.bytes) || print.bytes < 0 || typeof print.head !== 'string' || typeof print.tail !== 'string') {
      throw refusal('invalid_params', 'workbench.locate needs the file size and the hashes of its ends.')
    }
    const prints = [print]
    const alt = input.alternateFingerprint
    if (
      alt &&
      Number.isInteger(alt.bytes) &&
      alt.bytes >= 0 &&
      typeof alt.head === 'string' &&
      typeof alt.tail === 'string' &&
      (alt.bytes !== print.bytes || alt.head !== print.head || alt.tail !== print.tail)
    ) {
      prints.push(alt)
    }

    const findInRoot = async (root: string): Promise<{ matches: string[]; truncated: boolean }> => {
      let truncated = false
      for (const candidate of prints) {
        const found = await locateFile(root, candidate, input.extension).catch(() => null)
        if (found) {
          truncated = truncated || found.truncated
          if (found.matches.length > 0) return found
        }
      }
      return { matches: [], truncated }
    }

    const searchAllLocal = async (excludeRoot?: string): Promise<{
      unique?: LocateOutput
      offered: { id: string; name: string; path: string }[]
    }> => {
      const choices = await this.allLocalWorkspaces().catch(() => [])
      const candidates = excludeRoot ? choices.filter((c) => normalizePath(c.path) !== normalizePath(excludeRoot)) : choices
      const scanned = await Promise.all(
        candidates.map(async (choice) => {
          const found = await findInRoot(choice.path)
          return found.matches.length > 0 ? { choice, matches: found.matches, truncated: found.truncated } : null
        })
      )
      const hits = scanned.filter((h): h is NonNullable<typeof h> => h !== null)
      if (hits.length === 1) {
        this.roots.set(hits[0].choice.id, { root: hits[0].choice.path, at: Date.now() })
        return {
          unique: {
            root: hits[0].choice.path,
            workspaceId: hits[0].choice.id,
            matches: hits[0].matches,
            truncated: hits[0].truncated
          },
          offered: []
        }
      }
      if (hits.length > 1) {
        // Disambiguate identical files across git worktrees using the focused workspace context when available.
        let hintName = input.displayName?.trim() || ''
        let hintBranch = input.branch?.trim() || ''
        if (!hintName && !hintBranch && this.orca!.host.has('workspace.readContext')) {
          const ctx = await this.orca!.host.call('workspace.readContext', undefined).catch(() => null)
          hintName = ctx?.displayName?.trim() || ''
          hintBranch = ctx?.branch?.trim() || ''
        }
        const matchedByCtx =
          hintName || hintBranch
            ? hits.filter((h) => {
                const nameMatches =
                  hintName !== '' &&
                  (h.choice.name === hintName || path.basename(h.choice.path) === hintName || h.choice.name.includes(hintName))
                const branchMatches = hintBranch !== '' && h.choice.branch === hintBranch
                return hintName && hintBranch ? nameMatches && branchMatches : nameMatches || branchMatches
              })
            : []
        if (matchedByCtx.length === 1) {
          this.roots.set(matchedByCtx[0].choice.id, { root: matchedByCtx[0].choice.path, at: Date.now() })
          return {
            unique: {
              root: matchedByCtx[0].choice.path,
              workspaceId: matchedByCtx[0].choice.id,
              matches: matchedByCtx[0].matches,
              truncated: matchedByCtx[0].truncated
            },
            offered: []
          }
        }
        // Only offer workspaces that actually contained the file (never unrelated workspaces).
        return {
          offered: hits.map((h) => ({ id: h.choice.id, name: h.choice.name, path: h.choice.path }))
        }
      }
      if (hits.length === 0 && typeof input.sql === 'string' && input.sql.trim() !== '') {
        const relPaths = findDataPaths(input.sql).paths.filter(
          (p) => !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(p) && !path.isAbsolute(p) && !path.win32.isAbsolute(p) && !/[*?[]/.test(p)
        )
        if (relPaths.length > 0) {
          const bySqlPath = (
            await Promise.all(
              choices.map(async (choice) => {
                const checks = await Promise.all(
                  relPaths.slice(0, 8).map((rel) => stat(path.resolve(choice.path, rel)).then(() => true, () => false))
                )
                return checks.every(Boolean) ? choice : null
              })
            )
          ).filter((c): c is NonNullable<typeof c> => c !== null)
          if (bySqlPath.length === 1) {
            this.roots.set(bySqlPath[0].id, { root: bySqlPath[0].path, at: Date.now() })
            return {
              unique: {
                root: bySqlPath[0].path,
                workspaceId: bySqlPath[0].id,
                matches: [],
                truncated: false
              },
              offered: []
            }
          }
        }
      }
      // Every local workspace was already searched and none matched: do not prompt the user to pick
      // one of those non-matching workspaces so the opener can stage the file bytes directly.
      return { offered: [] }
    }

    if (!input || typeof input.workspaceId !== 'string') {
      const searched = await searchAllLocal()
      if (searched.unique) return searched.unique
      return searched.offered.length > 0 ? { ...nothing, note: 'no-workspace', choices: searched.offered } : { ...nothing, note: 'no-workspace' }
    }
    const place = await this.place(input.workspaceId)
    if (place.root === null) {
      const searched = await searchAllLocal()
      if (searched.unique) return searched.unique
      return searched.offered.length > 0 ? { ...nothing, note: 'no-workspace', choices: searched.offered } : { ...nothing, note: place.note }
    }
    // Finding a file by its bytes means walking the folder, which a remote workspace's folder
    // cannot be walked from here; still check local workspaces in case a local file was opened
    // while an SSH workspace was focused.
    if (place.remote !== undefined) {
      const searched = await searchAllLocal()
      if (searched.unique) return searched.unique
      return { ...nothing, note: 'remote-workspace' }
    }
    const found = await findInRoot(place.root)
    if (found.matches.length > 0) return { root: place.root, matches: found.matches, truncated: found.truncated }
    // Focused workspace did not contain this file (e.g. demo/query.duck.sql opened while focused on
    // another repo): check the other local workspaces before reporting no matches.
    const fallback = await searchAllLocal(place.root)
    if (fallback.unique) return fallback.unique
    return { root: place.root, matches: found.matches, truncated: found.truncated }
  }

  /**
   * Stages directly-opened read-only file bytes in a private per-tab scratch directory so a file
   * located outside local workspaces (or on a remote server, <= 64 MiB) still opens and queries
   * immediately without asking the user to pick a workspace.
   */
  private async stageBytes(input: StageBytesInput, ctx: PanelRequestContext): Promise<StageBytesOutput> {
    const owner = this.callerKey(ctx.panel)
    this.touchOwner(owner)
    const safeToken = typeof input?.token === 'string' ? input.token.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) : ''
    if (safeToken === '') throw refusal('invalid_params', 'workbench.stageBytes needs a valid token.')
    if (
      !Number.isInteger(input.chunkIndex) ||
      !Number.isInteger(input.totalChunks) ||
      input.totalChunks < 1 ||
      input.totalChunks > MAX_STAGE_CHUNKS ||
      input.chunkIndex < 0 ||
      input.chunkIndex >= input.totalChunks ||
      typeof input.base64 !== 'string'
    ) {
      throw refusal('invalid_params', `Invalid chunk metadata for workbench.stageBytes (1 to ${MAX_STAGE_CHUNKS} chunks).`)
    }
    const chunk = Buffer.from(input.base64, 'base64')
    const safeOwner = owner.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48) || 'tab'
    const uploadKey = `${safeOwner}:${safeToken}`
    const ownerBytes = this.stagedBytesForOwner(owner)
    const uploadCount = [...this.stagingUploads.values()].filter((entry) => entry.owner === owner).length

    let upload = this.stagingUploads.get(uploadKey)
    if (input.chunkIndex === 0) {
      if (upload) {
        this.stagingUploads.delete(uploadKey)
        await rm(upload.dir, { recursive: true, force: true }).catch(() => undefined)
      } else if (uploadCount >= MAX_STAGE_UPLOADS_PER_OWNER) {
        throw refusal('invalid_params', 'Too many unfinished staged uploads for this editor tab; wait for the open one to finish.')
      }
      if (chunk.length > MAX_STAGE_BYTES || ownerBytes + chunk.length > MAX_STAGED_BYTES_PER_OWNER) {
        throw refusal('invalid_params', `Staged files for this editor tab exceed the ${MAX_STAGED_BYTES_PER_OWNER} byte limit.`)
      }
      const ext = stagedExtensionFor(input.extension, chunk)
      const dir = path.join(this.scratchDir, 'staged', safeOwner, safeToken)
      const fileName = `data${ext}`
      const fullPath = path.join(dir, fileName)
      await mkdir(dir, { recursive: true })
      await writeFile(fullPath, chunk)
      upload = { owner, dir, fileName, fullPath, bytes: chunk.length, nextChunk: 1 }
      this.stagingUploads.set(uploadKey, upload)
    } else {
      if (!upload || upload.owner !== owner || upload.nextChunk !== input.chunkIndex) {
        throw refusal('invalid_params', 'Unexpected chunk index for workbench.stageBytes.')
      }
      if (upload.bytes + chunk.length > MAX_STAGE_BYTES || ownerBytes + chunk.length > MAX_STAGED_BYTES_PER_OWNER) {
        this.stagingUploads.delete(uploadKey)
        await rm(upload.dir, { recursive: true, force: true }).catch(() => undefined)
        throw refusal('invalid_params', `Staged files for this editor tab exceed the ${MAX_STAGED_BYTES_PER_OWNER} byte limit.`)
      }
      await appendFile(upload.fullPath, chunk)
      upload.bytes += chunk.length
      upload.nextChunk++
    }

    if (input.chunkIndex < input.totalChunks - 1) {
      return { bytes: upload.bytes, done: false }
    }

    this.stagingUploads.delete(uploadKey)
    const workspaceId = `staged://${safeOwner}/${safeToken}`
    this.staged.set(workspaceId, { owner, dir: upload.dir, fileName: upload.fileName, bytes: upload.bytes })
    // Release any older staged copy for this tab once the new copy is ready.
    await this.cleanupStagedForOwner(owner, workspaceId)
    return { workspaceId, filePath: upload.fileName, bytes: upload.bytes, done: true }
  }

  /** Bytes this editor tab currently holds across its completed staged workspaces and in-flight uploads. */
  private stagedBytesForOwner(owner: string): number {
    let total = 0
    for (const [key, upload] of this.stagingUploads) {
      if (upload.owner === owner) total += upload.bytes
    }
    for (const entry of this.staged.values()) {
      if (entry.owner === owner) total += entry.bytes
    }
    return total
  }

  /** A data file's schema, and a Parquet file's metadata, read where the file is. */
  private async inspect(input: InspectInput, ctx: PanelRequestContext): Promise<InspectOutput> {
    this.touchOwner(this.callerKey(ctx.panel))
    const workspaceId = input?.workspaceId ?? null
    const file = String(input?.path ?? '')
    if (file === '') throw refusal('invalid_params', 'workbench.inspect needs a file path.')
    const empty = { title: '', columns: [], rows: [] }
    if (typeof workspaceId !== 'string') {
      return { path: file, schema: empty, metadata: [], error: { message: 'This file is not in a workspace, so its folder is unknown.', hint: 'Open a .duck.sql query instead.' } }
    }
    if (this.ready) await this.ready
    const place = await this.place(workspaceId)
    if (place.root === null) {
      return { path: file, schema: empty, metadata: [], error: { message: 'Orca no longer lists this workspace.' } }
    }
    try {
      // A remote workspace's file is read by the engine on that machine, which is beside it.
      if (place.remote !== undefined && place.remote.sshTarget === undefined && this.remoteEngine === undefined) {
        return { path: file, schema: empty, metadata: [], error: { message: 'This workspace is on another machine: the query engine reads files on this computer only.' } }
      }
      const engine =
        place.remote !== undefined
          ? (await this.remotePlace(workspaceId, place)).engine
          : /\.(sqlite|sqlite3|db)$/i.test(file)
            ? this.sqliteEngine
            : this.engine
      const { schema, metadata } = await engine.inspect(this.callerKey(ctx.panel), place.root, file)
      return { path: file, schema, metadata }
    } catch (error) {
      return { path: file, schema: empty, metadata: [], error: toErrorInfo(error, place.root) }
    }
  }

  /** Writes a finished result to a file, so the editor can save or copy it. */
  private async exportRun(input: ExportInput, ctx: PanelRequestContext): Promise<ExportPlan> {
    const owner = this.callerKey(ctx.panel)
    this.touchOwner(owner)
    const run = this.runs.get(input?.runId)
    if (!run || run.owner !== owner) throw refusal('invalid_params', 'This result is no longer available. Run the query again.')
    if (run.state !== 'done' || run.outcome?.statements !== 'captured') throw refusal('invalid_params', 'Only a query that returned rows can be exported.')
    const format = input.format
    if (format !== 'csv' && format !== 'parquet' && format !== 'json') throw refusal('invalid_params', 'A result can be exported as csv, parquet or json.')
    const engine = this.engineOf(run)
    const remote = run.exportRemote === true || (run.engine !== undefined && run.engine !== this.engine && run.engine !== this.sqliteEngine)
    const { exportDirectory } = readSettings(await this.orca!.settings.get())
    if (remote) {
      // The result is on the other machine, and this worker cannot write a file there or read one
      // back. The engine there writes the export beside the data, and its path is handed over.
      const folder = exportDirectory.trim() === '' ? '/tmp/data-workbench/exports' : exportDirectory.trim()
      const file = `${folder.replace(/\/$/, '')}/${run.id}.${format}`
      const { bytes } = await engine.exportRun(owner, run.id, { path: file, format })
      run.exportPath = file
      run.exportFormat = format
      run.exportRemote = true
      return {
        path: file,
        bytes,
        tooLarge: false,
        remote: true,
        suggestedName: `result-${epochOf(run.id)}.${format}`,
        mimeType: EXPORT_MIME[format],
        chunkBytes: EXPORT_CHUNK_BYTES
      }
    }
    // An export folder in the settings is where a large export stays; otherwise a folder of our own.
    const folder = exportDirectory.trim() !== '' ? path.resolve(exportDirectory.trim()) : path.join(this.scratchDir, 'exports')
    try {
      await mkdir(folder, { recursive: true })
    } catch (error) {
      throw refusal('invalid_params', `The export folder ${folder} cannot be created: ${error instanceof Error ? error.message : String(error)}`)
    }
    const file = path.join(folder, `${run.id}.${format}`)
    const { bytes } = await engine.exportRun(owner, run.id, { path: file, format })
    run.exportPath = file
    run.exportFormat = format
    run.exportRemote = false
    return {
      path: file,
      bytes,
      tooLarge: bytes > MAX_SAVE_AS_BYTES,
      suggestedName: `result-${epochOf(run.id)}.${format}`,
      mimeType: EXPORT_MIME[format],
      chunkBytes: EXPORT_CHUNK_BYTES
    }
  }

  /** The DuckDB a remote workspace's queries use, and where that choice came from. */
  private async remoteEngineState(input: RemoteEngineInput): Promise<RemoteEngineOutput> {
    const workspaceId = input?.workspaceId ?? null
    if (typeof workspaceId !== 'string') {
      return { engine: '', from: 'found', unavailable: 'This file is not in any workspace.' }
    }
    const place = await this.place(workspaceId)
    if (place.root === null) return { engine: '', from: 'found', unavailable: 'Orca no longer lists this workspace.' }
    const remote = place.remote
    if (remote === undefined) return { engine: '', from: 'found', unavailable: 'This workspace is on this computer and uses the local engine.' }
    const own = this.remoteChoices === undefined ? null : await this.remoteChoices.engineFor(remote.hostId)
    const { remoteCliPath } = readSettings(await this.orca!.settings.get())
    // What the plugin would use: the machine's own choice, then the setting, then looking for it.
    const engine = own ?? remoteCliPath.trim()
    return { hostId: remote.hostId, engine, from: own !== null ? 'machine' : engine === '' ? 'found' : 'setting' }
  }

  /** Gives one machine its own DuckDB path, or forgets it with an empty one. */
  private async setRemoteEngine(input: SetRemoteEngineInput): Promise<RemoteEngineOutput> {
    const workspaceId = input?.workspaceId ?? null
    if (typeof workspaceId !== 'string') throw refusal('invalid_params', 'workbench.setRemoteEngine needs a workspace.')
    if (this.remoteChoices === undefined) throw refusal('invalid_params', 'This build cannot keep a path per machine.')
    const place = await this.place(workspaceId)
    const remote = place.remote
    if (remote === undefined) throw refusal('invalid_params', 'This workspace is on this machine, so it has no remote engine to set.')
    const engine = String(input.engine ?? '')
    if (engine.trim() !== '' && !engine.trim().startsWith('/')) {
      // The path is read by that machine, so it has to be a path there.
      throw refusal('invalid_params', 'Enter an absolute path on that machine, e.g. /usr/local/bin/duckdb; leave empty to auto-detect.')
    }
    await this.remoteChoices.remember(remote.hostId, engine)
    // A machine's engine changes, so the engine built for its workspace is rebuilt on the next run.
    const held = this.remotes.get(workspaceId)
    if (held !== undefined) {
      this.remotes.delete(workspaceId)
      await held.dispose().catch(() => undefined)
    }
    return this.remoteEngineState({ workspaceId })
  }

  /** Lists connected Orca remote environments and saved direct server connection profiles. */
  private async sshSources(): Promise<SshSourcesOutput> {
    const sources = await listAllSshSources({
      profiles: this.sshProfiles,
      runOrcaCli: this.runOrcaCli
    })
    return { sources }
  }

  /** Saves a custom remote server + directory profile and returns its virtual workspace id. */
  private async saveSshProfile(input: SaveSshProfileInput): Promise<{ profile: SshProfile; workspaceId: string }> {
    if (!input || typeof input.host !== 'string' || input.host.trim() === '') {
      throw refusal('invalid_params', 'Enter a server host or IP (e.g. 192.0.2.10).')
    }
    const sshProblem = validateSshTarget(input)
    if (sshProblem !== null) throw refusal('invalid_params', sshProblem)
    if (typeof input.path !== 'string' || input.path.trim() === '') {
      throw refusal('invalid_params', 'Enter a remote directory path (e.g. /data/lake or ~).')
    }
    const profile: SshProfile = this.sshProfiles
      ? await this.sshProfiles.save(input)
      : {
          id: input.id?.trim() || `ssh-${randomBytes(4).toString('hex')}`,
          label: input.label?.trim() || `${input.user?.trim() ? `${input.user.trim()}@` : ''}${input.host.trim()}:${input.path.trim()}`,
          host: input.host.trim(),
          path: input.path.trim(),
          ...(input.user?.trim() ? { user: input.user.trim() } : {}),
          ...(input.port ? { port: input.port } : {}),
          ...(input.engine?.trim() ? { engine: input.engine.trim() } : {}),
          ...(input.transport ? { transport: input.transport } : {}),
          ...(input.environment?.trim() ? { environment: input.environment.trim() } : {}),
          ...(input.identityFile?.trim() ? { identityFile: input.identityFile.trim() } : {})
        }
    return { profile, workspaceId: encodeSshWorkspaceId(profile) }
  }

  private async deleteSshProfile(input: DeleteSshProfileInput): Promise<{ ok: true }> {
    if (!input || typeof input.id !== 'string' || input.id.trim() === '') {
      throw refusal('invalid_params', 'Missing SSH profile id.')
    }
    await this.sshProfiles?.remove(input.id.trim())
    return { ok: true }
  }

  /** One slice of an export, base64 so the frame can hand it straight to the save dialog. */
  private async exportChunk(input: ExportChunkInput, ctx: PanelRequestContext): Promise<ExportChunkOutput> {
    const owner = this.callerKey(ctx.panel)
    this.touchOwner(owner)
    // The chunk reads the file the export wrote, wherever that was: the run remembers it.
    const run = this.runs.get(input?.runId)
    if (!run || run.owner !== owner || run.exportPath === undefined || run.exportFormat !== input.format) {
      throw refusal('invalid_params', 'That export is no longer there. Export the result again.')
    }
    if (run.exportRemote === true) {
      // The file is on the other machine, which this worker cannot open.
      throw refusal('invalid_params', `This result was written on the remote machine to ${run.exportPath}; retrieve it there.`)
    }
    const file = run.exportPath
    const offset = input?.offset
    const length = input?.length
    if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(length) || length < 1 || length > EXPORT_CHUNK_BYTES) {
      throw refusal('invalid_params', `A chunk starts at a byte offset of 0 or more and holds at most ${EXPORT_CHUNK_BYTES} bytes.`)
    }
    let handle: FileHandle
    try {
      handle = await open(file, 'r')
    } catch {
      throw refusal('invalid_params', 'That export is no longer there. Export the result again.')
    }
    try {
      const size = (await handle.stat()).size
      const wanted = Math.min(length, Math.max(0, size - offset))
      const buffer = Buffer.alloc(wanted)
      if (wanted > 0) await handle.read(buffer, 0, wanted, offset)
      return { base64: buffer.toString('base64'), done: offset + wanted >= size }
    } finally {
      await handle.close()
    }
  }
}
