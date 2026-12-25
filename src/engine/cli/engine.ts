// The DuckDB CLI engine: runs the query with the duckdb executable the person pointed at, so it
// gets every thread, all the memory the machine has, and extensions such as Avro. Nothing is
// downloaded, and without a configured path there is no CLI engine.
//
// Each editor tab keeps ONE long-lived `duckdb -batch` process fed over stdin, started from a
// warmed standby when there is one. A query's rows are materialized once into a temp table, so
// paging, sorting, searching and export read that table instead of re-running the query, and a
// round trip costs a few milliseconds instead of a process start (~150 ms on Windows).
//
// The text is JSON of one object per row, not CSV, for four measured reasons: CSV prints NULL and
// the text NULL as the same `NULL` (with 2.0.1 the `.nullvalue` setting is the only way to tell,
// and that then hides an empty string); a `,` or a line break in a value needs quoting the reader
// has to undo; a wide integer or a decimal would be rounded the moment JSON.parse saw a number;
// and a result may name a column twice, which an object key cannot. So each value is projected
// the way the built-in engine projects it (wide numbers and dates as text, nesting as its own
// JSON) and keyed by position, and `#n` reads a column by where it is rather than by what it is called.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import type { Cell } from '../../protocol'
import {
  EngineError,
  type ColumnMeta,
  type ExportTarget,
  type InspectTable,
  type PageData,
  type PageQuery,
  type RunOutcome,
  type RunSpec,
  type SqlEngine
} from '../types'
import { pageProjection } from '../blocking/projection'
import { buildFilterClause } from '../filters'
import { planStatements } from '../statements'

export interface CliEngineOptions {
  /** The duckdb executable; taken as given, never looked up in a package manager. */
  cliPath: string
  /** How long one statement may take. */
  timeoutMs?: number
  /** How long an owner's process lives without a request before it is freed. */
  idleMs?: number
  log?: (message: string) => void
}

/** A line of CSV split the way DuckDB writes it: commas outside quotes, doubled quotes inside. */
export function splitCsvLine(line: string): string[] {
  const cells: string[] = []
  let cell = ''
  let quoted = false
  for (let at = 0; at < line.length; at++) {
    const character = line[at]
    if (quoted) {
      if (character === '"') {
        if (line[at + 1] === '"') {
          cell += '"'
          at++
        } else {
          quoted = false
        }
      } else {
        cell += character
      }
      continue
    }
    if (character === '"' && cell === '') quoted = true
    else if (character === ',') {
      cells.push(cell)
      cell = ''
    } else cell += character
  }
  cells.push(cell)
  return cells
}

/** What the CLI printed with its header on: the names, then one row per line. Empty cells are
 *  DuckDB's NULL, which it writes as nothing. */
export function parseCsv(text: string): { columns: string[]; rows: string[][] } {
  const lines = text.split(/\r?\n/)
  // The last newline leaves an empty string; a line is a row, so only the trailing one is dropped.
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  if (lines.length === 0) return { columns: [], rows: [] }
  return { columns: splitCsvLine(lines[0]), rows: lines.slice(1).map(splitCsvLine) }
}

/** Turns the bare `NaN`, `Infinity` and `-Infinity` DuckDB writes into quoted text, so that an
 *  answer is JSON a parser accepts. Only text outside a string is touched, and only a whole word:
 *  `NaN` inside a value is the person's own text and stays as it is. */
export function quoteNonFinite(json: string): string {
  let out = ''
  let quoted = false
  for (let at = 0; at < json.length; at++) {
    const character = json[at]
    if (quoted) {
      out += character
      if (character === '\\') {
        // A JSON string's own escape: the character after it is its text, whatever it is.
        out += json[at + 1] ?? ''
        at++
      } else if (character === '"') quoted = false
      continue
    }
    if (character === '"') {
      quoted = true
      out += character
      continue
    }
    const bare = /^(-?Infinity|NaN)/.exec(json.slice(at))
    // A number's own token ends where another digit, dot or word character begins.
    if (bare !== null && !/[A-Za-z0-9_.]/.test(json[at - 1] ?? '')) {
      out += `"${bare[1]}"`
      at += bare[1].length - 1
      continue
    }
    out += character
  }
  return out
}

/** One row of a result: what the CLI wrote for it, read back. A line that is not JSON is skipped
 *  rather than guessed at, since a page is re-read on the next ask. */
export function parseRows(text: string): { row: unknown[]; keys: string[] }[] {
  const rows: { row: unknown[]; keys: string[] }[] = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === '' || !trimmed.startsWith('{')) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(quoteNonFinite(trimmed))
    } catch {
      continue
    }
    if (parsed === null || typeof parsed !== 'object') continue
    const entries = Object.entries(parsed as Record<string, unknown>).sort(([left], [right]) => Number(left.slice(1)) - Number(right.slice(1)))
    rows.push({ keys: entries.map(([key]) => key), row: entries.map(([, value]) => value) })
  }
  return rows
}

/** One JSON object line printed by the CLI, or null when the line is not one. */
function jsonObjectOf(line: string): Record<string, unknown> | null {
  const trimmed = line.trim()
  if (trimmed === '' || !trimmed.startsWith('{') || !trimmed.endsWith('}')) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(quoteNonFinite(trimmed))
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  return parsed as Record<string, unknown>
}

