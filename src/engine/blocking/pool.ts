import { spawn, type ChildProcess } from 'node:child_process'
import { LineDecoder, encodeLine } from './line-codec'
import type { ChildAnswer, ChildAsk, ChildOp, ChildRequest, ChildResponse, ErrorKind } from './protocol'
import {
  EngineError,
  type ColumnMeta,
  type EngineErrorCode,
  type ExportTarget,
  type InspectTable,
  type PageData,
  type PageQuery,
  type RunOutcome,
  type RunSpec,
  type SqlEngine
} from '../types'

export interface BlockingEngineOptions {
  /** The bundled child entry, e.g. `vendor/duckdb-child.cjs`. */
  childPath: string
  /** The Node executable; defaults to the one running the worker. */
  node?: string
  /** Extra environment for the child; the worker's own is kept. */
  env?: NodeJS.ProcessEnv
  /** How long the child may take to start DuckDB. */
  spawnTimeoutMs?: number
  /** How long a page, describe or release may take. Runs have no limit: cancel them instead. */
  requestTimeoutMs?: number
  /** How long writing a result to a file may take. */
  exportTimeoutMs?: number
  /** How long an owner's process lives without a request before it is freed. */
  idleMs?: number
  log?: (message: string) => void
}

/**
 * How long a process outlives its last request. Orca stops an idle plugin worker after five
 * minutes, taking every result with it, so results are not kept past that either.
 */
export const DEFAULT_IDLE_MS = 240_000

const CODE_OF: Record<ErrorKind, EngineErrorCode> = {
  'bad-request': 'bad-request',
  sql: 'sql',
  memory: 'memory',
  engine: 'engine'
}

interface Pending {
  resolve: (answer: ChildAnswer) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout | null
}

type StopReason = 'cancelled' | 'closing' | 'timeout' | 'idle' | 'dispose'

/** One child process and the requests waiting on it. It answers in the order asked. */
class Child {
  readonly process: ChildProcess
  private readonly decoder = new LineDecoder()
  private readonly pending = new Map<string, Pending>()
  private seq = 0
  private stderr = ''
  private stopping: StopReason | null = null
  private spawnError: string | null = null
  private readonly settled: Promise<{ code: number | null; signal: NodeJS.Signals | null }>

  constructor(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv | undefined, private readonly log?: (message: string) => void) {
    this.process = spawn(command, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env })
    this.settled = new Promise((resolve) => {
      this.process.once('exit', (code, signal) => resolve({ code, signal }))
      this.process.once('error', (error) => {
        this.spawnError = error.message
        resolve({ code: null, signal: null })
      })
    })
    // stdio is three pipes, so none of these is null; the writes after the child is gone fail
    // on stdin, and the exit path below rejects the waiters.
    this.process.stdout!.on('data', (chunk: Buffer) => {
      for (const line of this.decoder.push(chunk)) this.receive(line)
    })
    this.process.stderr!.on('data', (chunk: Buffer) => {
      this.stderr = `${this.stderr}${String(chunk)}`.slice(-2000)
    })
    this.process.stdin!.on('error', () => {})
    void this.settled.then((result) => {
      for (const [id, waiter] of this.pending) {
        this.pending.delete(id)
        if (waiter.timer) clearTimeout(waiter.timer)
        waiter.reject(this.stopping === 'cancelled' ? new EngineError('cancelled', 'Query cancelled.') : this.exitError(result))
      }
    })
  }

  private exitError(result: { code: number | null; signal: NodeJS.Signals | null }): EngineError {
    const why = this.spawnError ?? (result.code === null ? `signal ${String(result.signal)}` : `exit code ${result.code}`)
    const detail = this.stderr.trim().split('\n').slice(-3).join(' ')
    return new EngineError('engine-exited', `The query engine stopped unexpectedly (${why}).${detail ? ` ${detail}` : ''}`)
  }

  private receive(line: string): void {
    let message: ChildResponse
    try {
      message = JSON.parse(line) as ChildResponse
    } catch {
      this.log?.(`engine sent a line that is not JSON: ${line.slice(0, 200)}`)
      return
    }
    const waiter = this.pending.get(message.id)
    if (!waiter) return
    this.pending.delete(message.id)
    if (waiter.timer) clearTimeout(waiter.timer)
    if (message.ok) {
      const { id: _id, ...answer } = message
      waiter.resolve(answer as ChildAnswer)
    } else {
      waiter.reject(new EngineError(CODE_OF[message.error.kind], message.error.message, message.error.hint))
    }
  }

  isAlive(): boolean {
    return this.spawnError === null && this.process.exitCode === null && this.process.signalCode === null
  }

  /** Sends one request; the answer is the reply for that `op`. */
  ask<K extends ChildOp>(request: ChildAsk<K> & { op: K }, timeoutMs: number): Promise<Extract<ChildAnswer, { op: K }>> {
    const id = `c${++this.seq}`
    const op = request.op
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id)
              void this.kill('timeout')
              reject(new EngineError('timeout', `The query engine did not answer within ${timeoutMs} ms.`))
            }, timeoutMs)
          : null
      timer?.unref()
      this.pending.set(id, {
        resolve: (answer) => {
          if (answer.op !== op) reject(new EngineError('engine', `The query engine answered a ${op} request with ${answer.op}.`))
          else resolve(answer as Extract<ChildAnswer, { op: K }>)
        },
        reject,
        timer
      })
      this.process.stdin!.write(encodeLine({ id, ...request } as ChildRequest))
    })
  }

  /** Kills the process; requests still waiting reject with `cancelled` when the reason says so. */
  async kill(reason: StopReason): Promise<void> {
    this.stopping = reason
    if (this.isAlive()) this.process.kill()
    await this.settled
  }
}

