// Discovery and persistence for remote server targets: Orca connected remote environments
// (executed via Orca's own `--environment` terminal CLI) and user-saved direct server profiles
// (executed via `ssh -F none`, never reading ~/.ssh/config).
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { RemoteTransport, SaveSshProfileInput, SshProfile, SshSource } from '../../protocol'

export const SSH_WORKSPACE_PREFIX = 'ssh-direct://'
const PROFILES_KEY = 'ssh/profiles'
const ORCA_HOST_LIST_TIMEOUT_MS = 15_000
const ORCA_WORKTREE_LIST_TIMEOUT_MS = 15_000

export interface SshTarget {
  host: string
  user?: string
  port?: number
  path: string
  engine?: string
  /** 'orca-env' reuses Orca's already-connected remote environment; 'ssh' connects directly with `ssh -F none`. */
  transport?: RemoteTransport
  /** Orca `--environment` selector (name or id) when transport === 'orca-env'. */
  environment?: string
  /** Optional private key file passed via `ssh -F none -i <identityFile>`. */
  identityFile?: string
}

function normalizeTransport(raw: unknown): RemoteTransport | undefined {
  return raw === 'orca-env' || raw === 'ssh' ? raw : undefined
}

/** Host names, IPs and IPv6 literals only. A leading `-` would be read by OpenSSH as an option. */
const SSH_HOST_RE = /^(?![.-])[A-Za-z0-9._:\[\]-]{1,255}$/
const SSH_USER_RE = /^[A-Za-z0-9._-]{1,128}$/
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/

/** Splits an inline `user@host` destination; a bare host yields `{ user: undefined, host }`. */
export function splitSshDestination(host: string): { user?: string; host: string } {
  const at = host.lastIndexOf('@')
  if (at <= 0 || at === host.length - 1) return { host }
  return { user: host.slice(0, at), host: host.slice(at + 1) }
}

/** Returns an error message when `host` is not a safe SSH destination, or null when it is. */
export function validateSshHost(host: unknown): string | null {
  if (typeof host !== 'string' || host.trim() === '') return 'Enter a server host or IP (e.g. 192.0.2.10).'
  const trimmed = host.trim()
  const { user, host: hostOnly } = splitSshDestination(trimmed)
  if (user !== undefined && !SSH_USER_RE.test(user)) {
    return 'That user name is not valid. Use letters, digits, dots, dashes and underscores only.'
  }
  if (!SSH_HOST_RE.test(hostOnly)) {
    return 'That host name is not valid. Use a hostname, IPv4 address, or [IPv6] literal without spaces or a leading dash.'
  }
  return null
}

/** Returns an error message when `user` is not a safe SSH user name, or null when it is. */
export function validateSshUser(user: unknown): string | null {
  if (user === undefined || user === null || user === '') return null
  if (typeof user !== 'string' || !SSH_USER_RE.test(user.trim())) {
    return 'That user name is not valid. Use letters, digits, dots, dashes and underscores only.'
  }
  return null
}

/** Returns an error message when `identityFile` is not a safe local key path, or null when it is. */
export function validateSshIdentityFile(identityFile: unknown): string | null {
  if (identityFile === undefined || identityFile === null || identityFile === '') return null
  if (typeof identityFile !== 'string') return 'The private key path must be text.'
  const trimmed = identityFile.trim()
  if (trimmed === '' || CONTROL_CHARS_RE.test(trimmed) || trimmed.length > 4096) {
    return 'That private key path is not valid.'
  }
  if (trimmed.startsWith('-')) return 'The private key path must not start with a dash.'
  if (!(trimmed.startsWith('/') || trimmed.startsWith('~/') || /^[A-Za-z]:[\\/]/.test(trimmed))) {
    return 'Enter an absolute path for the private key (for example ~/.ssh/id_ed25519).'
  }
  return null
}

/** Validates every field that reaches OpenSSH; returns the first problem, or null when all are safe. */
export function validateSshTarget(target: Pick<SshTarget, 'host' | 'user' | 'identityFile'>): string | null {
  return validateSshHost(target.host) ?? validateSshUser(target.user) ?? validateSshIdentityFile(target.identityFile)
}