/** A cell as the editor takes it: DuckDB's text stays text, a JSON null is NULL, and a bare
 *  `NaN` that survived is text like the built-in engine's. */
export function cellOf(value: unknown): Cell {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value)
  // A nested value is handed on as its JSON text, which is how the built-in engine sends it too.
  return JSON.stringify(value) ?? String(value)
}

/** A projection of `n` columns keyed by position, read back as one object per row. */
export const rowObjectOf = (expressions: string[]): string =>
  `CAST(TO_JSON({${expressions.map((sql, at) => `'c${String(at)}': ${sql}`).join(', ')}}) AS VARCHAR) AS "__dw_row"`

/** `DESCRIBE <query>`, its name, type, nullability, key, and default read by position. */
export function describeRow(search: string): string {
  return `SELECT ${rowObjectOf(['#1', '#2', '#3', '#4', '#5'])} FROM (DESCRIBE ${search}) AS "__dw_described"`
}

/** Cuts a list of rows to fit `budgetBytes` of JSON, always keeping at least one row. */
export function trimRowsToBudget(rows: Cell[][], budgetBytes: number): { rows: Cell[][]; cut: boolean } {
  if (!Number.isFinite(budgetBytes) || budgetBytes <= 0 || rows.length <= 1) return { rows, cut: false }
  const kept: Cell[][] = []
  let bytes = 0
  for (const cells of rows) {
    const size = JSON.stringify(cells).length + 1
    if (kept.length > 0 && bytes + size > budgetBytes) return { rows: kept, cut: true }
    bytes += size
    kept.push(cells)
  }
  return { rows: kept, cut: false }
}

/** Reader expression for a data file path in DuckDB SQL. */
export function inspectSourceSql(file: string): string {
  const path = literal(file)
  if (/\.avro$/i.test(file)) return `read_avro(${path})`
  if (/\.(json|ndjson|jsonl)$/i.test(file)) return `read_json_auto(${path})`
  if (/\.(csv|tsv)$/i.test(file)) return `read_csv_auto(${path})`
  return path
}

/** How many rows the query has, read as one row. */
export function countRow(search: string, where = ''): string {
  return `SELECT ${rowObjectOf(['#1'])} FROM (SELECT count(*) FROM (${search}) AS "__dw_counted" ${where}) AS "__dw_count"`
}

/** One page of a stored query: its columns projected exactly as the built-in engine projects them,
 *  filtered and sorted by position, then cut to the page. */
export function pageRow(stored: { query: string; columns: string[]; types: string[] }, where: string, order: string, limit: string, offset: string): string {
  const expressions = pageProjection(
    stored.columns.map((name, at) => ({ name, type: stored.types[at] })),
    {
      // `#1`, `#2`, — a result may name a column twice, and a name cannot tell the two apart.
      reference: (_name, at) => `#${String(at + 1)}`,
      // Read by position, so nothing needs a name; a repeated one would only rename itself.
      alias: () => null
    }
  )
  return `SELECT ${rowObjectOf(expressions)} FROM (SELECT * FROM (${stored.query}) AS "__dw_source" ${where} ${order} LIMIT ${limit} OFFSET ${offset}) AS "__dw_page"`
}

const literal = (text: string): string => `'${text.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`
/** Cap stdout from one CLI command so a runaway result cannot grow the worker's memory without bound. */
const MAX_CLI_OUT_BYTES = 16 * 1024 * 1024
const ident = (name: string): string => `"${name.replace(/"/g, '""')}"`
/** How long an editor tab's process may sit idle before it is freed. */
const DEFAULT_CLI_IDLE_MS = 240_000
/** How long an error on stderr is given to arrive after the command's closing marker. */
const STDERR_SETTLE_MS = 10

/**
 * True for a wrapper script Node cannot start by itself. On Windows a `.cmd` or `.bat` is not an
 * executable and `spawn` refuses it (EINVAL), so it goes through the shell with every argument
 * quoted; anything else, on any platform, is started directly with its arguments as they are.
 */
export function needsShell(cliPath: string): boolean {
  return /\.(cmd|bat)$/i.test(cliPath)
}

interface Stored {
  owner: string
  folder: string
  /** The session whose temp table holds this result; a new session means it is gone. */
  session: CliSession
  /** The temp table holding the query's rows, numbered by `__dw_row`. */
  table: string
  columns: string[]
  types: string[]
  meta: ColumnMeta[]
  rowCount: number
}

/** The statements that ask the CLI for one row per line as JSON, with no header line. */
export const ROWS_MODE = ['.mode list', '.header off'].join('\n')

/** A row object keyed by position: `#1` is the first column whatever it is called. */
export interface RowShape {
  /** How many columns the query has, which decides the keys of its rows. */
  width: number
}

interface LineWaiter {
  resolve: (line: string) => void
  reject: (error: Error) => void
}

/** One long-lived `duckdb -batch` process: commands travel on stdin, output lines arrive on stdout. */
class PersistentCli {
  readonly child: ChildProcess
  private pendingLines: string[] = []
  private lineWaiter: LineWaiter | null = null
  private stderrText = ''
  /** Set once the process has exited, so late commands fail fast instead of hanging. */
  private ended: { code: number | null } | null = null
  private stdoutRemainder = ''
  private outBytes = 0
  /** Set by `cancel()` so a pending command reports cancellation rather than a crash. */
  cancelled = false
  private readonly onExit: (process: PersistentCli) => void