interface Holder {
  owner: string
  cwd: string
  child: Child
  /** Finished runs whose result tables are still in the child. */
  runs: Set<string>
  /** The run the child is executing now; null while it waits. */
  active: string | null
  timer: NodeJS.Timeout | null
}

interface Standby {
  child: Child
  timer: NodeJS.Timeout | null
}

/**
 * The default engine: one DuckDB process per editor, started from a warmed standby when there is
 * one. A process serves one owner only, so a long query never delays another editor's paging.
 */
export class BlockingEngine implements SqlEngine {
  readonly name = 'wasm'
  private readonly node: string
  private readonly spawnTimeoutMs: number
  private readonly requestTimeoutMs: number
  private readonly exportTimeoutMs: number
  private readonly idleMs: number
  private readonly log?: (message: string) => void
  private readonly env: NodeJS.ProcessEnv | undefined
  private readonly childPath: string
  private readonly holders = new Map<string, Holder>()
  private readonly standbys = new Map<string, Standby[]>()
  private readonly acquiring = new Map<string, Promise<Holder>>()
  /** Processes being started for a folder, so one start serves whoever asks for it. */
  private readonly warming = new Map<string, Promise<void>>()
  /** Runs cancelled before their process was ready; they are stopped before they begin. */
  private readonly stopped = new Set<string>()
  private disposed = false

  constructor(options: BlockingEngineOptions) {
    this.childPath = options.childPath
    this.node = options.node ?? process.execPath
    this.spawnTimeoutMs = options.spawnTimeoutMs ?? 30_000
    this.requestTimeoutMs = options.requestTimeoutMs ?? 60_000
    this.exportTimeoutMs = options.exportTimeoutMs ?? 600_000
    this.idleMs = options.idleMs ?? DEFAULT_IDLE_MS
    this.log = options.log
    this.env = options.env ? { ...process.env, ...options.env } : process.env
  }

  /** Owner sessions plus warmed standbys that are still running. */
  get childCount(): number {
    let count = 0
    for (const holder of this.holders.values()) if (holder.child.isAlive()) count++
    for (const list of this.standbys.values()) for (const standby of list) if (standby.child.isAlive()) count++
    return count
  }

  private async start(cwd: string): Promise<Child> {
    const child = new Child(this.node, [this.childPath], cwd, this.env, this.log)
    try {
      const opened = await child.ask({ op: 'open' }, this.spawnTimeoutMs)
      this.log?.(`engine ${opened.version} ready`)
    } catch (error) {
      await child.kill('dispose')
      const reason = error instanceof EngineError && error.code !== 'engine-exited' ? error.message : String((error as Error).message)
      throw new EngineError('engine', `Could not start the query engine. ${reason}`)
    }
    return child
  }

