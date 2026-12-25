// Finding the workspace file a bytes document came from. An editor frame gets the file's bytes
// but never its path, so the worker looks for a file of the same size whose ends hash the same.
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { FileFingerprint } from '../protocol'
import { EDGE_BYTES } from '../fingerprint'
import { dataFileKind } from './files'

/** How much of each end is hashed, and read back. */
export { EDGE_BYTES }
/** Files read in one answer; past this the caller is told the answer may be missing one. */
const MAX_CANDIDATES = 256
const MAX_DEPTH = 24
const SKIPPED_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  '__pycache__',
  '.venv',
  'venv',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.tox',
  '.vscode',
  '.idea',
  '.cursor',
  '.agents'
])

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

/** What a file's bytes are known by: its size, and the hash of each end. */
export function fingerprintBytes(bytes: Uint8Array): FileFingerprint {
  const edge = Math.min(EDGE_BYTES, bytes.length)
  return { bytes: bytes.length, head: sha256(bytes.subarray(0, edge)), tail: sha256(bytes.subarray(bytes.length - edge)) }
}

/** The same, for a file on disk: only its two ends are read, so a large file costs little. */
export async function fingerprintFile(file: string): Promise<FileFingerprint> {
  const handle = await fs.open(file, 'r')
  try {
    const { size } = await handle.stat()
    const edge = Math.min(EDGE_BYTES, size)
    const head = Buffer.alloc(edge)
    const tail = Buffer.alloc(edge)
    if (edge > 0) {
      await handle.read(head, 0, edge, 0)
      await handle.read(tail, 0, edge, size - edge)
    }
    return { bytes: size, head: sha256(head), tail: sha256(tail) }
  } finally {
    await handle.close()
  }
}

export interface LocateResult {
  matches: string[]
  truncated: boolean
}

/** The files under `root` whose size and ends match, as forward-slash paths relative to it. */
export async function locateFile(
  root: string,
  print: FileFingerprint,
  extension?: string,
  limits: { maxFiles?: number } = {}
): Promise<LocateResult> {
  const wanted = extension?.toLowerCase() ?? null
  const maxFiles = limits.maxFiles ?? MAX_CANDIDATES
  const matches: string[] = []
  let asked = 0
  let truncated = false
  const visitedDirs = new Set<string>()
  const rootReal = await fs.realpath(root).catch(() => root)
  visitedDirs.add(rootReal)

  const walk = async (dir: string, depth: number): Promise<void> => {
    let handle: Awaited<ReturnType<typeof fs.opendir>>
    try {
      handle = await fs.opendir(dir)
    } catch {
      return
    }
    for await (const entry of handle) {
      if (truncated) break
      const full = path.join(dir, entry.name)
      let isDir = entry.isDirectory()
      let isFile = entry.isFile()
      let info: Awaited<ReturnType<typeof fs.stat>> | null = null
      if (entry.isSymbolicLink()) {
        info = await fs.stat(full).catch(() => null)
        if (info === null) continue
        isDir = info.isDirectory()
        isFile = info.isFile()
      }
      if (isDir) {
        if (SKIPPED_DIRS.has(entry.name) || depth >= MAX_DEPTH) continue
        if (entry.isSymbolicLink()) {
          const real = await fs.realpath(full).catch(() => null)
          if (!real || visitedDirs.has(real)) continue
          visitedDirs.add(real)
        }
        await walk(full, depth + 1)
        continue
      }
      if (!isFile) continue
      const lower = entry.name.toLowerCase()
      // The kind the manifest matched, when there is one; otherwise anything the workbench lists.
      if (wanted ? !lower.endsWith(wanted) : dataFileKind(entry.name) === null) continue
      if (info === null) info = await fs.stat(full).catch(() => null)
      if (info === null || info.size !== print.bytes) continue
      if (asked++ >= maxFiles) {
        truncated = true
        break
      }
      const candidate = await fingerprintFile(full).catch(() => null)
      if (candidate === null || candidate.head !== print.head || candidate.tail !== print.tail) continue
      matches.push(path.relative(root, full).split(path.sep).join('/'))
    }
  }

  await walk(root, 0)
  matches.sort()
  return { matches, truncated }
}