  private readonly batch: boolean

  constructor(cliPath: string, cwd: string, onExit: (process: PersistentCli) => void) {
    this.onExit = onExit
    const batch = needsShell(cliPath)
    this.batch = batch
    const args = ['-batch']
    const quoted = (text: string): string => `"${text.replace(/"/g, '""')}"`
    const command = batch ? process.env.ComSpec || 'cmd.exe' : cliPath
    const spawnArgs = batch ? ['/d', '/s', '/c', `"${quoted(cliPath)} ${args.map(quoted).join(' ')}"`] : args
    this.child = spawn(command, spawnArgs, {
      cwd,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(batch ? { windowsVerbatimArguments: true } : {})
    })
    this.child.stdout?.on('data', (chunk: Buffer) => this.onData(chunk))
    this.child.stderr?.on('data', (chunk: Buffer) => {
      this.stderrText = `${this.stderrText}${chunk.toString('utf8')}`.slice(-8192)
    })
    this.child.stdin?.on('error', () => undefined)
    this.child.on('error', (error) => {
      this.ended = { code: null }
      this.failWaiter(new EngineError('engine', `The DuckDB CLI could not be started: ${error.message}`))
      this.onExit(this)
    })
    this.child.on('close', (code) => {
      this.ended = { code }
      this.failWaiter(
        this.cancelled
          ? new EngineError('cancelled', 'Query cancelled.')
          : new EngineError('engine', `The DuckDB CLI stopped ${code === null ? 'unexpectedly' : `with exit code ${String(code)}`}.`)
      )
      this.onExit(this)
    })
  }

  private onData(chunk: Buffer): void {
    if (this.outBytes + chunk.length > MAX_CLI_OUT_BYTES) {
      this.failWaiter(new EngineError('engine', `The DuckDB CLI produced more than ${MAX_CLI_OUT_BYTES} bytes of output. Narrow the query or export the result instead.`))
      this.child.kill()
      return
    }
    this.outBytes += chunk.length
    this.stdoutRemainder += chunk.toString('utf8')
    for (;;) {
      const at = this.stdoutRemainder.indexOf('\n')
      if (at < 0) break
      const line = this.stdoutRemainder.slice(0, at).replace(/\r$/, '')
      this.stdoutRemainder = this.stdoutRemainder.slice(at + 1)
      const waiter = this.lineWaiter
      if (waiter !== null) {
        this.lineWaiter = null
        waiter.resolve(line)
      } else {
        this.pendingLines.push(line)
      }
    }
  }

  private failWaiter(error: Error): void {
    const waiter = this.lineWaiter
    if (waiter === null) return
    this.lineWaiter = null
    waiter.reject(error)
  }

  get alive(): boolean {
    return this.ended === null && this.child.exitCode === null && this.child.signalCode === null
  }

  clearStderr(): void {
    this.stderrText = ''
  }

  stderr(): string {
    return this.stderrText.trim()
  }

  resetOutputBudget(): void {
    this.outBytes = 0
  }

  write(text: string): void {
    if (!this.alive) throw new EngineError('engine', 'The DuckDB CLI stopped unexpectedly.')
    this.child.stdin!.write(text)
  }

