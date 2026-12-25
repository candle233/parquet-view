// Direct remote query engine: executes DuckDB (Parquet/CSV/JSON/Avro/DuckDB) and read-only
// SQLite (via remote python3 stdlib sqlite3) directly on a remote server — either through
// Orca's already-connected remote environment (`orca terminal --environment <env>`) or via
// direct OpenSSH (`ssh -F none`, never reading ~/.ssh/config).
//
// Zero full-file downloads: only metadata (DESCRIBE / parquet_metadata / sqlite_master) and the
// requested page (LIMIT N OFFSET M) travel back over stdout.
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import type { Cell } from '../../protocol'
import { cellOf, countRow, describeRow, inspectSourceSql, pageRow, parseRows, ROWS_MODE, rowObjectOf, trimRowsToBudget } from '../cli/engine'
import { buildFilterClause } from '../filters'
import { applyLimitSql, parseSqliteDirective, planStatements } from '../statements'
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
import { remoteListingCommand, parseRemoteListing } from './files'
import { validateRemoteExportPath } from './engine'
import { chooseEnginePath, engineProbeScript, whereItLooked } from './find-engine'
import { OrcaEnvRunner } from './orca-env-runner'
import { quoteForShell } from './shell'
import { validateSshTarget, type SshTarget } from './ssh-discovery'

export interface SshExecResult {
  code: number
  out: string
  err: string
  truncatedOut?: boolean
}

export interface SshExecOptions {
  timeoutMs?: number
  maxOutBytes?: number
  signal?: AbortSignal
}

export interface SshRunner {
  exec(target: SshTarget, shellScript: string, options?: SshExecOptions): Promise<SshExecResult>
  dispose?(): void
}

export const SSH_TIMEOUT_MS = 600_000
/** Dedicated timeout for SSH directory listing so unreachable hosts or huge trees fail fast. */
export const SSH_LIST_TIMEOUT_MS = 25_000
/** Cap raw stdout from any single SSH command so a runaway query can never OOM the worker. */
const DEFAULT_MAX_SSH_OUT_BYTES = 4 * 1024 * 1024
/** Idle lifetime for a reused persistent SSH shell before closing cleanly. */
const SSH_POOL_IDLE_MS = 120_000

interface PersistentShell {
  child: ChildProcess
  buffer: string
  stderr: string
  alive: boolean
  idleTimer: NodeJS.Timeout | null
  queue: Promise<void>
  onLine: ((line: string) => void) | null
  onClose: ((reason: string) => void) | null
}

/** Builds direct OpenSSH CLI args with `-F none` so OpenSSH never reads `~/.ssh/config`. */
export function buildDirectSshArgs(target: SshTarget): string[] {
  const problem = validateSshTarget(target)
  if (problem !== null) throw new EngineError('bad-request', problem)
  const dest = target.user && !target.host.includes('@') ? `${target.user}@${target.host}` : target.host
  const identity = target.identityFile?.trim()
  return [
    '-F',
    'none',
    '-C',
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=10',
    '-o',
    'StrictHostKeyChecking=accept-new',
    '-o',
    'ClearAllForwardings=yes',
    '-o',
    'ServerAliveInterval=30',
    // Explicitly neutralise config that could run local code, even if the host or key path were
    // ever crafted: OpenSSH reads a destination starting with `-` as an option.
    '-o',
    'ProxyCommand=none',
    '-o',
    'PermitLocalCommand=no',
    '-T',
    ...(identity ? ['-i', identity, '-o', 'IdentitiesOnly=yes'] : []),
    ...(target.port ? ['-p', String(target.port)] : []),
    dest,
    'sh',
    '-s'
  ]
}

/**
 * Direct OpenSSH runner (`ssh -F none`, never reading ~/.ssh/config).
 * Reuses one persistent `ssh -F none -T sh -s` session per host/key so subsequent list/query/page/inspect
 * calls execute in milliseconds without paying a full SSH handshake on every request.
 */
export class OpenSshRunner implements SshRunner {
  private readonly pool = new Map<string, PersistentShell>()

  constructor(private readonly sshBin = 'ssh') {}

  private keyOf(target: SshTarget): string {
    return `${target.user ?? ''}@${target.host}:${target.port ?? 22}:${target.identityFile ?? ''}`
  }

  private drop(key: string, shell: PersistentShell): void {
    if (shell.idleTimer) clearTimeout(shell.idleTimer)
    shell.idleTimer = null
    if (this.pool.get(key) === shell) this.pool.delete(key)
    if (shell.alive) {
      shell.alive = false
      shell.child.kill()
    }
  }

  private touch(key: string, shell: PersistentShell): void {
    if (shell.idleTimer) clearTimeout(shell.idleTimer)
    shell.idleTimer = setTimeout(() => this.drop(key, shell), SSH_POOL_IDLE_MS)
    shell.idleTimer.unref?.()
  }