/** Encodes a remote target into a virtual workspaceId that every workbench handler accepts. */
export function encodeSshWorkspaceId(target: SshTarget): string {
  const transport = normalizeTransport(target.transport)
  const environment = target.environment?.trim() || (transport === 'orca-env' ? target.host.trim() : undefined)
  const payload: SshTarget = {
    host: target.host.trim(),
    path: normalizeRemotePath(target.path),
    ...(target.user?.trim() ? { user: target.user.trim() } : {}),
    ...(target.port && Number.isInteger(target.port) && target.port > 0 && target.port <= 65535 ? { port: target.port } : {}),
    ...(target.engine?.trim() ? { engine: target.engine.trim() } : {}),
    ...(transport ? { transport } : {}),
    ...(environment ? { environment } : {}),
    ...(target.identityFile?.trim() ? { identityFile: target.identityFile.trim() } : {})
  }
  return `${SSH_WORKSPACE_PREFIX}${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}`
}

/** Decodes a virtual remote workspaceId, or returns null for non-remote workspace ids. */
export function decodeSshWorkspaceId(workspaceId: string): SshTarget | null {
  if (!workspaceId.startsWith(SSH_WORKSPACE_PREFIX)) return null
  const encoded = workspaceId.slice(SSH_WORKSPACE_PREFIX.length)
  if (!encoded) return null
  try {
    const raw = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Partial<SshTarget>
    if (typeof raw.host !== 'string' || raw.host.trim() === '') return null
    if (typeof raw.path !== 'string' || raw.path.trim() === '') return null
    if (validateSshTarget({ host: raw.host, user: raw.user, identityFile: raw.identityFile }) !== null) return null
    const transport = normalizeTransport(raw.transport)
    const environment =
      typeof raw.environment === 'string' && raw.environment.trim() !== ''
        ? raw.environment.trim()
        : transport === 'orca-env'
          ? raw.host.trim()
          : undefined
    return {
      host: raw.host.trim(),
      path: normalizeRemotePath(raw.path),
      ...(typeof raw.user === 'string' && raw.user.trim() !== '' ? { user: raw.user.trim() } : {}),
      ...(typeof raw.port === 'number' && Number.isInteger(raw.port) && raw.port > 0 && raw.port <= 65535 ? { port: raw.port } : {}),
      ...(typeof raw.engine === 'string' && raw.engine.trim() !== '' ? { engine: raw.engine.trim() } : {}),
      ...(transport ? { transport } : {}),
      ...(environment ? { environment } : {}),
      ...(typeof raw.identityFile === 'string' && raw.identityFile.trim() !== '' ? { identityFile: raw.identityFile.trim() } : {})
    }
  } catch {
    return null
  }
}

export function normalizeRemotePath(raw: string): string {
  const trimmed = raw.trim().replace(/\\/g, '/')
  if (trimmed === '' || trimmed === '~') return '~'
  if (trimmed.length > 1 && trimmed.endsWith('/')) return trimmed.slice(0, -1)
  return trimmed
}

/** Host identifier for per-machine DuckDB path persistence in StoredChoices. */
export function sshHostIdOf(target: Pick<SshTarget, 'host' | 'user' | 'port' | 'transport' | 'environment'>): string {
  if (target.transport === 'orca-env') {
    return `env:${(target.environment || target.host).trim()}`
  }
  const userPart = target.user ? `${target.user}@` : ''
  const portPart = target.port && target.port !== 22 ? `:${target.port}` : ''
  return `ssh:${userPart}${target.host}${portPart}`
}

export type CliJsonRunner = (args: string[], timeoutMs: number) => Promise<string | null>

export function resolveOrcaBin(): string {
  const binName = process.platform === 'win32' ? 'orca.exe' : 'orca'
  const sibling = path.join(process.cwd(), 'resources', 'bin', binName)
  if (existsSync(sibling)) return sibling
  return binName
}

function defaultOrcaCliRunner(args: string[], timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false
    const done = (value: string | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const child = spawn(resolveOrcaBin(), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    let out = ''
    const timer = setTimeout(() => {
      child.kill()
      done(null)
    }, timeoutMs)
    timer.unref?.()
    child.stdout?.on('data', (chunk: Buffer) => {
      if (out.length < 512 * 1024) out += chunk.toString('utf8')
    })
    child.on('error', () => done(null))
    child.on('close', (code) => done(code === 0 ? out : null))
  })
}

