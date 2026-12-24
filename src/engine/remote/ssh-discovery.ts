// Discovery and persistence for direct SSH targets: Orca SSH environments/worktrees,
// ~/.ssh/config host aliases, and user-saved custom SSH host + remote path profiles.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { SaveSshProfileInput, SshProfile, SshSource } from '../../protocol'

export const SSH_WORKSPACE_PREFIX = 'ssh-direct://'
const PROFILES_KEY = 'ssh/profiles'

export interface SshTarget {
  host: string
  user?: string
  port?: number
  path: string
  engine?: string
}

/** Encodes a direct SSH target into a virtual workspaceId that every workbench handler accepts. */
export function encodeSshWorkspaceId(target: SshTarget): string {
  const payload: SshTarget = {
    host: target.host.trim(),
    path: normalizeRemotePath(target.path),
    ...(target.user?.trim() ? { user: target.user.trim() } : {}),
    ...(target.port && Number.isInteger(target.port) && target.port > 0 && target.port <= 65535 ? { port: target.port } : {}),
    ...(target.engine?.trim() ? { engine: target.engine.trim() } : {})
  }
  return `${SSH_WORKSPACE_PREFIX}${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}`
}

/** Decodes a virtual SSH workspaceId, or returns null for non-SSH workspace ids. */
export function decodeSshWorkspaceId(workspaceId: string): SshTarget | null {
  if (!workspaceId.startsWith(SSH_WORKSPACE_PREFIX)) return null
  const encoded = workspaceId.slice(SSH_WORKSPACE_PREFIX.length)
  if (!encoded) return null
  try {
    const raw = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Partial<SshTarget>
    if (typeof raw.host !== 'string' || raw.host.trim() === '') return null
    if (typeof raw.path !== 'string' || raw.path.trim() === '') return null
    return {
      host: raw.host.trim(),
      path: normalizeRemotePath(raw.path),
      ...(typeof raw.user === 'string' && raw.user.trim() !== '' ? { user: raw.user.trim() } : {}),
      ...(typeof raw.port === 'number' && Number.isInteger(raw.port) && raw.port > 0 && raw.port <= 65535 ? { port: raw.port } : {}),
      ...(typeof raw.engine === 'string' && raw.engine.trim() !== '' ? { engine: raw.engine.trim() } : {})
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
export function sshHostIdOf(target: Pick<SshTarget, 'host' | 'user' | 'port'>): string {
  const userPart = target.user ? `${target.user}@` : ''
  const portPart = target.port && target.port !== 22 ? `:${target.port}` : ''
  return `ssh:${userPart}${target.host}${portPart}`
}

export interface SshConfigEntry {
  alias: string
  hostName?: string
  user?: string
  port?: number
}

/** Parses non-wildcard `Host` blocks from an OpenSSH config file. */
export function parseSshConfig(text: string): SshConfigEntry[] {
  const entries: SshConfigEntry[] = []
  let current: SshConfigEntry[] = []
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim()
    if (!line) continue
    const match = /^([A-Za-z][A-Za-z0-9]*)\s*(?:=|\s)\s*(.+)$/.exec(line)
    if (!match) continue
    const key = match[1].toLowerCase()
    const value = match[2].trim().replace(/^"(.*)"$/, '$1')
    if (key === 'host') {
      const patterns = value.split(/\s+/).filter((p) => p && !p.startsWith('!') && !/[*?]/.test(p))
      current = patterns.map((alias) => ({ alias }))
      entries.push(...current)
      continue
    }
    if (current.length === 0) continue
    if (key === 'hostname') for (const entry of current) entry.hostName = value
    else if (key === 'user') for (const entry of current) entry.user = value
    else if (key === 'port') {
      const parsed = Number(value)
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
        for (const entry of current) entry.port = parsed
      }
    }
  }
  const seen = new Set<string>()
  return entries.filter((entry) => {
    if (seen.has(entry.alias)) return false
    seen.add(entry.alias)
    return true
  })
}

export type CliJsonRunner = (args: string[], timeoutMs: number) => Promise<string | null>

function resolveOrcaBin(): string {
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

/** Discovers SSH hosts and remote workspaces registered in Orca via `orca host list` / `orca worktree list`. */
export async function discoverOrcaSshSources(runCli: CliJsonRunner = defaultOrcaCliRunner): Promise<SshSource[]> {
  const hostsJson = await runCli(['host', 'list', '--json'], 4_000)
  if (!hostsJson) return []
  let hosts: OrcaHostRow[] = []
  try {
    const parsed = JSON.parse(hostsJson) as { result?: { hosts?: OrcaHostRow[] } }
    hosts = parsed.result?.hosts ?? []
  } catch {
    return []
  }
  const sshHosts = hosts.filter((h) => h.kind === 'ssh' && typeof h.name === 'string' && h.name.trim() !== '')
  const envLinuxNames = new Set(
    hosts.filter((h) => h.kind === 'environment' && h.platform === 'linux' && typeof h.name === 'string').map((h) => h.name!)
  )
  const sources: SshSource[] = []

  // Fetch worktrees in parallel for connected SSH hosts that also have a Linux Orca environment.
  const worktreeHosts = sshHosts.filter((h) => h.connected === true && envLinuxNames.has(h.name!)).slice(0, 4)
  const worktreeLists = await Promise.all(
    worktreeHosts.map(async (host) => {
      const raw = await runCli(['worktree', 'list', '--environment', host.name!, '--json'], 5_000)
      if (!raw) return { host: host.name!, worktrees: [] as OrcaWorktreeRow[] }
      try {
        const parsed = JSON.parse(raw) as { result?: { worktrees?: OrcaWorktreeRow[] } }
        return { host: host.name!, worktrees: parsed.result?.worktrees ?? [] }
      } catch {
        return { host: host.name!, worktrees: [] as OrcaWorktreeRow[] }
      }
    })
  )
  const byHost = new Map(worktreeLists.map((item) => [item.host, item.worktrees]))

  for (const host of sshHosts) {
    const name = host.name!.trim()
    const worktrees = byHost.get(name) ?? []
    if (worktrees.length > 0) {
      for (const wt of worktrees) {
        if (!wt.path) continue
        sources.push({
          id: `orca:${name}:${wt.path}`,
          source: 'orca',
          label: `${name} · ${wt.displayName || path.posix.basename(wt.path)}`,
          host: name,
          path: normalizeRemotePath(wt.path),
          connected: host.connected === true
        })
      }
    } else {
      sources.push({
        id: `orca:${name}`,
        source: 'orca',
        label: `${name}${host.connected ? ' (已连接)' : ''}`,
        host: name,
        path: '~',
        connected: host.connected === true
      })
    }
  }
  return sources
}

/** Reads ~/.ssh/config host aliases if available. */
export async function discoverSshConfigSources(configPath = path.join(homedir(), '.ssh', 'config')): Promise<SshSource[]> {
  try {
    const text = await readFile(configPath, 'utf8')
    return parseSshConfig(text).map((entry) => ({
      id: `ssh-config:${entry.alias}`,
      source: 'ssh-config' as const,
      label: entry.hostName && entry.hostName !== entry.alias ? `${entry.alias} (${entry.hostName})` : entry.alias,
      host: entry.alias,
      ...(entry.user ? { user: entry.user } : {}),
      ...(entry.port ? { port: entry.port } : {}),
      path: '~'
    }))
  } catch {
    return []
  }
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
        out.push({
          id: rec.id,
          label: typeof rec.label === 'string' ? rec.label : `${rec.host}:${rec.path}`,
          host: rec.host,
          path: rec.path,
          ...(typeof rec.user === 'string' && rec.user ? { user: rec.user } : {}),
          ...(typeof rec.port === 'number' && Number.isInteger(rec.port) ? { port: rec.port } : {}),
          ...(typeof rec.engine === 'string' && rec.engine ? { engine: rec.engine } : {})
        })
      }
      return out
    } catch (error) {
      this.log?.(`could not read saved SSH profiles: ${error instanceof Error ? error.message : String(error)}`)
      return []
    }
  }

  async save(input: SaveSshProfileInput): Promise<SshProfile> {
    const host = input.host.trim()
    const remotePath = normalizeRemotePath(input.path)
    const id = input.id?.trim() || `ssh-${randomBytes(4).toString('hex')}`
    const user = input.user?.trim() || undefined
    const port = input.port && Number.isInteger(input.port) && input.port > 0 && input.port <= 65535 ? input.port : undefined
    const engine = input.engine?.trim() || undefined
    const label = input.label?.trim() || `${user ? `${user}@` : ''}${host}:${remotePath}`
    const profile: SshProfile = {
      id,
      label,
      host,
      path: remotePath,
      ...(user ? { user } : {}),
      ...(port ? { port } : {}),
      ...(engine ? { engine } : {})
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

/** Merges saved custom profiles, Orca SSH workspaces, and ~/.ssh/config aliases. */
export async function listAllSshSources(options: {
  profiles?: SshProfileStore
  runOrcaCli?: CliJsonRunner
  sshConfigPath?: string
} = {}): Promise<SshSource[]> {
  const [saved, orcaSources, configSources] = await Promise.all([
    options.profiles ? options.profiles.list().catch(() => [] as SshProfile[]) : Promise.resolve([] as SshProfile[]),
    discoverOrcaSshSources(options.runOrcaCli).catch(() => [] as SshSource[]),
    discoverSshConfigSources(options.sshConfigPath).catch(() => [] as SshSource[])
  ])

  const merged: SshSource[] = []
  const seen = new Set<string>()
  const push = (source: SshSource): void => {
    const key = `${source.user ?? ''}@${source.host}:${source.port ?? 22}:${source.path}`
    if (seen.has(key)) return
    seen.add(key)
    merged.push(source)
  }

  for (const p of saved) push({ ...p, source: 'saved' })
  for (const s of orcaSources) push(s)
  for (const c of configSources) {
    // Avoid adding a duplicate bare `~` entry if Orca already listed workspaces for this host.
    const alreadyHasHost = merged.some((m) => m.host === c.host)
    if (!alreadyHasHost) push(c)
  }
  return merged
}