  async warm(cwd: string): Promise<void> {
    const list = this.standbys.get(cwd) ?? []
    if (list.some((standby) => standby.child.isAlive())) return
    const already = this.warming.get(cwd)
    if (already) return already
    const warming = (async () => {
      const child = await this.start(cwd)
      // Disposed while starting: this process belongs to nobody now.
      if (this.disposed) {
        await child.kill('dispose')
        return
      }
      const standby: Standby = { child, timer: null }
      standby.timer = setTimeout(() => void this.dropStandby(cwd, standby), this.idleMs)
      standby.timer.unref()
      const current = this.standbys.get(cwd) ?? []
      current.push(standby)
      this.standbys.set(cwd, current)
    })().finally(() => this.warming.delete(cwd))
    this.warming.set(cwd, warming)
    return warming
  }

  private async dropStandby(cwd: string, standby: Standby): Promise<void> {
    const list = this.standbys.get(cwd) ?? []
    const at = list.indexOf(standby)
    if (at >= 0) list.splice(at, 1)
    if (standby.timer) clearTimeout(standby.timer)
    await standby.child.kill('idle')
  }

  private async acquire(owner: string, cwd: string): Promise<Holder> {
    const existing = this.holders.get(owner)
    if (existing) {
      if (existing.cwd === cwd && existing.child.isAlive()) return existing
      await this.close(owner)
    }
    let pending = this.acquiring.get(owner)
    if (!pending) {
      pending = (async () => {
        // A process already starting for this folder is waited for, not duplicated.
        await this.warming.get(cwd)?.catch(() => undefined)
        const list = this.standbys.get(cwd) ?? []
        const standby = list.pop()
        let child: Child
        if (standby) {
          if (standby.timer) clearTimeout(standby.timer)
          child = standby.child
        } else {
          child = await this.start(cwd)
        }
        if (this.disposed) {
          await child.kill('dispose')
          throw new EngineError('cancelled', 'The engine stopped.')
        }
        const holder: Holder = { owner, cwd, child, runs: new Set(), active: null, timer: null }
        this.holders.set(owner, holder)
        this.touch(holder)
        return holder
      })().finally(() => this.acquiring.delete(owner))
      this.acquiring.set(owner, pending)
    }
    return pending
  }

  /** An owner that asks nothing for `idleMs` loses its process, and with it its result tables. */
  private touch(holder: Holder): void {
    if (holder.timer) clearTimeout(holder.timer)
    holder.timer = setTimeout(() => void this.close(holder.owner), this.idleMs)
    holder.timer.unref()
  }

  async run(spec: RunSpec): Promise<RunOutcome> {
    const holder = await this.acquire(spec.owner, spec.cwd)
    // Cancelled while its process was starting: it is not run at all.
    if (this.stopped.delete(spec.runId)) {
      await this.close(spec.owner)
      throw new EngineError('cancelled', 'Query cancelled.')
    }
    holder.active = spec.runId
    let answer: Extract<ChildAnswer, { op: 'run' }>
    try {
      answer = await holder.child.ask(
        {
          op: 'run',
          runId: spec.runId,
          sql: spec.sql,
          autoLimit: spec.autoLimit,
          safetyLimit: spec.safetyLimit,
          offset: spec.offset,
          timeZone: spec.timeZone,
          dateTimeFormat: spec.dateTimeFormat
        },
        0
      )
    } finally {
      holder.active = null
    }
    this.touch(holder)
    if (answer.statements === 'captured') holder.runs.add(spec.runId)
    return {
      rowCount: answer.rowCount,
      columnCount: answer.columnCount,
      columns: answer.columns,
      types: answer.types,
      statements: answer.statements,
      truncated: answer.truncated,
      ...(answer.appliedLimit !== undefined ? { appliedLimit: answer.appliedLimit } : {}),
      ...(answer.appliedOffset !== undefined ? { appliedOffset: answer.appliedOffset } : {}),
      ...(answer.limitKind !== undefined ? { limitKind: answer.limitKind } : {}),
      elapsedMs: answer.elapsedMs
    }
  }