  /** Answers the next line of output, waiting up to `timeoutMs` (0 waits indefinitely). */
  readLine(timeoutMs: number): Promise<string> {
    if (this.pendingLines.length > 0) return Promise.resolve(this.pendingLines.shift() as string)
    if (this.ended !== null) {
      return Promise.reject(
        this.cancelled ? new EngineError('cancelled', 'Query cancelled.') : new EngineError('engine', 'The DuckDB CLI stopped unexpectedly.')
      )
    }
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              if (this.lineWaiter !== null) this.lineWaiter = null
              reject(new EngineError('timeout', `The DuckDB CLI did not finish within ${Math.round(timeoutMs / 1000)} s.`))
            }, timeoutMs)
          : null
      timer?.unref?.()
      this.lineWaiter = {
        resolve: (line) => {
          if (timer) clearTimeout(timer)
          resolve(line)
        },
        reject: (error) => {
          if (timer) clearTimeout(timer)
          reject(error)
        }
      }
    })
  }

  kill(): void {
    // On Windows a `.cmd`/`.bat` CLI runs under cmd.exe, and killing cmd.exe alone can leave the
    // wrapped process behind holding the pipes. taskkill with /T ends the whole tree; run it
    // BEFORE ending stdin (ending stdin can let cmd.exe exit first, after which /t finds no
    // descendants). Synchronous, so the grandchild is gone before the caller moves on.
    if (process.platform === 'win32' && this.batch && this.child.pid !== undefined) {
      spawnSync('taskkill', ['/pid', String(this.child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore', timeout: 3000 })
    }
    try {
      this.child.stdin?.end()
    } catch {
      // already closed
    }
    if (this.alive) this.child.kill()
    // Drop buffered lines and pending waiters so nothing keeps the event loop alive.
    this.pendingLines.length = 0
    this.lineWaiter = null
  }
}

interface CliSession {
  owner: string
  process: PersistentCli
  cwd: string
  idleTimer: NodeJS.Timeout | null
  queue: Promise<void>
}

/** One persistent DuckDB CLI process per editor tab, materializing each result once. */
export class CliEngine implements SqlEngine {
  readonly name = 'cli'
  private readonly cliPath: string
  private readonly timeoutMs: number
  private readonly idleMs: number
  private readonly log?: (message: string) => void
  private readonly runs = new Map<string, Stored>()
  /** One session per editor tab; commands on it are queued so they never interleave. */
  private readonly sessions = new Map<string, CliSession>()
  /** Sessions currently starting, so two calls from the same tab share one process. */
  private readonly opening = new Map<string, Promise<CliSession>>()
  /** Warmed, primed processes per folder waiting for an owner. */
  private readonly standbys = new Map<string, PersistentCli[]>()

  constructor(options: CliEngineOptions) {
    this.cliPath = options.cliPath
    this.timeoutMs = options.timeoutMs ?? 180_000
    this.idleMs = options.idleMs ?? DEFAULT_CLI_IDLE_MS
    this.log = options.log
  }

  /** True when the configured executable is there; nothing is started to find out. */
  available(): boolean {
    try {
      return existsSync(this.cliPath)
    } catch {
      return false
    }
  }

  private missingCliError(): EngineError {
    return new EngineError('engine', `The DuckDB CLI is not at ${this.cliPath}. Set its path in the plugin's settings, or switch the engine back to Built-in.`)
  }

  private spawnProcess(cwd: string): PersistentCli {
    if (!this.available()) throw this.missingCliError()
    return new PersistentCli(this.cliPath, cwd, (process) => {
      for (const [owner, session] of [...this.sessions]) {
        if (session.process !== process) continue
        this.sessions.delete(owner)
        if (session.idleTimer) clearTimeout(session.idleTimer)
        this.log?.(`cli process for ${owner} exited; its next request starts a new one`)
      }
    })
  }

  /** Initializes a fresh process: list output without header, and wait until it answers. */
  private async prime(process: PersistentCli): Promise<void> {
    process.clearStderr()
    process.write('.mode list\n.header off\nSELECT 1;\n')
    const line = await process.readLine(15_000)
    if (line.trim() !== '1') throw new EngineError('engine', `The DuckDB CLI answered unexpectedly on startup: ${line.slice(0, 120)}`)
    process.clearStderr()
  }

  /** Starts a process ahead of time for `cwd`; the first query from that folder takes it. */
  async warm(cwd: string): Promise<void> {
    if (!this.available()) return
    const existing = this.standbys.get(cwd) ?? []
    if (existing.some((process) => process.alive)) return
    try {
      const process = this.spawnProcess(cwd)
      await this.prime(process)
      if (!process.alive) return
      const list = this.standbys.get(cwd) ?? []
      list.push(process)
      this.standbys.set(cwd, list)
      // An unused warm process must not stay forever: reap it after the idle period if nobody took it.
      const timer = setTimeout(() => {
        const at = this.standbys.get(cwd)
        if (at === undefined) return
        const index = at.indexOf(process)
        if (index < 0) return
        at.splice(index, 1)
        const claimed = [...this.sessions.values()].some((session) => session.process === process)
        if (!claimed) process.kill()
      }, this.idleMs)
      timer.unref?.()
      this.log?.(`warmed DuckDB CLI for ${cwd}`)
    } catch (error) {
      this.log?.(`could not warm the DuckDB CLI for ${cwd}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private async openSession(owner: string, cwd: string): Promise<CliSession> {
    const idle = this.standbys.get(cwd) ?? []
    let process: PersistentCli | undefined
    while (idle.length > 0) {
      const candidate = idle.pop()
      if (candidate !== undefined && candidate.alive) {
        process = candidate
        break
      }
    }
    if (process === undefined) {
      process = this.spawnProcess(cwd)
      await this.prime(process)
    }
    if (!process.alive) throw new EngineError('engine', 'The DuckDB CLI stopped unexpectedly right after starting.')
    const session: CliSession = { owner, process, cwd, idleTimer: null, queue: Promise.resolve() }
    this.sessions.set(owner, session)
    this.touch(session)
    return session
  }

  private async sessionFor(owner: string, cwd: string): Promise<CliSession> {
    const held = this.sessions.get(owner)
    if (held !== undefined && held.cwd === cwd && held.process.alive) return held
    if (held !== undefined) await this.close(owner)
    const pending = this.opening.get(owner)
    if (pending !== undefined) {
      const session = await pending.catch(() => null)
      if (session !== null && session.cwd === cwd && session.process.alive && this.sessions.get(owner) === session) return session
      if (session !== null) await this.close(owner)
    }
    const started = this.openSession(owner, cwd)
    this.opening.set(owner, started)
    try {
      return await started
    } finally {
      if (this.opening.get(owner) === started) this.opening.delete(owner)
    }
  }

  private touch(session: CliSession): void {
    if (session.idleTimer) clearTimeout(session.idleTimer)
    session.idleTimer = setTimeout(() => {
      const at = this.sessions.get(session.owner)
      if (at === session) void this.close(session.owner)
      else session.process.kill()
    }, this.idleMs)
    session.idleTimer.unref?.()
  }

  private async withSession<T>(owner: string, cwd: string, task: (session: CliSession) => Promise<T>): Promise<T> {
    const session = await this.sessionFor(owner, cwd)
    const run = (): Promise<T> => {
      this.touch(session)
      return task(session).finally(() => this.touch(session))
    }
    const next = session.queue.then(run, run)
    session.queue = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  private stripStatement(statement: string): string {
    return statement.trim().replace(/;+\s*$/, '')
  }

  /**
   * Runs statements on the session and returns the raw lines between its markers. With
   * `transaction` on (the default) they run inside one `BEGIN`/`COMMIT`, so an error rolls the
   * whole command back instead of leaving half of it behind. The session survives a failed
   * command: DuckDB aborts the transaction, prints the error on stderr, and the next command
   * runs cleanly. Modifying statements that cannot run in a transaction (`CHECKPOINT`, a user
   * script managing its own) pass `transaction: false`.
   */
  private async command(
    session: CliSession,
    statements: string[],
    options: { transaction?: boolean; timeoutMs?: number } = {}
  ): Promise<{ lines: string[]; error?: EngineError }> {
    const process = session.process
    if (!process.alive) {
      return { lines: [], error: new EngineError('engine', 'The DuckDB CLI stopped unexpectedly. Run the query again.') }
    }
    const transaction = options.transaction !== false
    const timeoutMs = options.timeoutMs ?? this.timeoutMs
    const token = randomBytes(6).toString('hex')
    const ok = `__DW_OK_${token}__`
    const end = `__DW_END_${token}__`
    const body = statements.map((statement) => this.stripStatement(statement)).filter((statement) => statement !== '')
    const script: string[] = []
    if (transaction) script.push('BEGIN;\n')
    for (const statement of body) script.push(`${statement};\n`)
    script.push(`SELECT '${ok}' AS "__dw_mark";\n`)
    if (transaction) script.push('COMMIT;\n')
    script.push(`SELECT '${end}' AS "__dw_mark";\n`)
    process.resetOutputBudget()
    process.clearStderr()
    try {
      process.write(script.join(''))
    } catch (error) {
      return { lines: [], error: error instanceof EngineError ? error : new EngineError('engine', String(error)) }
    }
    const lines: string[] = []
    let sawOk = false
    for (;;) {
      let line: string
      try {
        line = await process.readLine(timeoutMs)
      } catch (error) {
        // A query that timed out is still occupying the process; stop it so the tab recovers.
        if (error instanceof EngineError && error.code === 'timeout') process.kill()
        return { lines, error: error instanceof EngineError ? error : new EngineError('engine', String(error)) }
      }
      if (line === end) break
      if (line === ok) {
        sawOk = true
        continue
      }
      lines.push(line)
    }
    const stderr = process.stderr()
    if (!sawOk || stderr !== '') {
      // stderr travels on its own pipe and may finish just after stdout; give it a moment.
      if (process.alive) await new Promise<void>((resolve) => setTimeout(resolve, STDERR_SETTLE_MS))
      const settled = process.stderr()
      const message = (settled !== '' ? settled : stderr) || 'The DuckDB CLI stopped before finishing the statement.'
      return { lines, error: new EngineError(/out of memory/i.test(message) ? 'memory' : 'sql', message.split('\n').slice(0, 8).join('\n')) }
    }
    return { lines }
  }

  /** True when DuckDB refused the statement's shape, not its meaning: SHOW, DESCRIBE, PRAGMA are not subqueries. */
  private isParseError(error: EngineError): boolean {
    return /syntax error|parser error/i.test(error.message)
  }

  /** Turns DESCRIBE rows of the original query into display columns, or null when it cannot give any. */
  private metaFromLines(lines: string[]): { meta: ColumnMeta[]; columns: string[] } | null {
    const meta: ColumnMeta[] = []
    for (const line of lines) {
      const object = jsonObjectOf(line)
      if (object === null) continue
      if (typeof object.c0 !== 'string' || typeof object.c1 !== 'string') continue
      const nullable = object.c2 === null || object.c2 === undefined ? undefined : String(object.c2)
      const key = object.c3 === null || object.c3 === undefined || String(object.c3) === '' ? undefined : String(object.c3)
      const defaultValue = object.c4 === null || object.c4 === undefined || String(object.c4) === '' ? undefined : String(object.c4)
      meta.push({
        name: object.c0,
        type: object.c1,
        ...(nullable ? { nullable } : {}),
        ...(key ? { key } : {}),
        ...(defaultValue !== undefined ? { defaultValue } : {})
      })
    }
    if (meta.length === 0) return null
    return { meta, columns: meta.map((c) => c.name) }
  }

  async run(spec: RunSpec): Promise<RunOutcome> {
    const started = Date.now()
    if (!this.available()) throw this.missingCliError()
    if (!/^[A-Za-z0-9_]{1,64}$/.test(spec.runId)) throw new EngineError('bad-request', 'Not a usable run id.')
    const plan = planStatements(spec.sql, { autoLimit: spec.autoLimit, safetyLimit: spec.safetyLimit, offset: spec.offset })
    if (plan.empty) throw new EngineError('bad-request', 'Nothing to run: type a SQL statement first.')
    return this.withSession(spec.owner, spec.cwd, async (session) => {
      const prefix = [...plan.pre, `SET TimeZone = ${literal(spec.timeZone)}`]
      if (plan.finalKind === 'exec') {
        // Statements for their effect run outside a transaction: CHECKPOINT refuses one that made
        // changes, and a script may manage its own transaction.
        const answer = await this.command(session, [...prefix, plan.sql], { transaction: false })
        if (answer.error) throw answer.error
        return { rowCount: 0, columnCount: 0, columns: [], types: [], statements: 'executed', truncated: false, limitKind: 'none', elapsedMs: Date.now() - started }
      }
      const table = `dw_${spec.runId}`
      const target = plan.limited ? plan.probeSql : plan.sql
      const limit = plan.limited && plan.appliedLimit !== undefined ? plan.appliedLimit : null
      const describe = `SELECT ${rowObjectOf(['#1', '#2', '#3', '#4', '#5'])} FROM (DESCRIBE ${plan.sql}) AS "__dw_described"`
      const count = `SELECT CAST(TO_JSON({ '__dw_n': count(*) }) AS VARCHAR) FROM ${ident(table)}`
      const cut = limit !== null ? [`DELETE FROM ${ident(table)} WHERE "__dw_row" > ${limit}`] : []
      const capture = `CREATE OR REPLACE TEMP TABLE ${ident(table)} AS SELECT row_number() OVER () AS "__dw_row", * FROM (${target}) AS "__dw_source"`
      // The whole run travels as ONE command: query, materialize, describe, count and trim, so
      // the first page is ready after a single round trip.
      const answer = await this.command(session, [...prefix, capture, describe, count, ...cut])
      let meta: { meta: ColumnMeta[]; columns: string[] } | null = null
      let rawCount = 0
      if (!answer.error) {
        meta = this.metaFromLines(answer.lines)
        for (const line of answer.lines) {
          const object = jsonObjectOf(line)
          if (object !== null && '__dw_n' in object) rawCount = Number(object.__dw_n ?? 0)
        }
      } else {
        if (!this.isParseError(answer.error)) throw answer.error
        // PRAGMA and EXPLAIN cannot be a subquery DuckDB selects from, and DESCRIBE <stmt> is not
        // accepted for them either: run the statement for its effect (its error, if any, is its own).
        const ran = await this.command(session, [...prefix, plan.sql], { transaction: false })
        if (ran.error) throw answer.error
        return { rowCount: 0, columnCount: 0, columns: [], types: [], statements: 'executed', truncated: false, limitKind: 'none', elapsedMs: Date.now() - started }
      }
      if (meta === null || meta.meta.length === 0) {
        // DESCRIBE <stmt> is not accepted for every shape (e.g. SHOW); describe the table instead.
        const tableShape = await this.command(session, [
          `SELECT ${rowObjectOf(['#1', '#2', '#3', '#4', '#5'])} FROM (DESCRIBE SELECT * FROM ${ident(table)}) AS "__dw_described"`,
          count
        ])
        if (tableShape.error) throw tableShape.error
        const all = this.metaFromLines(tableShape.lines)
        if (all !== null) {
          // Drop our leading `__dw_row`; a user column of that name was renamed by DuckDB.
          meta = { meta: all.meta.slice(1), columns: all.columns.slice(1) }
        }
        for (const line of tableShape.lines) {
          const object = jsonObjectOf(line)
          if (object !== null && '__dw_n' in object) rawCount = Number(object.__dw_n ?? 0)
        }
      }
      if (meta === null || meta.meta.length === 0) throw new EngineError('sql', 'The query returned no columns.')
      const truncated = limit !== null && rawCount > limit
      // count(*) was taken before the DELETE; the table now holds exactly `limit` rows when cut.
      const rowCount = truncated && limit !== null ? limit : rawCount
      const stored: Stored = { owner: spec.owner, folder: spec.cwd, session, table, columns: meta.columns, types: meta.meta.map((c) => c.type), meta: meta.meta, rowCount }
      this.runs.set(spec.runId, stored)
      return {
        rowCount,
        columnCount: meta.columns.length,
        columns: meta.columns,
        types: meta.meta.map((c) => c.type),
        statements: 'captured',
        truncated,
        ...(plan.appliedLimit !== undefined ? { appliedLimit: plan.appliedLimit } : {}),
        ...(plan.appliedOffset !== undefined ? { appliedOffset: plan.appliedOffset } : {}),
        limitKind: plan.limitKind,
        elapsedMs: Date.now() - started
      }
    })
  }

  /** The stored result for a run, or unknown-run when the session (and its temp tables) is gone. */
  private storedRun(query: { owner: string; runId: string }): Stored {
    const stored = this.runs.get(query.runId)
    if (!stored || stored.owner !== query.owner) throw new EngineError('unknown-run', 'This result is no longer available. Run the query again.')
    if (this.sessions.get(query.owner) !== stored.session || !stored.session.process.alive) {
      this.runs.delete(query.runId)
      throw new EngineError('unknown-run', 'This result is no longer available. Run the query again.')
    }
    return stored
  }

  /** One page of a stored query, read from the materialized temp table when the session lives. */
  async page(query: PageQuery): Promise<PageData> {
    const stored = this.storedRun(query)
    const at0 = (name: string): number => {
      const at = stored.columns.indexOf(name)
      if (at < 0) throw new EngineError('bad-request', `Cannot sort by unknown column ${name}.`)
      return at
    }
    // The table's first column is our `__dw_row`, so a user column at index `at` is `#(at + 2)`.
    const reference = (_name: string, at: number): string => `#${String(at + 2)}`
    const where = buildFilterClause({
      columns: stored.columns,
      types: stored.types,
      search: query.search,
      filters: query.filters,
      dialect: 'duckdb',
      reference
    })
    const sorts = (query.sort ?? []).map((spec) => `${reference(spec.column, at0(spec.column))} ${spec.direction === 'desc' ? 'DESC' : 'ASC'}`)
    const order = `ORDER BY ${[...sorts, '"__dw_row" ASC'].join(', ')}`
    const expressions = pageProjection(
      stored.columns.map((name, at) => ({ name, type: stored.types[at] })),
      { reference, alias: () => null }
    )
    const pageSql = `SELECT CAST(TO_JSON({${expressions.map((sql, at) => `'c${String(at)}': ${sql}`).join(', ')}}) AS VARCHAR) FROM (SELECT * FROM ${ident(stored.table)} ${where} ${order} LIMIT ${query.limit} OFFSET ${query.offset}) AS "__dw_page"`
    // Without a filter the count is the one already known from the run: skip counting every page.
    const countSql = where === '' ? null : `SELECT CAST(TO_JSON({ '__dw_n': count(*) }) AS VARCHAR) FROM ${ident(stored.table)} ${where}`
    return this.withSession(query.owner, stored.folder, async (session) => {
      // A page is read-only: no transaction wrapper (it measured ~2 ms of overhead per round
      // trip on tiny commands). An error still arrives on stderr and is reported as a failure.
      const answer = await this.command(session, countSql === null ? [pageSql] : [pageSql, countSql], { transaction: false })
      if (answer.error) throw answer.error
      const pageRows: Cell[][] = []
      let counted = 0
      for (const line of answer.lines) {
        const object = jsonObjectOf(line)
        if (object === null) continue
        if ('__dw_n' in object) {
          counted = Number(object.__dw_n ?? 0)
          continue
        }
        const row: Cell[] = []
        for (let at = 0; at < stored.columns.length; at++) row.push(cellOf(object[`c${String(at)}`]))
        pageRows.push(row)
      }
      const allRows: PageData['rows'] = pageRows.map((row, at) => [query.offset + at + 1, ...row])
      const trimmed = trimRowsToBudget(allRows, query.budgetBytes)
      const rowCount = countSql !== null ? counted : stored.rowCount
      return {
        columns: stored.columns,
        types: stored.types,
        rows: trimmed.rows,
        rowCount,
        returned: trimmed.rows.length,
        shortened: trimmed.cut || (trimmed.rows.length < query.limit && query.offset + trimmed.rows.length < rowCount)
      }
    })
  }

  describe(_owner: string, runId: string): Promise<ColumnMeta[]> {
    return Promise.resolve().then(() => {
      const stored = this.runs.get(runId)
      if (!stored) throw new EngineError('unknown-run', 'This result is no longer available. Run the query again.')
      return stored.meta
    })
  }

  async summarize(owner: string, runId: string): Promise<InspectTable> {
    const stored = this.runs.get(runId)
    if (!stored) throw new EngineError('unknown-run', 'This result is no longer available. Run the query again.')
    return this.withSession(owner, stored.folder, async (session) => {
      const result = await this.command(session, [
        `SELECT CAST(TO_JSON("__dw_s") AS VARCHAR) FROM (SUMMARIZE SELECT * EXCLUDE ("__dw_row") FROM ${ident(stored.table)}) AS "__dw_s" LIMIT 5000`
      ])
      if (result.error) throw result.error
      const objects: Record<string, unknown>[] = []
      for (const line of result.lines) {
        const object = jsonObjectOf(line)
        if (object !== null) objects.push(object)
      }
      if (objects.length === 0) return { title: 'Summary Statistics', columns: [], rows: [] }
      const names = Object.keys(objects[0])
      return { title: 'Summary Statistics', columns: names, rows: objects.map((object) => names.map((name) => cellOf(object[name]))) }
    })
  }

  async exportRun(owner: string, runId: string, target: ExportTarget): Promise<{ bytes: number }> {
    const stored = this.runs.get(runId)
    if (!stored) throw new EngineError('unknown-run', 'This result is no longer available. Run the query again.')
    const options = target.format === 'csv' ? ', HEADER true' : ''
    return this.withSession(owner, stored.folder, async (session) => {
      const result = await this.command(session, [
        `COPY (SELECT * EXCLUDE ("__dw_row") FROM ${ident(stored.table)} ORDER BY "__dw_row" ASC) TO ${literal(target.path)} (FORMAT ${target.format}${options})`
      ])
      if (result.error) throw result.error
      return { bytes: statSync(target.path).size }
    })
  }

  async inspect(owner: string, cwd: string, file: string): Promise<{ schema: InspectTable; metadata: InspectTable[] }> {
    return this.withSession(owner, cwd, async (session) => {
      const parseSection = (title: string, lines: string[], limit: number): InspectTable => {
        const objects: Record<string, unknown>[] = []
        const columns: string[] = []
        const seen = new Set<string>()
        for (const raw of lines) {
          const rec = jsonObjectOf(raw)
          if (rec === null) continue
          for (const k of Object.keys(rec)) {
            if (!seen.has(k)) {
              seen.add(k)
              columns.push(k)
            }
          }
          objects.push(rec)
        }
        const rows = objects.slice(0, limit).map((rec) => columns.map((c) => cellOf(rec[c] ?? null)))
        return objects.length > limit ? { title, columns, rows, more: objects.length - limit } : { title, columns, rows }
      }

      // All metadata queries travel in ONE command: each is a TO_JSON row per line, separated by
      // a marker statement that the reader splits on.
      const runBatch = async (specs: Array<{ title: string; sql: string; limit: number }>, prefix: string[] = []): Promise<InspectTable[]> => {
        const statements: string[] = [...prefix]
        const markers: string[] = []
        specs.forEach((spec, idx) => {
          const marker = `__DW_SEC_${idx}_${randomBytes(3).toString('hex')}__`
          markers.push(marker)
          statements.push(`SELECT '${marker}' AS "__dw_mark"`)
          statements.push(`SELECT CAST(TO_JSON("__dw_t") AS VARCHAR) FROM (${spec.sql}) AS "__dw_t" LIMIT ${String(spec.limit + 1)}`)
        })
        const answer = await this.command(session, statements)
        if (answer.error) throw answer.error
        const buckets: string[][] = specs.map(() => [])
        let current = -1
        for (const line of answer.lines) {
          const trimmed = line.trim()
          if (trimmed === '') continue
          const at = markers.indexOf(trimmed)
          if (at >= 0) {
            current = at
            continue
          }
          if (current >= 0) buckets[current].push(line)
        }
        return specs.map((spec, idx) => parseSection(spec.title, buckets[idx] ?? [], spec.limit))
      }

      if (/\.(duckdb|ddb)$/i.test(file)) {
        const attach = `ATTACH ${literal(file)} AS "__dw_inspect_db" (READ_ONLY)`
        const detach = 'DETACH "__dw_inspect_db"'
        try {
          const [schema, tables] = await runBatch(
            [
              {
                title: 'Columns',
                sql: `SELECT table_schema, table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_catalog = '__dw_inspect_db' ORDER BY table_schema, table_name, ordinal_position`,
                limit: 5000
              },
              {
                title: 'Tables',
                sql: `SELECT schema_name, table_name, estimated_size, column_count FROM duckdb_tables() WHERE database_name = '__dw_inspect_db' ORDER BY schema_name, table_name`,
                limit: 500
              }
            ],
            [attach]
          )
          await this.command(session, [detach], { transaction: false }).catch(() => undefined)
          return { schema, metadata: [tables] }
        } catch (error) {
          await this.command(session, [detach], { transaction: false }).catch(() => undefined)
          throw error
        }
      }
      if (!/\.(parquet|parq|pq)$/i.test(file)) {
        const [schema] = await runBatch([{ title: 'Columns', sql: `DESCRIBE SELECT * FROM ${inspectSourceSql(file)}`, limit: 5000 }])
        return { schema, metadata: [] }
      }
      const [schema, fileMeta, rowGroups, kvMeta, physSchema] = await runBatch([
        { title: 'Columns', sql: `DESCRIBE SELECT * FROM ${inspectSourceSql(file)}`, limit: 5000 },
        { title: 'Parquet file', sql: `SELECT * FROM parquet_file_metadata(${literal(file)})`, limit: 20 },
        { title: 'Row groups', sql: `SELECT * FROM parquet_metadata(${literal(file)})`, limit: 200 },
        { title: 'Key-value metadata', sql: `SELECT * FROM parquet_kv_metadata(${literal(file)})`, limit: 50 },
        { title: 'Schema (physical)', sql: `SELECT * FROM parquet_schema(${literal(file)})`, limit: 1000 }
      ])
      return { schema, metadata: [fileMeta, rowGroups, kvMeta, physSchema] }
    })
  }

  async release(owner: string, runId: string): Promise<void> {
    const stored = this.runs.get(runId)
    if (!stored) return
    this.runs.delete(runId)
    const session = this.sessions.get(owner)
    if (session === undefined || session.cwd !== stored.folder || !session.process.alive) return
    await this.withSession(owner, stored.folder, async (active) => {
      await this.command(active, [`DROP TABLE IF EXISTS ${ident(stored.table)}`]).catch(() => undefined)
    }).catch(() => undefined)
  }

  async cancel(owner: string, _runId: string): Promise<void> {
    const session = this.sessions.get(owner)
    if (session === undefined) return
    this.sessions.delete(owner)
    if (session.idleTimer) clearTimeout(session.idleTimer)
    session.process.cancelled = true
    session.process.kill()
  }

  async close(owner: string): Promise<void> {
    const session = this.sessions.get(owner)
    if (session !== undefined) {
      this.sessions.delete(owner)
      if (session.idleTimer) clearTimeout(session.idleTimer)
      session.process.kill()
    }
    for (const [runId, stored] of [...this.runs]) if (stored.owner === owner) this.runs.delete(runId)
  }

  async dispose(): Promise<void> {
    for (const session of [...this.sessions.values()]) {
      if (session.idleTimer) clearTimeout(session.idleTimer)
      session.process.kill()
    }
    this.sessions.clear()
    for (const list of this.standbys.values()) for (const process of list) process.kill()
    this.standbys.clear()
    this.runs.clear()
  }
}