interface OrcaHostRow {
  kind?: string
  name?: string
  id?: string
  connected?: boolean
  platform?: string
}

interface OrcaWorktreeRow {
  path?: string
  displayName?: string
}

/**
 * Discovers Unix remote environments already connected/paired in Orca via
 * `orca host list --json` and `orca worktree list --environment <env> --json`.
 * Never reads `~/.ssh/config` and never surfaces disconnected SSH config aliases.
 */
export async function discoverOrcaSshSources(runCli: CliJsonRunner = defaultOrcaCliRunner): Promise<SshSource[]> {
  const hostsJson = await runCli(['host', 'list', '--json'], ORCA_HOST_LIST_TIMEOUT_MS)
  if (!hostsJson) return []
  let hosts: OrcaHostRow[] = []
  try {
    const parsed = JSON.parse(hostsJson) as { result?: { hosts?: OrcaHostRow[] } }
    hosts = parsed.result?.hosts ?? []
  } catch {
    return []
  }

  const sshConnectedByName = new Map<string, boolean>()
  for (const h of hosts) {
    if (h.kind === 'ssh' && typeof h.name === 'string' && h.name.trim() !== '') {
      sshConnectedByName.set(h.name.trim(), h.connected === true)
    }
  }

  // Deduplicate Unix remote environments (linux / darwin); exclude win32 desktops since remote scripts use POSIX sh.
  const seenEnvs = new Set<string>()
  const environments: OrcaHostRow[] = []
  for (const h of hosts) {
    if (h.kind !== 'environment' || typeof h.name !== 'string') continue
    const name = h.name.trim()
    if (!name || h.platform === 'win32' || seenEnvs.has(name)) continue
    seenEnvs.add(name)
    environments.push(h)
  }

  // Prioritize environments whose paired SSH status is explicitly connected.
  environments.sort((a, b) => {
    const aConn = sshConnectedByName.get(a.name!.trim()) === true ? 0 : 1
    const bConn = sshConnectedByName.get(b.name!.trim()) === true ? 0 : 1
    return aConn - bConn
  })

  const probed = await Promise.all(
    environments.slice(0, 8).map(async (env) => {
      const name = env.name!.trim()
      const raw = await runCli(['worktree', 'list', '--environment', name, '--json'], ORCA_WORKTREE_LIST_TIMEOUT_MS)
      if (!raw) {
        return { env, name, reachable: false, worktrees: [] as OrcaWorktreeRow[] }
      }
      try {
        const parsed = JSON.parse(raw) as { ok?: boolean; result?: { worktrees?: OrcaWorktreeRow[] } }
        if (parsed.ok === false) return { env, name, reachable: false, worktrees: [] as OrcaWorktreeRow[] }
        return { env, name, reachable: true, worktrees: parsed.result?.worktrees ?? [] }
      } catch {
        return { env, name, reachable: false, worktrees: [] as OrcaWorktreeRow[] }
      }
    })
  )

  const sources: SshSource[] = []
  for (const item of probed) {
    const knownConnected = sshConnectedByName.get(item.name)
    const connected = item.reachable || knownConnected === true
    // Skip environments that are neither reachable now nor reported connected by Orca.
    if (!connected) continue
    if (item.worktrees.length > 0) {
      for (const wt of item.worktrees) {
        if (!wt.path) continue
        const normalized = normalizeRemotePath(wt.path)
        sources.push({
          id: `orca-env:${item.name}:${normalized}`,
          source: 'orca',
          transport: 'orca-env',
          environment: item.name,
          label: `${item.name} · ${wt.displayName || path.posix.basename(normalized)}`,
          host: item.name,
          path: normalized,
          connected: true
        })
      }
    } else {
      sources.push({
        id: `orca-env:${item.name}:~`,
        source: 'orca',
        transport: 'orca-env',
        environment: item.name,
        label: `${item.name} (connected)`,
        host: item.name,
        path: '~',
        connected: true
      })
    }
  }
  return sources
}

export interface SshProfileStore {
  list(): Promise<SshProfile[]>
  save(input: SaveSshProfileInput): Promise<SshProfile>
  remove(id: string): Promise<void>
}

export class StoredSshProfiles implements SshProfileStore {
  constructor(
    private readonly orca: OrcaWorkerApi,
    private readonly log?: (message: string) => void
  ) {}