  private holderFor(owner: string, runId: string): Holder {
    const holder = this.holders.get(owner)
    if (!holder || !holder.child.isAlive() || !holder.runs.has(runId)) {
      throw new EngineError('unknown-run', 'This result is no longer available. Run the query again.')
    }
    return holder
  }

  async page(query: PageQuery): Promise<PageData> {
    const holder = this.holderFor(query.owner, query.runId)
    const answer = await holder.child.ask(
      {
        op: 'page',
        runId: query.runId,
        offset: query.offset,
        limit: query.limit,
        budgetBytes: query.budgetBytes,
        dateTimeFormat: query.dateTimeFormat,
        sort: query.sort,
        search: query.search,
        filters: query.filters
      },
      this.requestTimeoutMs
    )
    this.touch(holder)
    return { columns: answer.columns, types: answer.types, rows: answer.rows, rowCount: answer.rowCount, returned: answer.returned, shortened: answer.shortened }
  }

  async describe(owner: string, runId: string): Promise<ColumnMeta[]> {
    const holder = this.holderFor(owner, runId)
    const answer = await holder.child.ask({ op: 'describe', runId }, this.requestTimeoutMs)
    this.touch(holder)
    return answer.columns
  }

  async summarize(owner: string, runId: string): Promise<InspectTable> {
    const holder = this.holderFor(owner, runId)
    const answer = await holder.child.ask({ op: 'summarize', runId }, this.requestTimeoutMs)
    this.touch(holder)
    return answer.table
  }

  async exportRun(owner: string, runId: string, target: ExportTarget): Promise<{ bytes: number }> {
    const holder = this.holderFor(owner, runId)
    const answer = await holder.child.ask({ op: 'export', runId, path: target.path, format: target.format }, this.exportTimeoutMs)
    this.touch(holder)
    return { bytes: answer.bytes }
  }

  /** Reads a data file's shape and metadata in the owner's process, which runs in `cwd`. */
  async inspect(owner: string, cwd: string, file: string): Promise<{ schema: InspectTable; metadata: InspectTable[] }> {
    const holder = await this.acquire(owner, cwd)
    const answer = await holder.child.ask({ op: 'inspect', file }, this.requestTimeoutMs)
    this.touch(holder)
    return { schema: answer.schema, metadata: answer.metadata }
  }

  async release(owner: string, runId: string): Promise<void> {
    const holder = this.holders.get(owner)
    if (!holder || !holder.child.isAlive() || !holder.runs.delete(runId)) return
    await holder.child.ask({ op: 'release', runId }, this.requestTimeoutMs).catch(() => undefined)
    this.touch(holder)
  }

  /** Stops the owner's running query `runId` by killing its process, and starts a replacement in
   *  the background. Another run of the owner, or a run its process is not serving, changes nothing. */
  async cancel(owner: string, runId: string): Promise<void> {
    const holder = this.holders.get(owner)
    if (!holder || holder.active !== runId) {
      // Its process may still be starting: then the run is stopped before it begins.
      if (!holder && this.stopped.size < 256) this.stopped.add(runId)
      return
    }
    this.holders.delete(owner)
    if (holder.timer) clearTimeout(holder.timer)
    await holder.child.kill('cancelled')
    // The usual next step is running it again: have a process ready for that.
    void this.warm(holder.cwd).catch(() => undefined)
  }

  async close(owner: string): Promise<void> {
    const holder = this.holders.get(owner)
    if (!holder) return
    this.holders.delete(owner)
    if (holder.timer) clearTimeout(holder.timer)
    await holder.child.kill('closing')
  }

  async dispose(): Promise<void> {
    this.disposed = true
    const holders = [...this.holders.values()]
    this.holders.clear()
    const standbys = [...this.standbys.values()].flat()
    this.standbys.clear()
    for (const holder of holders) if (holder.timer) clearTimeout(holder.timer)
    for (const standby of standbys) if (standby.timer) clearTimeout(standby.timer)
    await Promise.all([...holders.map((holder) => holder.child.kill('dispose')), ...standbys.map((standby) => standby.child.kill('dispose'))])
  }
}
