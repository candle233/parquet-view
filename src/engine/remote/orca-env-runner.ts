// Remote shell runner backed by Orca's already-connected remote environments (`orca terminal ... --environment <env>`).
// Never reads `~/.ssh/config` and requires zero local SSH keys or password configuration: it reuses
// the remote connection Orca has already established, keeps one pooled terminal per environment,
// compresses stdout with gzip+base64, and pages output with line cursors so wide/large results never scroll off.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { EngineError } from '../types'
import { resolveOrcaBin, type SshTarget } from './ssh-discovery'
import type { SshExecOptions, SshExecResult, SshRunner } from './ssh-engine'

export interface OrcaCliExecResult {
  code: number
  out: string
  err: string
}

export type OrcaCliExec = (args: string[], timeoutMs: number) => Promise<OrcaCliExecResult>

export interface OrcaEnvRunnerOptions {
  runCli?: OrcaCliExec
  idleMs?: number
  pollMs?: number
  sleep?: (ms: number) => Promise<void>
  log?: (message: string) => void
}

const DEFAULT_TIMEOUT_MS = 600_000
const DEFAULT_MAX_OUT_BYTES = 4 * 1024 * 1024
const DEFAULT_IDLE_MS = 120_000
const CLI_CALL_TIMEOUT_MS = 25_000
/** Max base64 characters per typed line (keeps every shell line well below the ~4 KiB PTY canonical buffer). */
const ORCA_B64_CHUNK = 1000
const ORCA_INLINE_B64_LIMIT = 1200

const ANSI_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()][A-Z0-9]|[@-Z\\-_])/g

function stripAnsi(line: string): string {
  return line.replace(ANSI_RE, '').replace(/\r/g, '')
}

