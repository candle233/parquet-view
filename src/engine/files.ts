import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { DataFile, DataFileKind } from '../protocol'

/** File-name suffixes the workbench lists, longest match first is unnecessary: none contains another. */
const KINDS: ReadonlyArray<readonly [suffixes: readonly string[], kind: DataFileKind]> = [
  [['.parquet', '.parq', '.pq'], 'parquet'],
  [['.csv', '.tsv'], 'csv'],
  [['.json', '.ndjson', '.jsonl'], 'json'],
  [['.avro'], 'avro'],
  [['.sqlite', '.sqlite3', '.db'], 'sqlite'],
  [['.duckdb', '.ddb'], 'duckdb']
]

/** Build and dependency output folders; dot-folders are skipped as a class. */
const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'build', 'target', '__pycache__', 'venv', 'coverage'])

/** Project configuration JSON files skipped during workspace tree listing so code repos stay clean. */
const SKIPPED_JSON_CONFIGS = new Set([
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'jsconfig.json',
  'orca-plugin.json',
  'composer.json',
  'manifest.json',
  'deno.json',
  'bun.json'
])

export function dataFileKind(file: string): DataFileKind | null {
  const lower = file.toLowerCase()
  for (const [suffixes, kind] of KINDS) {
    if (suffixes.some((suffix) => lower.endsWith(suffix))) return kind
  }
  return null
}

export function isSkippedConfigFile(name: string): boolean {
  return SKIPPED_JSON_CONFIGS.has(name.toLowerCase())
}

export interface Limits {
  /** Data files listed before the listing is cut off. */
  maxFiles: number
  /** Directory entries inspected before the walk stops. */
  maxEntries: number
  maxDepth: number
  timeBudgetMs: number
}

export interface Listing {
  root: string
  files: DataFile[]
  /** True when a limit cut the walk short: more data files may exist. */
  truncated: boolean
  scanned: { dirs: number; files: number }
  elapsedMs: number
  error?: 'workspace-folder-not-found' | 'workspace-folder-unreadable'
}

export const DEFAULT_LIMITS: Limits = { maxFiles: 4000, maxEntries: 200_000, maxDepth: 24, timeBudgetMs: 5000 }

/** Lists the data files under `root` as forward-slash paths relative to it. */
export async function listDataFiles(root: string, limits: Partial<Limits> = {}): Promise<Listing> {
  const started = Date.now()
  const { maxFiles, maxEntries, maxDepth, timeBudgetMs } = { ...DEFAULT_LIMITS, ...limits }
  const listing: Listing = { root, files: [], truncated: false, scanned: { dirs: 0, files: 0 }, elapsedMs: 0 }
  const deadline = started + timeBudgetMs
  let entries = 0

  const walk = async (dir: string, depth: number): Promise<void> => {
    let handle: Awaited<ReturnType<typeof fs.opendir>> | null = null
    try {
      handle = await fs.opendir(dir)
    } catch (error) {
      if (dir === root) {
        listing.error = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'workspace-folder-not-found' : 'workspace-folder-unreadable'
      }
      return
    }
    for await (const entry of handle) {
      entries++
      if (entries > maxEntries || Date.now() > deadline) {
        listing.truncated = true
        break
      }
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || SKIPPED_DIRS.has(entry.name) || depth >= maxDepth) continue
        listing.scanned.dirs++
        await walk(path.join(dir, entry.name), depth + 1)
        if (listing.truncated) break
        continue
      }
      if (!entry.isFile()) continue
      listing.scanned.files++
      if (isSkippedConfigFile(entry.name)) continue
      const kind = dataFileKind(entry.name)
      if (kind === null) continue
      if (listing.files.length >= maxFiles) {
        listing.truncated = true
        break
      }
      // A directory entry carries no size on any platform; ask for it.
      const full = path.join(dir, entry.name)
      const size = await fs.stat(full).then(
        (info) => info.size,
        () => 0
      )
      listing.files.push({ path: path.relative(root, full).split(path.sep).join('/'), kind, size })
    }
  }

  try {
    await walk(root, 0)
  } finally {
    listing.elapsedMs = Date.now() - started
  }
  listing.files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return listing
}