  async list(): Promise<SshProfile[]> {
    try {
      const raw = await this.orca.storage.get(PROFILES_KEY)
      if (!Array.isArray(raw)) return []
      const out: SshProfile[] = []
      for (const item of raw) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue
        const rec = item as Record<string, unknown>
        if (typeof rec.id !== 'string' || typeof rec.host !== 'string' || typeof rec.path !== 'string') continue
        if (validateSshTarget({ host: rec.host, user: typeof rec.user === 'string' ? rec.user : undefined, identityFile: typeof rec.identityFile === 'string' ? rec.identityFile : undefined }) !== null) continue
        const transport = normalizeTransport(rec.transport)
        out.push({
          id: rec.id,
          label: typeof rec.label === 'string' ? rec.label : `${rec.host}:${rec.path}`,
          host: rec.host,
          path: rec.path,
          ...(typeof rec.user === 'string' && rec.user ? { user: rec.user } : {}),
          ...(typeof rec.port === 'number' && Number.isInteger(rec.port) ? { port: rec.port } : {}),
          ...(typeof rec.engine === 'string' && rec.engine ? { engine: rec.engine } : {}),
          ...(transport ? { transport } : {}),
          ...(typeof rec.environment === 'string' && rec.environment ? { environment: rec.environment } : {}),
          ...(typeof rec.identityFile === 'string' && rec.identityFile ? { identityFile: rec.identityFile } : {})
        })
      }
      return out
    } catch (error) {
      this.log?.(`could not read saved remote profiles: ${error instanceof Error ? error.message : String(error)}`)
      return []
    }
  }

  async save(input: SaveSshProfileInput): Promise<SshProfile> {
    const problem = validateSshTarget(input)
    if (problem !== null) throw Object.assign(new Error(problem), { code: 'invalid_params' })
    const host = input.host.trim()
    const remotePath = normalizeRemotePath(input.path)
    const id = input.id?.trim() || `ssh-${randomBytes(4).toString('hex')}`
    const user = input.user?.trim() || undefined
    const port = input.port && Number.isInteger(input.port) && input.port > 0 && input.port <= 65535 ? input.port : undefined
    const engine = input.engine?.trim() || undefined
    const transport = normalizeTransport(input.transport)
    const environment = input.environment?.trim() || (transport === 'orca-env' ? host : undefined)
    const identityFile = input.identityFile?.trim() || undefined
    const label = input.label?.trim() || `${user ? `${user}@` : ''}${host}:${remotePath}`
    const profile: SshProfile = {
      id,
      label,
      host,
      path: remotePath,
      ...(user ? { user } : {}),
      ...(port ? { port } : {}),
      ...(engine ? { engine } : {}),
      ...(transport ? { transport } : {}),
      ...(environment ? { environment } : {}),
      ...(identityFile ? { identityFile } : {})
    }
    const existing = await this.list()
    const next = [...existing.filter((p) => p.id !== id), profile]
    await this.orca.storage.set(PROFILES_KEY, next as unknown as import('orca/worker').JsonValue)
    return profile
  }

  async remove(id: string): Promise<void> {
    const existing = await this.list()
    const next = existing.filter((p) => p.id !== id)
    await this.orca.storage.set(PROFILES_KEY, next as unknown as import('orca/worker').JsonValue)
  }
}

/** Merges saved custom direct-server profiles and connected Orca remote environments (never reads ~/.ssh/config). */
export async function listAllSshSources(options: {
  profiles?: SshProfileStore
  runOrcaCli?: CliJsonRunner
} = {}): Promise<SshSource[]> {
  const [saved, orcaSources] = await Promise.all([
    options.profiles ? options.profiles.list().catch(() => [] as SshProfile[]) : Promise.resolve([] as SshProfile[]),
    discoverOrcaSshSources(options.runOrcaCli).catch(() => [] as SshSource[])
  ])

  const merged: SshSource[] = []
  const seen = new Set<string>()
  const push = (source: SshSource): void => {
    const key = `${source.transport ?? 'ssh'}:${source.environment ?? ''}:${source.user ?? ''}@${source.host}:${source.port ?? 22}:${source.path}`
    if (seen.has(key)) return
    seen.add(key)
    merged.push(source)
  }

  for (const p of saved) push({ ...p, source: 'saved' })
  for (const s of orcaSources) push(s)
  return merged
}