function defaultOrcaCliExec(args: string[], timeoutMs: number): Promise<OrcaCliExecResult> {
  return new Promise((resolve) => {
    let settled = false
    const done = (result: OrcaCliExecResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const child = spawn(resolveOrcaBin(), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    const timer = setTimeout(() => {
      child.kill()
      done({ code: -1, out, err: err || `orca ${args.slice(0, 2).join(' ')} timed out after ${Math.round(timeoutMs / 1000)} s` })
    }, timeoutMs)
    timer.unref?.()
    child.stdout?.on('data', (chunk: Buffer) => {
      if (out.length < 4 * 1024 * 1024) out += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      if (err.length < 64 * 1024) err += chunk.toString('utf8')
    })
    child.on('error', (error) => done({ code: -1, out, err: error.message }))
    child.on('close', (code) => done({ code: code ?? -1, out, err }))
  })
}

/**
 * Builds shell-agnostic single-line commands (compatible with bash, zsh, sh, dash, fish, tcsh)
 * that decode and execute `shellScript` under POSIX `sh`, then print framed gzip+base64 stdout/stderr.
 * Because the marker is passed as `$2` to `sh -c`, the echoed command line never matches an output marker.
 */
export function buildOrcaScriptCommands(shellScript: string, token: string, marker: string, maxOutBytes: number): string[] {
  const b64 = Buffer.from(shellScript, 'utf8').toString('base64')
  const file = `/tmp/dw_e_${token}`
  // Single-quoted POSIX sh script with zero embedded single quotes so it runs identically from any login shell.
  const runner =
    'f=$1; m=$2; lim=$3; (base64 -d < "$f.b64" > "$f" 2>/dev/null || base64 -D < "$f.b64" > "$f"); sh "$f" > "$f.o" 2> "$f.e"; c=$?; printf "\\n%s-CODE:%s\\n" "$m" "$c"; if command -v gzip >/dev/null 2>&1; then printf "\\n%s-OUTGZ\\n" "$m"; head -c "$lim" "$f.o" | gzip -1 | base64 | tr -d "\\r\\n" | fold -w 300; printf "\\n%s-OUTGZ-END\\n" "$m"; else printf "\\n%s-OUT\\n" "$m"; head -c "$lim" "$f.o" | base64 | tr -d "\\r\\n" | fold -w 300; printf "\\n%s-OUT-END\\n" "$m"; fi; printf "\\n%s-ERR\\n" "$m"; head -c 16384 "$f.e" | base64 | tr -d "\\r\\n" | fold -w 300; printf "\\n%s-ERR-END\\n" "$m"; printf "\\n%s-DONE\\n" "$m"; rm -f "$f" "$f.b64" "$f.o" "$f.e"'
  const runCmd = `sh -c '${runner}' _ ${file} ${marker} ${String(maxOutBytes)}`
  if (b64.length <= ORCA_INLINE_B64_LIMIT) {
    return [`printf '%s' '${b64}' > ${file}.b64; ${runCmd}`]
  }
  const lines: string[] = []
  for (let i = 0; i < b64.length; i += ORCA_B64_CHUNK) {
    const chunk = b64.slice(i, i + ORCA_B64_CHUNK)
    lines.push(`printf '%s' '${chunk}' ${i === 0 ? '>' : '>>'} ${file}.b64`)
  }
  lines.push(runCmd)
  return lines
}

export type ParsedOrcaOutput =
  | { state: 'pending' }
  | { state: 'incomplete' }
  | { state: 'done'; code: number; out: string; err: string }

/** Extracts the framed exit code, stdout (gzip or plain base64), and stderr from terminal output lines. */
export function parseOrcaTerminalOutput(lines: string[], marker: string): ParsedOrcaOutput {
  const clean = lines.map(stripAnsi)
  let doneIdx = -1
  for (let i = clean.length - 1; i >= 0; i--) {
    if (clean[i].trim() === `${marker}-DONE`) {
      doneIdx = i
      break
    }
  }
  if (doneIdx < 0) return { state: 'pending' }

  let codeIdx = -1
  let exitCode = -1
  const codePrefix = `${marker}-CODE:`
  for (let i = doneIdx - 1; i >= 0; i--) {
    const t = clean[i].trim()
    if (t.startsWith(codePrefix)) {
      const parsed = Number(t.slice(codePrefix.length).trim())
      if (Number.isFinite(parsed)) {
        codeIdx = i
        exitCode = parsed
        break
      }
    }
  }
  if (codeIdx < 0) return { state: 'incomplete' }

  const findExact = (label: string, from: number, to: number): number => {
    for (let i = from; i < to; i++) {
      if (clean[i].trim() === label) return i
    }
    return -1
  }

  let outText = ''
  let afterOut = codeIdx + 1
  const outGzStart = findExact(`${marker}-OUTGZ`, codeIdx + 1, doneIdx)
  const outGzEnd = outGzStart >= 0 ? findExact(`${marker}-OUTGZ-END`, outGzStart + 1, doneIdx) : -1
  if (outGzStart >= 0 && outGzEnd > outGzStart) {
    const b64 = clean.slice(outGzStart + 1, outGzEnd).join('').replace(/[^A-Za-z0-9+/=]/g, '')
    const raw = b64.length > 0 ? Buffer.from(b64, 'base64') : Buffer.alloc(0)
    try {
      outText = raw.length > 0 ? gunzipSync(raw).toString('utf8') : ''
    } catch {
      return { state: 'incomplete' }
    }
    afterOut = outGzEnd + 1
  } else {
    const outStart = findExact(`${marker}-OUT`, codeIdx + 1, doneIdx)
    const outEnd = outStart >= 0 ? findExact(`${marker}-OUT-END`, outStart + 1, doneIdx) : -1
    if (outStart < 0 || outEnd <= outStart) return { state: 'incomplete' }
    const b64 = clean.slice(outStart + 1, outEnd).join('').replace(/[^A-Za-z0-9+/=]/g, '')
    outText = b64.length > 0 ? Buffer.from(b64, 'base64').toString('utf8') : ''
    afterOut = outEnd + 1
  }

  let errText = ''
  const errStart = findExact(`${marker}-ERR`, afterOut, doneIdx)
  const errEnd = errStart >= 0 ? findExact(`${marker}-ERR-END`, errStart + 1, doneIdx) : -1
  if (errStart >= 0 && errEnd > errStart) {
    const b64 = clean.slice(errStart + 1, errEnd).join('').replace(/[^A-Za-z0-9+/=]/g, '')
    errText = b64.length > 0 ? Buffer.from(b64, 'base64').toString('utf8') : ''
  }

  return { state: 'done', code: exitCode, out: outText, err: errText }
}

interface OrcaTerminalReadPayload {
  ok?: boolean
  error?: { message?: string }
  result?: {
    terminal?: {
      handle?: string
      status?: string
      tail?: string[]
      truncated?: boolean
      limited?: boolean
      oldestCursor?: number | null
      nextCursor?: number | null
      latestCursor?: number | null
    }
  }
}

interface PooledEnvTerminal {
  env: string
  handle: string
  cursor: number | null
  alive: boolean
  idleTimer: NodeJS.Timeout | null
  queue: Promise<void>
}

function parseJsonSafe<T>(text: string): T | null {
  try {
    return JSON.parse(text) as T
  } catch {
    return null
  }
}

function errorMessageFrom(res: OrcaCliExecResult): string {
  const parsed = parseJsonSafe<{ error?: { message?: string }; message?: string }>(res.out)
  return parsed?.error?.message || parsed?.message || res.err.trim() || res.out.trim() || `exit code ${res.code}`
}

/**
 * Executes POSIX shell scripts on an already-connected Orca remote environment using
 * `orca terminal create/send/read/close --environment <env> --json`.
 */
export class OrcaEnvRunner implements SshRunner {
  private readonly pool = new Map<string, PooledEnvTerminal>()
  private readonly runCli: OrcaCliExec
  private readonly idleMs: number
  private readonly pollMs: number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly log?: (message: string) => void

  constructor(options: OrcaEnvRunnerOptions = {}) {
    this.runCli = options.runCli ?? defaultOrcaCliExec
    this.idleMs = options.idleMs ?? DEFAULT_IDLE_MS
    this.pollMs = options.pollMs ?? 100
    this.sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
    this.log = options.log
  }

  private drop(env: string, session: PooledEnvTerminal): void {
    if (session.idleTimer) clearTimeout(session.idleTimer)
    session.idleTimer = null
    if (this.pool.get(env) === session) this.pool.delete(env)
    if (!session.alive) return
    session.alive = false
    void this.runCli(['terminal', 'close', '--environment', env, '--terminal', session.handle, '--tab', '--json'], 8_000).catch(
      () => undefined
    )
  }

  private touch(env: string, session: PooledEnvTerminal): void {
    if (session.idleTimer) clearTimeout(session.idleTimer)
    session.idleTimer = setTimeout(() => this.drop(env, session), this.idleMs)
    session.idleTimer.unref?.()
  }

  private async openTerminal(env: string, preferredPath: string): Promise<PooledEnvTerminal> {
    const attempts: string[][] = []
    if (preferredPath.startsWith('/')) {
      attempts.push(['terminal', 'create', '--environment', env, '--worktree', `path:${preferredPath}`, '--title', 'Data Workbench', '--json'])
    }
    attempts.push(['terminal', 'create', '--environment', env, '--worktree', 'active', '--title', 'Data Workbench', '--json'])
    attempts.push(['terminal', 'create', '--environment', env, '--title', 'Data Workbench', '--json'])

    let lastError = ''
    for (const args of attempts) {
      const res = await this.runCli(args, CLI_CALL_TIMEOUT_MS)
      const parsed = res.code === 0 ? parseJsonSafe<OrcaTerminalReadPayload>(res.out) : null
      const handle = parsed?.result?.terminal?.handle
      if (res.code === 0 && parsed?.ok !== false && typeof handle === 'string' && handle.trim() !== '') {
        this.log?.(`Orca environment ${env}: opened remote terminal ${handle}`)
        return { env, handle, cursor: null, alive: true, idleTimer: null, queue: Promise.resolve() }
      }
      lastError = errorMessageFrom(res)
    }

    // Last resort: ask the environment for any registered worktree and open the terminal there.
    const wtRes = await this.runCli(['worktree', 'list', '--environment', env, '--json'], CLI_CALL_TIMEOUT_MS)
    const wtParsed = wtRes.code === 0 ? parseJsonSafe<{ result?: { worktrees?: { path?: string }[] } }>(wtRes.out) : null
    const firstPath = wtParsed?.result?.worktrees?.find((w) => typeof w.path === 'string' && w.path.trim() !== '')?.path
    if (firstPath) {
      const res = await this.runCli(
        ['terminal', 'create', '--environment', env, '--worktree', `path:${firstPath}`, '--title', 'Data Workbench', '--json'],
        CLI_CALL_TIMEOUT_MS
      )
      const parsed = res.code === 0 ? parseJsonSafe<OrcaTerminalReadPayload>(res.out) : null
      const handle = parsed?.result?.terminal?.handle
      if (res.code === 0 && parsed?.ok !== false && typeof handle === 'string' && handle.trim() !== '') {
        this.log?.(`Orca environment ${env}: opened remote terminal ${handle} via worktree ${firstPath}`)
        return { env, handle, cursor: null, alive: true, idleTimer: null, queue: Promise.resolve() }
      }
      lastError = errorMessageFrom(res)
    }

    throw new EngineError(
      'engine',
      `Could not open a terminal on Orca remote environment ${env}: ${lastError || 'connection failed'}`,
      'Make sure the server is connected in Orca, or use manual direct connection in the Remote dialog.'
    )
  }

  private async readTerminal(
    env: string,
    handle: string,
    cursor: number | null,
    limit: number
  ): Promise<{
    ok: boolean
    status: string
    tail: string[]
    truncated: boolean
    limited: boolean
    oldestCursor: number | null
    nextCursor: number | null
    latestCursor: number | null
    error?: string
  }> {
    const args = ['terminal', 'read', '--environment', env, '--terminal', handle, '--limit', String(limit), '--json']
    if (cursor !== null) args.splice(6, 0, '--cursor', String(cursor))
    const res = await this.runCli(args, CLI_CALL_TIMEOUT_MS)
    const parsed = res.code === 0 ? parseJsonSafe<OrcaTerminalReadPayload>(res.out) : null
    const term = parsed?.result?.terminal
    if (res.code !== 0 || parsed?.ok === false || !term) {
      return {
        ok: false,
        status: 'unknown',
        tail: [],
        truncated: false,
        limited: false,
        oldestCursor: null,
        nextCursor: null,
        latestCursor: null,
        error: errorMessageFrom(res)
      }
    }
    return {
      ok: true,
      status: term.status ?? 'running',
      tail: Array.isArray(term.tail) ? term.tail : [],
      truncated: term.truncated === true,
      limited: term.limited === true,
      oldestCursor: typeof term.oldestCursor === 'number' ? term.oldestCursor : null,
      nextCursor: typeof term.nextCursor === 'number' ? term.nextCursor : null,
      latestCursor: typeof term.latestCursor === 'number' ? term.latestCursor : null
    }
  }

  private async runOnSession(
    session: PooledEnvTerminal,
    shellScript: string,
    options: SshExecOptions
  ): Promise<{ result?: SshExecResult; retry?: boolean }> {
    const env = session.env
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const maxOutBytes = options.maxOutBytes ?? DEFAULT_MAX_OUT_BYTES
    const deadline = Date.now() + timeoutMs

    if (options.signal?.aborted) throw new EngineError('cancelled', 'Query cancelled.')

    // Establish initial cursor on a freshly opened terminal so MOTD/prompt history is skipped cleanly.
    if (session.cursor === null) {
      const probe = await this.readTerminal(env, session.handle, null, 50)
      if (!probe.ok || probe.status === 'exited') return { retry: true }
      session.cursor = probe.nextCursor ?? probe.latestCursor ?? null
    }

    const token = randomBytes(6).toString('hex')
    const marker = `DWEP${token}`
    const commands = buildOrcaScriptCommands(shellScript, token, marker, maxOutBytes)

    for (const line of commands) {
      if (options.signal?.aborted) {
        this.drop(env, session)
        throw new EngineError('cancelled', 'Query cancelled.')
      }
      const sendRes = await this.runCli(
        ['terminal', 'send', '--environment', env, '--terminal', session.handle, '--text', line, '--enter', '--json'],
        CLI_CALL_TIMEOUT_MS
      )
      const parsed = sendRes.code === 0 ? parseJsonSafe<{ ok?: boolean }>(sendRes.out) : null
      if (sendRes.code !== 0 || parsed?.ok === false) {
        return { retry: true }
      }
    }

    const accumulated: string[] = []
    let delayMs = this.pollMs
    for (;;) {
      if (options.signal?.aborted) {
        this.drop(env, session)
        throw new EngineError('cancelled', 'Query cancelled.')
      }
      if (Date.now() > deadline) {
        this.drop(env, session)
        throw new EngineError('timeout', `Orca remote command on ${env} did not finish within ${Math.round(timeoutMs / 1000)} s.`)
      }

      const useCursor = session.cursor !== null
      const read = await this.readTerminal(env, session.handle, session.cursor, useCursor ? 1000 : 2000)
      if (!read.ok) {
        return { retry: true }
      }
      if (read.status === 'exited') {
        const linesToCheck = useCursor ? [...accumulated, ...read.tail] : read.tail
        const parsedFinal = parseOrcaTerminalOutput(linesToCheck, marker)
        if (parsedFinal.state === 'done') {
          this.drop(env, session)
          return { result: { code: parsedFinal.code, out: parsedFinal.out, err: parsedFinal.err } }
        }
        return { retry: true }
      }

      if (useCursor) {
        if (read.tail.length > 0) accumulated.push(...read.tail)
        if (read.nextCursor !== null) session.cursor = read.nextCursor
      }

      const linesToParse = useCursor ? accumulated : read.tail
      const parsed = parseOrcaTerminalOutput(linesToParse, marker)
      if (parsed.state === 'done') {
        this.touch(env, session)
        return { result: { code: parsed.code, out: parsed.out, err: parsed.err } }
      }
      if (parsed.state === 'incomplete') {
        this.drop(env, session)
        throw new EngineError('engine', `Remote terminal output on ${env} scrolled past the buffer before it could be decoded.`)
      }

      // When cursor-based paging reports more buffered lines immediately available, keep draining without sleeping.
      if (useCursor && read.limited && read.nextCursor !== null && read.nextCursor !== read.latestCursor) {
        continue
      }
      if (useCursor && read.truncated && read.oldestCursor !== null && session.cursor !== null && session.cursor < read.oldestCursor) {
        session.cursor = read.oldestCursor
        continue
      }

      await this.sleep(delayMs)
      if (delayMs < 250) delayMs = Math.min(250, delayMs + 30)
    }
  }

  exec(target: SshTarget, shellScript: string, options: SshExecOptions = {}): Promise<SshExecResult> {
    const env = (target.environment || target.host).trim()
    if (!env) {
      return Promise.reject(new EngineError('engine', 'Missing Orca environment selector for remote execution.'))
    }

    const executeAttempt = async (allowRetry: boolean): Promise<SshExecResult> => {
      let session = this.pool.get(env)
      if (!session || !session.alive) {
        session = await this.openTerminal(env, target.path)
        this.pool.set(env, session)
      }
      const active = session
      const run = async (): Promise<SshExecResult> => {
        if (!active.alive) {
          if (allowRetry) return executeAttempt(false)
          throw new EngineError('engine', `Orca remote terminal on ${env} closed unexpectedly.`)
        }
        const outcome = await this.runOnSession(active, shellScript, options)
        if (outcome.result) return outcome.result
        this.drop(env, active)
        if (allowRetry) return executeAttempt(false)
        throw new EngineError('engine', `Orca remote terminal on ${env} closed before finishing the command.`)
      }
      const next = active.queue.then(run, run)
      active.queue = next.then(
        () => undefined,
        () => undefined
      )
      return next
    }

    return executeAttempt(true)
  }

  dispose(): void {
    for (const [env, session] of [...this.pool.entries()]) this.drop(env, session)
  }
}