  private acquire(key: string, target: SshTarget): PersistentShell {
    const existing = this.pool.get(key)
    if (existing && existing.alive) return existing
    const args = buildDirectSshArgs(target)
    const child: ChildProcess = spawn(this.sshBin, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    const shell: PersistentShell = {
      child,
      buffer: '',
      stderr: '',
      alive: true,
      idleTimer: null,
      queue: Promise.resolve(),
      onLine: null,
      onClose: null
    }
    child.stdout?.on('data', (chunk: Buffer) => {
      shell.buffer += chunk.toString('utf8')
      let nl = shell.buffer.indexOf('\n')
      while (nl >= 0) {
        const line = shell.buffer.slice(0, nl).replace(/\r$/, '')
        shell.buffer = shell.buffer.slice(nl + 1)
        shell.onLine?.(line)
        nl = shell.buffer.indexOf('\n')
      }
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      shell.stderr = `${shell.stderr}${chunk.toString('utf8')}`.slice(-4096)
    })
    child.stdin?.on('error', () => undefined)
    child.on('error', (error) => {
      shell.alive = false
      if (this.pool.get(key) === shell) this.pool.delete(key)
      shell.onClose?.(`Could not start ssh for ${target.host}: ${error.message}`)
    })
    child.on('close', (code) => {
      shell.alive = false
      if (shell.idleTimer) clearTimeout(shell.idleTimer)
      if (this.pool.get(key) === shell) this.pool.delete(key)
      const detail = shell.stderr.trim().split('\n').slice(-4).join('\n')
      shell.onClose?.(detail || `SSH session to ${target.host} closed unexpectedly (exit code ${String(code)}).`)
    })
    this.pool.set(key, shell)
    this.touch(key, shell)
    return shell
  }

  exec(target: SshTarget, shellScript: string, options: SshExecOptions = {}): Promise<SshExecResult> {
    const key = this.keyOf(target)
    const shell = this.acquire(key, target)
    const run = (): Promise<SshExecResult> =>
      new Promise((resolve, reject) => {
        if (!shell.alive) {
          // Shell died while waiting in queue; retry once on a fresh connection.
          this.exec(target, shellScript, options).then(resolve, reject)
          return
        }
        const timeoutMs = options.timeoutMs ?? SSH_TIMEOUT_MS
        const maxOutBytes = options.maxOutBytes ?? DEFAULT_MAX_SSH_OUT_BYTES
        const token = randomBytes(8).toString('hex')
        const outPrefix = `__DWSSH_${token}_OUT:`
        const outGzPrefix = `__DWSSH_${token}_OUTGZ:`
        const errPrefix = `__DWSSH_${token}_ERR:`
        const endPrefix = `__DWSSH_${token}_END:`
        const scriptB64 = Buffer.from(shellScript, 'utf8').toString('base64')

        let outText = ''
        let errText = ''
        let settled = false

        const cleanup = (): void => {
          clearTimeout(timer)
          options.signal?.removeEventListener('abort', onAbort)
          shell.onLine = null
          shell.onClose = null
        }

        const onAbort = (): void => {
          if (settled) return
          settled = true
          cleanup()
          this.drop(key, shell)
          reject(new EngineError('cancelled', 'Query cancelled.'))
        }
        if (options.signal?.aborted) {
          onAbort()
          return
        }
        options.signal?.addEventListener('abort', onAbort, { once: true })

        const timer = setTimeout(() => {
          if (settled) return
          settled = true
          cleanup()
          this.drop(key, shell)
          reject(new EngineError('timeout', `SSH command on ${target.host} did not finish within ${Math.round(timeoutMs / 1000)} s.`))
        }, timeoutMs)
        timer.unref?.()

        shell.onClose = (reason) => {
          if (settled) return
          settled = true
          cleanup()
          reject(new EngineError('engine', reason))
        }

        shell.onLine = (line) => {
          if (settled) return
          if (line.startsWith(outGzPrefix)) {
            const raw = Buffer.from(line.slice(outGzPrefix.length), 'base64')
            outText = raw.length > 0 ? gunzipSync(raw).toString('utf8') : ''
            return
          }
          if (line.startsWith(outPrefix)) {
            outText = Buffer.from(line.slice(outPrefix.length), 'base64').toString('utf8')
            return
          }
          if (line.startsWith(errPrefix)) {
            errText = Buffer.from(line.slice(errPrefix.length), 'base64').toString('utf8')
            return
          }
          if (line.startsWith(endPrefix)) {
            settled = true
            cleanup()
            this.touch(key, shell)
            const code = Number(line.slice(endPrefix.length).trim())
            resolve({ code: Number.isFinite(code) ? code : -1, out: outText, err: errText })
          }
        }

        const frame = [
          `_dw_f="/tmp/dw_s_${token}.sh"; _dw_o="/tmp/dw_s_${token}.out"; _dw_e="/tmp/dw_s_${token}.err"`,
          `printf '%s' ${quoteForShell(scriptB64)} > "$_dw_f.b64" && (base64 -d < "$_dw_f.b64" > "$_dw_f" 2>/dev/null || base64 -D < "$_dw_f.b64" > "$_dw_f")`,
          `sh "$_dw_f" > "$_dw_o" 2> "$_dw_e"`,
          `_dw_c=$?`,
          `if command -v gzip >/dev/null 2>&1; then printf '${outGzPrefix}'; head -c ${maxOutBytes} "$_dw_o" | gzip -1 | base64 | tr -d '\\r\\n'; printf '\\n'; else printf '${outPrefix}'; head -c ${maxOutBytes} "$_dw_o" | base64 | tr -d '\\r\\n'; printf '\\n'; fi`,
          `printf '${errPrefix}'; head -c 16384 "$_dw_e" | base64 | tr -d '\\r\\n'; printf '\\n'`,
          `printf '${endPrefix}%s\\n' "$_dw_c"`,
          `rm -f "$_dw_f" "$_dw_f.b64" "$_dw_o" "$_dw_e"`
        ].join('\n')
        shell.child.stdin?.write(`${frame}\n`)
      })

    const next = shell.queue.then(run, run)
    shell.queue = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  dispose(): void {
    for (const [key, shell] of [...this.pool.entries()]) this.drop(key, shell)
  }
}

/** Routes remote execution to Orca's connected environment (`orca-env`) or direct `ssh -F none` (`ssh`). */
export class RemoteTransportRunner implements SshRunner {
  private readonly ssh: SshRunner
  private readonly orcaEnv: SshRunner

  constructor(options: { ssh?: SshRunner; orcaEnv?: SshRunner; log?: (message: string) => void } = {}) {
    this.ssh = options.ssh ?? new OpenSshRunner()
    this.orcaEnv = options.orcaEnv ?? new OrcaEnvRunner({ log: options.log })
  }

  exec(target: SshTarget, shellScript: string, options?: SshExecOptions): Promise<SshExecResult> {
    if (target.transport === 'orca-env') {
      return this.orcaEnv.exec(target, shellScript, options)
    }
    return this.ssh.exec(target, shellScript, options)
  }

  dispose(): void {
    this.ssh.dispose?.()
    this.orcaEnv.dispose?.()
  }
}

const literal = (text: string): string => `'${text.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`

/** Resolves `~` or `~/...` cleanly on the remote POSIX shell without quoting away `$HOME`. */
export function remoteCdExpr(dir: string): string {
  const trimmed = dir.trim()
  if (trimmed === '' || trimmed === '~') return '"$HOME"'
  if (trimmed.startsWith('~/')) return `"$HOME"/${quoteForShell(trimmed.slice(2))}`
  return quoteForShell(trimmed)
}

/** Remote Python 3 read-only SQLite helper (zero third-party packages; runs in-place on SSH host). */
const REMOTE_SQLITE_PY = [
  'import json, os, sqlite3, sys',
  'req = json.loads(sys.stdin.read())',
  'op = req["op"]',
  'db_path = req["db"]',
  'if not os.path.isabs(db_path): db_path = os.path.abspath(db_path)',
  'if not os.path.exists(db_path):',
  '  sys.stderr.write(f"SQLite file not found: {db_path}\\n"); sys.exit(2)',
  'uri = "file:" + db_path.replace("?", "%3f").replace("#", "%23") + "?mode=ro"',
  'conn = sqlite3.connect(uri, uri=True)',
  'MAX_PRAGMA_ROWS = 5000',
  'def cell(v):',
  '  if v is None or isinstance(v, (bool, str)): return v',
  '  if isinstance(v, int): return str(v) if abs(v) > 9007199254740991 else v',
  '  if isinstance(v, float): return v if (v == v and abs(v) != float("inf")) else str(v)',
  '  if isinstance(v, (bytes, bytearray)):',
  '    h = bytes(v[:64]).hex().upper()',
  '    return ("0x" + h + ("" if len(v) <= 64 else "…")) + f" ({len(v)} bytes)"',
  '  return str(v)',
  'def fetch_limited(cur, q, limit):',
  '  rows = cur.fetchmany(limit + 1)',
  '  return rows[:limit], len(rows) > limit',
  'try:',
  '  cur = conn.cursor()',
  '  if op == "inspect":',
  '    objs = cur.execute("SELECT name, type, tbl_name, sql FROM sqlite_master WHERE type IN (\'table\',\'view\') AND name NOT LIKE \'sqlite_%\' ORDER BY type, name LIMIT 500").fetchall()',
  '    schema_rows = []',
  '    for o in objs[:200]:',
  '      t = o[0]; qt = \'"\' + t.replace(\'"\', \'""\') + \'"\'',
  '      try:',
  '        for c in cur.execute(f"PRAGMA table_info({qt})").fetchmany(500):',
  '          schema_rows.append([t, c[1], c[2] or "ANY", "NO" if c[3] else "YES", "PK" if c[5] else None, cell(c[4])])',
  '      except Exception: pass',
  '    def pv(p):',
  '      r = cur.execute(p).fetchone(); return cell(r[0]) if r else None',
  '    pc = pv("PRAGMA page_count") or 0; ps = pv("PRAGMA page_size") or 0',
  '    print(json.dumps({"schema":{"title":"Columns","columns":["table_name","column_name","data_type","nullable","key","default_value"],"rows":schema_rows},"metadata":[{"title":"Tables & Views","columns":["name","type","tbl_name","sql"],"rows":[[cell(x) for x in o] for o in objs]},{"title":"SQLite Info","columns":["property","value"],"rows":[["page_count",pc],["page_size",ps],["database_bytes",int(pc)*int(ps)],["encoding",pv("PRAGMA encoding")],["journal_mode",pv("PRAGMA journal_mode")]]}]}))',
  '  elif op == "run":',
  '    q = req["query"]; probe = req["probe"]; is_pragma = req.get("isPragma", False)',
  '    sample_sql = q if is_pragma else f"SELECT * FROM ({q}) AS __dw_s LIMIT 1"',
  '    cur.execute(sample_sql)',
  '    cols = [d[0] for d in (cur.description or [])]',
  '    first = cur.fetchone()',
  '    types = ["ANY" if first is None or first[i] is None else ("INTEGER" if isinstance(first[i], int) else ("REAL" if isinstance(first[i], float) else ("BLOB" if isinstance(first[i], (bytes,bytearray)) else "TEXT"))) for i in range(len(cols))]',
  '    if is_pragma:',
  '      cur.execute(q)',
  '      rows, more = fetch_limited(cur, q, MAX_PRAGMA_ROWS)',
  '      cnt = len(rows) + (MAX_PRAGMA_ROWS if more else 0)',
  '    else:',
  '      cnt = int(cur.execute(f"SELECT COUNT(*) FROM ({probe}) AS __dw_c").fetchone()[0])',
  '    print(json.dumps({"columns":cols,"types":types,"count":cnt}))',
  '  elif op == "page":',
  '    q = req["query"]; where = req.get("where",""); order = req.get("order",""); lim = int(req["limit"]); off = int(req["offset"]); is_pragma = req.get("isPragma", False)',
  '    if is_pragma:',
  '      cur.execute(q)',
  '      all_rows, more = fetch_limited(cur, q, MAX_PRAGMA_ROWS)',
  '      rows = [[off + i + 1] + [cell(v) for v in r] for i, r in enumerate(all_rows[off:off+lim])]',
  '      print(json.dumps({"rows":rows,"count":len(all_rows) + (MAX_PRAGMA_ROWS if more else 0)}))',
  '    else:',
  '      cnt = int(cur.execute(f"SELECT COUNT(*) FROM ({q}) AS __dw_src {where}").fetchone()[0]) if where else req["storedCount"]',
  '      raw = cur.execute(f"SELECT * FROM ({q}) AS __dw_src {where} {order} LIMIT {lim} OFFSET {off}").fetchall()',
  '      rows = [[off + i + 1] + [cell(v) for v in r] for i, r in enumerate(raw)]',
  '      print(json.dumps({"rows":rows,"count":cnt}))',
  '  elif op == "summarize":',
  '    q = req["query"]; cols = req["columns"]; types = req["types"]',
  '    rows = []',
  '    for i, c in enumerate(cols):',
  '      qc = \'"\' + c.replace(\'"\', \'""\') + \'"\'',
  '      r = cur.execute(f"SELECT COUNT(*), COUNT({qc}), COUNT(DISTINCT {qc}), MIN({qc}), MAX({qc}), AVG(CASE WHEN typeof({qc}) IN (\'integer\',\'real\') THEN {qc} END) FROM ({q}) AS __dw_sum").fetchone()',
  '      tot = int(r[0] or 0); nn = int(r[1] or 0)',
  '      pct = f"{((tot-nn)/tot*100):.2f}%" if tot > 0 else "0.00%"',
  '      rows.append([c, types[i], cell(r[3]), cell(r[4]), cell(r[2]), None if r[5] is None else round(float(r[5]), 4), tot, pct])',
  '    print(json.dumps({"title":"Summary Statistics","columns":["column_name","column_type","min","max","approx_unique","avg","count","null_percentage"],"rows":rows}))',
  '  elif op == "export":',
  '    import csv',
  '    q = req["query"]; out_path = req["outPath"]; fmt = req["format"]; cols = req["columns"]',
  '    os.makedirs(os.path.dirname(out_path) or ".", exist_ok=True)',
  '    off = 0; bs = 500',
  '    with open(out_path, "w", encoding="utf-8", newline="") as fh:',
  '      w = csv.writer(fh) if fmt == "csv" else None',
  '      if w: w.writerow(cols)',
  '      while True:',
  '        batch = cur.execute(f"SELECT * FROM ({q}) AS __dw_exp LIMIT {bs} OFFSET {off}").fetchall()',
  '        if not batch: break',
  '        for r in batch:',
  '          vals = [cell(v) for v in r]',
  '          if w: w.writerow(["" if v is None else v for v in vals])',
  '          else: fh.write(json.dumps(dict(zip(cols, vals)), ensure_ascii=False) + "\\n")',
  '        off += len(batch)',
  '        if len(batch) < bs: break',
  '    print(json.dumps({"bytes": os.path.getsize(out_path)}))',
  'finally:',
  '  conn.close()'
].join('\n')

interface StoredDuckRun {
  kind: 'duckdb'
  prefix: string
  query: string
  columns: string[]
  types: string[]
  meta: ColumnMeta[]
  rowCount: number
}

interface StoredSqliteRemoteRun {
  kind: 'sqlite'
  dbFile: string
  query: string
  isPragma: boolean
  columns: string[]
  types: string[]
  meta: ColumnMeta[]
  rowCount: number
}

type StoredRun = StoredDuckRun | StoredSqliteRemoteRun

export interface SshEngineOptions {
  target: SshTarget
  /** Optional explicit DuckDB path on the remote host; empty auto-probes. */
  engine?: string
  timeoutMs?: number
  runner?: SshRunner
  log?: (message: string) => void
}

/** Direct SSH remote engine: runs DuckDB and read-only SQLite queries on the remote host with LIMIT/OFFSET paging. */
export class SshEngine implements SqlEngine {
  readonly name = 'ssh'
  readonly target: SshTarget
  private readonly explicitEngine: string
  private readonly timeoutMs: number
  private readonly runner: SshRunner
  private readonly ownsRunner: boolean
  private readonly log?: (message: string) => void
  private readonly runs = new Map<string, StoredRun>()
  private readonly owners = new Map<string, Set<string>>()
  private readonly controllers = new Map<string, AbortController>()
  private foundDuckdb: string | null = null

  constructor(options: SshEngineOptions) {
    this.target = options.target
    const problem = validateSshTarget(options.target)
    if (problem !== null) throw new EngineError('bad-request', problem)
    this.explicitEngine = (options.engine ?? options.target.engine ?? '').trim()
    this.timeoutMs = options.timeoutMs ?? SSH_TIMEOUT_MS
    this.ownsRunner = options.runner === undefined
    this.runner = options.runner ?? new RemoteTransportRunner({ log: options.log })
    this.log = options.log
  }

  warm(): Promise<void> {
    return Promise.resolve()
  }

  private trackOwner(owner: string, runId: string): void {
    let set = this.owners.get(owner)
    if (!set) this.owners.set(owner, (set = new Set()))
    set.add(runId)
  }

  private async runShell(owner: string, shellScript: string, timeoutMs = this.timeoutMs): Promise<SshExecResult> {
    const controller = new AbortController()
    this.controllers.set(owner, controller)
    try {
      return await this.runner.exec(this.target, shellScript, { timeoutMs, signal: controller.signal })
    } finally {
      if (this.controllers.get(owner) === controller) this.controllers.delete(owner)
    }
  }

  private async resolveDuckdb(owner: string): Promise<string> {
    if (this.explicitEngine !== '') return this.explicitEngine
    if (this.foundDuckdb !== null) return this.foundDuckdb
    const res = await this.runShell(owner, engineProbeScript())
    const found = chooseEnginePath(res.out)
    if (!found) {
      const label = this.target.environment ?? this.target.host
      throw new EngineError(
        'engine',
        `Could not find a duckdb executable on remote server ${label}.`,
        `Install the DuckDB CLI on that server, or enter its absolute path via Engine / Settings. Searched: ${whereItLooked()}.`
      )
    }
    this.foundDuckdb = found
    this.log?.(`Remote ${this.target.environment ?? this.target.host}: using DuckDB at ${found}`)
    return found
  }

  /** Runs a DuckDB SQL script on the remote host via a temporary file cleaned up on exit. */
  private async askDuck(owner: string, cwd: string, sqlScript: string): Promise<string> {
    const duckdb = await this.resolveDuckdb(owner)
    const token = randomBytes(6).toString('hex')
    const b64 = Buffer.from(sqlScript, 'utf8').toString('base64')
    const shell = [
      `cd ${remoteCdExpr(cwd)} || exit 1`,
      `f="/tmp/dw_ssh_${token}.sql"`,
      `trap 'rm -f "$f"' EXIT`,
      `_b64="base64 -d"; base64 -d </dev/null >/dev/null 2>&1 || _b64="base64 -D"`,
      `printf '%s' ${quoteForShell(b64)} | $_b64 > "$f"`,
      `${quoteForShell(duckdb)} -batch -f "$f"`
    ].join('\n')
    const res = await this.runShell(owner, shell)
    if (res.code !== 0) {
      const msg = res.err.trim().split('\n').slice(-8).join('\n') || res.out.trim() || `Remote DuckDB exited with code ${res.code}.`
      throw new EngineError(/out of memory/i.test(msg) ? 'memory' : /permission denied|could not resolve|connection refused|timed out/i.test(msg) ? 'engine' : 'sql', msg)
    }
    return res.out
  }

  /** Runs a read-only SQLite operation on the remote host via python3's built-in sqlite3 module. */
  private async askRemoteSqlite<T>(owner: string, cwd: string, payload: Record<string, unknown>): Promise<T> {
    const pyB64 = Buffer.from(REMOTE_SQLITE_PY, 'utf8').toString('base64')
    const reqB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')
    const token = randomBytes(6).toString('hex')
    const shell = [
      `cd ${remoteCdExpr(cwd)} || exit 1`,
      `py=$(command -v python3 || command -v python || true)`,
      `if [ -z "$py" ]; then printf '%s\\n' 'python3 is required on this remote host to query SQLite files' >&2; exit 127; fi`,
      `s="/tmp/dw_sq_${token}.py"`,
      `trap 'rm -f "$s"' EXIT`,
      `_b64="base64 -d"; base64 -d </dev/null >/dev/null 2>&1 || _b64="base64 -D"`,
      `printf '%s' ${quoteForShell(pyB64)} | $_b64 > "$s"`,
      `printf '%s' ${quoteForShell(reqB64)} | $_b64 | "$py" "$s"`
    ].join('\n')
    const res = await this.runShell(owner, shell)
    if (res.code !== 0) {
      const msg = res.err.trim().split('\n').slice(-8).join('\n') || res.out.trim() || `Remote SQLite helper exited with code ${res.code}.`
      throw new EngineError(res.code === 127 ? 'engine' : 'sql', msg)
    }
    try {
      return JSON.parse(res.out.trim()) as T
    } catch {
      throw new EngineError('engine', `Unexpected response from remote SQLite helper on ${this.target.host}.`)
    }
  }

  /** Lists data files in the remote directory without downloading file contents. */
  async list(owner: string, cwd: string): Promise<{ files: { path: string; size: number }[]; truncated: boolean }> {
    const maxFiles = 500
    const shell = `cd ${remoteCdExpr(cwd)} || exit 1\n${remoteListingCommand({ maxFiles, maxDepth: 8, maxEntries: 15_000, timeBudgetSec: 3 })}`
    const res = await this.runShell(owner, shell, Math.min(this.timeoutMs, SSH_LIST_TIMEOUT_MS))
    if (res.code !== 0) {
      const msg = res.err.trim().split('\n').slice(-5).join('\n') || `Could not list ${cwd} on ${this.target.host}.`
      throw new EngineError('engine', msg)
    }
    return parseRemoteListing(res.out, maxFiles)
  }

  async run(spec: RunSpec): Promise<RunOutcome> {
    const started = Date.now()
    const sqliteDirective = parseSqliteDirective(spec.sql)
    if (sqliteDirective) {
      return this.runRemoteSqlite(spec, sqliteDirective.file, sqliteDirective.sql, started)
    }

    const plan = planStatements(spec.sql, { autoLimit: spec.autoLimit, safetyLimit: spec.safetyLimit, offset: spec.offset })
    if (plan.empty) throw new EngineError('bad-request', 'Nothing to run: type a SQL statement first.')
    const prefix = [...plan.pre.map((statement) => `${statement};`), `SET TimeZone = ${literal(spec.timeZone)};`].join('\n')
    if (plan.finalKind === 'exec') {
      await this.askDuck(spec.owner, spec.cwd, `${prefix}\n${plan.sql};`)
      return { rowCount: 0, columnCount: 0, columns: [], types: [], statements: 'executed', truncated: false, limitKind: 'none', elapsedMs: Date.now() - started }
    }
    // Shape and count travel as ONE script: every command costs a full round trip (measured
    // ~350 ms on a LAN SSH host), so asking for both together halves the wait.
    const countTarget = plan.limited ? plan.probeSql : plan.sql
    const SEP = '__DW_RUN_SEP__'
    const combined = await this.askDuck(
      spec.owner,
      spec.cwd,
      `${prefix}\n${ROWS_MODE}\n${describeRow(plan.sql)};\nSELECT '${SEP}';\n${countRow(countTarget)};`
    )
    const splitAt = combined.indexOf(SEP)
    const descPart = splitAt >= 0 ? combined.slice(0, splitAt) : combined
    const countPart = splitAt >= 0 ? combined.slice(splitAt + SEP.length) : ''
    const described = parseRows(descPart)
    if (described.length === 0) throw new EngineError('sql', 'The query returned no columns.')
    const meta: ColumnMeta[] = described.map(({ row }) => {
      const nullable = row[2] === null || row[2] === undefined ? undefined : String(row[2])
      const key = row[3] === null || row[3] === undefined || String(row[3]) === '' ? undefined : String(row[3])
      const defaultValue = row[4] === null || row[4] === undefined || String(row[4]) === '' ? undefined : String(row[4])
      return {
        name: String(row[0] ?? ''),
        type: String(row[1] ?? 'VARCHAR'),
        ...(nullable ? { nullable } : {}),
        ...(key ? { key } : {}),
        ...(defaultValue !== undefined ? { defaultValue } : {})
      }
    })
    const columns = meta.map((c) => c.name)
    const types = meta.map((c) => c.type)
    const counted = parseRows(countPart)
    const rawCount = Number(counted[0]?.row[0] ?? 0)
    const truncated = plan.limited && plan.appliedLimit !== undefined && rawCount > plan.appliedLimit
    const rowCount = truncated && plan.appliedLimit !== undefined ? plan.appliedLimit : rawCount

    this.runs.set(spec.runId, { kind: 'duckdb', prefix, query: plan.sql, columns, types, meta, rowCount })
    this.trackOwner(spec.owner, spec.runId)
    return {
      rowCount,
      columnCount: columns.length,
      columns,
      types,
      statements: 'captured',
      truncated,
      ...(plan.appliedLimit !== undefined ? { appliedLimit: plan.appliedLimit } : {}),
      ...(plan.appliedOffset !== undefined ? { appliedOffset: plan.appliedOffset } : {}),
      limitKind: plan.limitKind,
      elapsedMs: Date.now() - started
    }
  }

  private async runRemoteSqlite(spec: RunSpec, dbFile: string, bodySql: string, started: number): Promise<RunOutcome> {
    const plan = planStatements(bodySql, { autoLimit: spec.autoLimit, safetyLimit: spec.safetyLimit, offset: spec.offset })
    if (plan.empty) throw new EngineError('bad-request', 'Nothing to run: type a SQLite SELECT statement after -- @sqlite.')
    if (plan.finalKind !== 'query') {
      throw new EngineError('bad-request', 'Remote SQLite databases are opened read-only. Only SELECT / PRAGMA / EXPLAIN queries are allowed.')
    }
    const isPragma = /^(PRAGMA|EXPLAIN)\b/i.test(plan.final.trim())
    const querySql = !isPragma && plan.limited ? applyLimitSql(plan.final, plan.appliedLimit!, { offset: plan.appliedOffset, wrapSubquery: true }) : plan.final
    const probeSql = !isPragma && plan.limited ? applyLimitSql(plan.final, plan.appliedLimit! + 1, { offset: plan.appliedOffset, wrapSubquery: true }) : plan.final

    const answer = await this.askRemoteSqlite<{ columns: string[]; types: string[]; count: number }>(spec.owner, spec.cwd, {
      op: 'run',
      db: dbFile,
      query: querySql,
      probe: probeSql,
      isPragma
    })
    if (answer.columns.length === 0) throw new EngineError('sql', 'The remote SQLite query returned no columns.')
    const truncated = plan.limited && plan.appliedLimit !== undefined && answer.count > plan.appliedLimit
    const rowCount = truncated && plan.appliedLimit !== undefined ? plan.appliedLimit : answer.count
    const meta: ColumnMeta[] = answer.columns.map((name, i) => ({ name, type: answer.types[i] ?? 'ANY' }))
    this.runs.set(spec.runId, { kind: 'sqlite', dbFile, query: querySql, isPragma, columns: answer.columns, types: answer.types, meta, rowCount })
    this.trackOwner(spec.owner, spec.runId)
    return {
      rowCount,
      columnCount: answer.columns.length,
      columns: answer.columns,
      types: answer.types,
      statements: 'captured',
      truncated,
      ...(plan.appliedLimit !== undefined ? { appliedLimit: plan.appliedLimit } : {}),
      ...(plan.appliedOffset !== undefined ? { appliedOffset: plan.appliedOffset } : {}),
      limitKind: plan.limitKind,
      elapsedMs: Date.now() - started
    }
  }

  async page(query: PageQuery): Promise<PageData> {
    const stored = this.runs.get(query.runId)
    if (!stored) throw new EngineError('unknown-run', 'This result is no longer available. Run the query again.')

    if (stored.kind === 'sqlite') {
      const where = buildFilterClause({
        columns: stored.columns,
        types: stored.types,
        search: query.search,
        filters: query.filters,
        dialect: 'sqlite',
        reference: (name) => `"${name.replace(/"/g, '""')}"`
      })
      const order = query.sort?.length
        ? `ORDER BY ${query.sort
            .map((spec) => {
              if (!stored.columns.includes(spec.column)) throw new EngineError('bad-request', `Cannot sort by unknown column ${spec.column}.`)
              return `"${spec.column.replace(/"/g, '""')}" ${spec.direction === 'desc' ? 'DESC' : 'ASC'}`
            })
            .join(', ')}`
        : ''
      const answer = await this.askRemoteSqlite<{ rows: Cell[][]; count: number }>(query.owner, this.target.path, {
        op: 'page',
        db: stored.dbFile,
        query: stored.query,
        isPragma: stored.isPragma,
        where,
        order,
        limit: query.limit,
        offset: query.offset,
        storedCount: stored.rowCount
      })
      const trimmed = trimRowsToBudget(answer.rows, query.budgetBytes)
      return {
        columns: stored.columns,
        types: stored.types,
        rows: trimmed.rows,
        rowCount: answer.count,
        returned: trimmed.rows.length,
        shortened: trimmed.cut || (trimmed.rows.length < query.limit && query.offset + trimmed.rows.length < answer.count)
      }
    }

    const positionOf = (name: string): number => {
      const at = stored.columns.indexOf(name)
      if (at < 0) throw new EngineError('bad-request', `Cannot sort by unknown column ${name}.`)
      return at + 1
    }
    const where = buildFilterClause({
      columns: stored.columns,
      types: stored.types,
      search: query.search,
      filters: query.filters,
      dialect: 'duckdb',
      reference: (_name, at) => `#${String(at + 1)}`
    })
    const order = query.sort?.length
      ? `ORDER BY ${query.sort.map((spec) => `#${String(positionOf(spec.column))} ${spec.direction === 'desc' ? 'DESC' : 'ASC'}`).join(', ')}`
      : ''
    const sql = [
      stored.prefix,
      ROWS_MODE,
      `${pageRow(stored, where, order, String(query.limit), String(query.offset))};`,
      `${countRow(stored.query, where)};`
    ].join('\n')
    const printed = parseRows(await this.askDuck(query.owner, this.target.path, sql))
    const counted = printed.length > 0 ? Number(printed[printed.length - 1].row[0] ?? 0) : 0
    const allRows: PageData['rows'] = printed.slice(0, -1).map(({ row }, at) => [query.offset + at + 1, ...row.map(cellOf)])
    const trimmed = trimRowsToBudget(allRows, query.budgetBytes)
    const rowCount = where !== '' ? counted : stored.rowCount
    return {
      columns: stored.columns,
      types: stored.types,
      rows: trimmed.rows,
      rowCount,
      returned: trimmed.rows.length,
      shortened: trimmed.cut || (trimmed.rows.length < query.limit && query.offset + trimmed.rows.length < rowCount)
    }
  }

  describe(_owner: string, runId: string): Promise<ColumnMeta[]> {
    const stored = this.runs.get(runId)
    if (!stored) return Promise.reject(new EngineError('unknown-run', 'This result is no longer available. Run the query again.'))
    return Promise.resolve(stored.meta)
  }

  async summarize(owner: string, runId: string): Promise<InspectTable> {
    const stored = this.runs.get(runId)
    if (!stored) throw new EngineError('unknown-run', 'This result is no longer available. Run the query again.')
    if (stored.kind === 'sqlite') {
      return this.askRemoteSqlite<InspectTable>(owner, this.target.path, {
        op: 'summarize',
        db: stored.dbFile,
        query: stored.query,
        columns: stored.columns,
        types: stored.types
      })
    }
    // SUMMARIZE returns a table-name column named `column_name`; its rows travel as TO_JSON
    // objects, so the shape and the statistics arrive in ONE round trip (~350 ms each over SSH).
    const sumSql = `SUMMARIZE SELECT * FROM (${stored.query}) AS "__dw_sum"`
    const printed = await this.askDuck(owner, this.target.path, `${stored.prefix}\n${ROWS_MODE}\nSELECT CAST(TO_JSON("__dw_s") AS VARCHAR) FROM (${sumSql}) AS "__dw_s" LIMIT 5000;`)
    const objects: Record<string, unknown>[] = []
    for (const line of printed.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed.startsWith('{')) continue
      try {
        const parsed = JSON.parse(trimmed) as unknown
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) objects.push(parsed as Record<string, unknown>)
      } catch {
        // skip a line that is not JSON
      }
    }
    if (objects.length === 0) return { title: 'Summary Statistics', columns: [], rows: [] }
    const names = Object.keys(objects[0])
    return { title: 'Summary Statistics', columns: names, rows: objects.map((object) => names.map((name) => cellOf(object[name] ?? null))) }
  }

  async inspect(owner: string, cwd: string, file: string): Promise<{ schema: InspectTable; metadata: InspectTable[] }> {
    if (/\.(sqlite|sqlite3|db)$/i.test(file)) {
      return this.askRemoteSqlite<{ schema: InspectTable; metadata: InspectTable[] }>(owner, cwd, { op: 'inspect', db: file })
    }
    // All inspection tables travel in ONE script as TO_JSON rows: one SSH round trip instead of
    // two per table (measured ~350 ms per round trip; a Parquet file used to cost ten).
    const isDb = /\.(duckdb|ddb)$/i.test(file)
    const isParquet = /\.(parquet|parq|pq)$/i.test(file)
    const name = literal(file)
    const specs: Array<{ title: string; sql: string; limit: number }> = isDb
      ? [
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
        ]
      : isParquet
        ? [
            { title: 'Columns', sql: `DESCRIBE SELECT * FROM ${inspectSourceSql(file)}`, limit: 5000 },
            { title: 'Parquet file', sql: `SELECT * FROM parquet_file_metadata(${name})`, limit: 20 },
            { title: 'Row groups', sql: `SELECT * FROM parquet_metadata(${name})`, limit: 200 },
            { title: 'Key-value metadata', sql: `SELECT * FROM parquet_kv_metadata(${name})`, limit: 50 },
            { title: 'Schema (physical)', sql: `SELECT * FROM parquet_schema(${name})`, limit: 1000 }
          ]
        : [{ title: 'Columns', sql: `DESCRIBE SELECT * FROM ${inspectSourceSql(file)}`, limit: 5000 }]
    const attach = isDb ? [`ATTACH ${name} AS "__dw_inspect_db" (READ_ONLY);`] : []
    const detach = isDb ? ['DETACH "__dw_inspect_db";'] : []
    const SEP = '__DW_INSPECT_SEP__'
    const parts: string[] = [...attach, ROWS_MODE]
    specs.forEach((spec, idx) => {
      if (idx > 0) parts.push(`SELECT '${SEP}';`)
      parts.push(`SELECT CAST(TO_JSON("__dw_t") AS VARCHAR) FROM (${spec.sql}) AS "__dw_t" LIMIT ${String(spec.limit + 1)};`)
    })
    parts.push(...detach)
    const printed = await this.askDuck(owner, cwd, parts.join('\n'))
    const buckets: string[][] = [[]]
    for (const line of printed.split(/\r?\n/)) {
      if (line.trim() === SEP) buckets.push([])
      else buckets[buckets.length - 1].push(line)
    }
    const parsed = specs.map((spec, idx): InspectTable => {
      const objects: Record<string, unknown>[] = []
      const columns: string[] = []
      const seen = new Set<string>()
      for (const raw of buckets[idx] ?? []) {
        const trimmed = raw.trim()
        if (!trimmed.startsWith('{')) continue
        let object: unknown
        try {
          object = JSON.parse(trimmed)
        } catch {
          continue
        }
        if (object === null || typeof object !== 'object' || Array.isArray(object)) continue
        const record = object as Record<string, unknown>
        for (const key of Object.keys(record)) {
          if (seen.has(key)) continue
          seen.add(key)
          columns.push(key)
        }
        objects.push(record)
      }
      const rows = objects.slice(0, spec.limit).map((record) => columns.map((column) => cellOf(record[column] ?? null)))
      return objects.length > spec.limit ? { title: spec.title, columns, rows, more: objects.length - spec.limit } : { title: spec.title, columns, rows }
    })
    const [schema, ...metadata] = parsed
    return { schema: schema ?? { title: 'Columns', columns: [], rows: [] }, metadata }
  }

  async exportRun(owner: string, runId: string, target: ExportTarget): Promise<{ bytes: number }> {
    const stored = this.runs.get(runId)
    if (!stored) throw new EngineError('unknown-run', 'This result is no longer available. Run the query again.')
    const pathProblem = validateRemoteExportPath(target.path)
    if (pathProblem !== null) throw new EngineError('bad-request', pathProblem)
    if (stored.kind === 'sqlite') {
      if (target.format === 'parquet') {
        throw new EngineError('bad-request', 'Remote SQLite export supports CSV and NDJSON only.')
      }
      return this.askRemoteSqlite<{ bytes: number }>(owner, this.target.path, {
        op: 'export',
        db: stored.dbFile,
        query: stored.query,
        outPath: target.path,
        format: target.format,
        columns: stored.columns
      })
    }
    const options = target.format === 'csv' ? ', HEADER true' : ''
    const dir = target.path.slice(0, target.path.lastIndexOf('/')) || '/tmp'
    await this.runShell(owner, `mkdir -p ${quoteForShell(dir)}`)
    await this.askDuck(
      owner,
      this.target.path,
      [
        stored.prefix,
        `CREATE TEMP TABLE "__dw_export" AS SELECT row_number() OVER () AS "__dw_row", * FROM (${stored.query}) AS "__dw_source";`,
        `COPY (SELECT * EXCLUDE ("__dw_row") FROM "__dw_export" ORDER BY "__dw_row" ASC) TO ${literal(target.path)} (FORMAT ${target.format}${options});`
      ].join('\n')
    )
    const size = await this.runShell(owner, `wc -c < ${quoteForShell(target.path)}`)
    return { bytes: Number(size.out.trim()) || 0 }
  }

  release(owner: string, runId: string): Promise<void> {
    this.runs.delete(runId)
    this.owners.get(owner)?.delete(runId)
    return Promise.resolve()
  }

  cancel(owner: string): Promise<void> {
    this.controllers.get(owner)?.abort()
    this.controllers.delete(owner)
    return Promise.resolve()
  }

  close(owner: string): Promise<void> {
    void this.cancel(owner)
    const owned = this.owners.get(owner)
    if (owned) {
      for (const id of owned) this.runs.delete(id)
      this.owners.delete(owner)
    }
    return Promise.resolve()
  }

  dispose(): Promise<void> {
    for (const c of this.controllers.values()) c.abort()
    this.controllers.clear()
    this.runs.clear()
    this.owners.clear()
    if (this.ownsRunner) this.runner.dispose?.()
    return Promise.resolve()
  }
}
