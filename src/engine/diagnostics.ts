import * as fs from 'node:fs'
import path from 'node:path'
import { listDataFiles, type Listing } from './files'
import { findDataPaths } from './sql-paths'

export interface PathProblem {
  message: string
  hint?: string
}

const rootHint = (root: string): string => `Relative paths resolve from the workspace root: ${root}`
const hasScheme = (value: string): boolean => /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)
const isAbsolute = (value: string): boolean => path.isAbsolute(value) || path.win32.isAbsolute(value)
const isGlob = (value: string): boolean => /[*?[]/.test(value)

/** Listing results for a few seconds, so several paths in one query cost one walk. */
const listings = new Map<string, { at: number; listing: Promise<Listing> }>()
const LISTING_TTL_MS = 10_000

function listingOf(root: string): Promise<Listing> {
  const cached = listings.get(root)
  if (cached && Date.now() - cached.at < LISTING_TTL_MS) return cached.listing
  const listing = listDataFiles(root)
  listings.set(root, { at: Date.now(), listing })
  if (listings.size > 16) listings.delete(listings.keys().next().value as string)
  return listing
}

/** The data file with this name somewhere under the root, when the path itself is missing. */
async function sameNameElsewhere(root: string, missing: string): Promise<string | null> {
  const name = path.posix.basename(missing).toLowerCase()
  const listing = await listingOf(root).catch(() => null)
  return listing?.files.find((file) => path.posix.basename(file.path).toLowerCase() === name)?.path ?? null
}

function globMatches(root: string, pattern: string): number | null {
  // fs.globSync needs Node 22; without it the engine is left to say whether anything matched.
  const glob = (fs as { globSync?: (pattern: string, options: { cwd: string }) => string[] }).globSync
  if (typeof glob !== 'function') return null
  try {
    return glob(pattern, { cwd: root }).length
  } catch {
    return null
  }
}

/**
 * Checks the files a script names with string literals against the folder it will run in, so a
 * missing file is reported as that, with the folder relative paths resolve from, before DuckDB
 * says "No files found that match the pattern". Paths the engine alone can judge are left to it.
 */
export async function checkPaths(root: string, sql: string): Promise<PathProblem | null> {
  const { paths } = findDataPaths(sql)
  const checked = paths.filter((candidate) => !hasScheme(candidate) && !isAbsolute(candidate))
  for (const candidate of checked) {
    if (isGlob(candidate)) {
      const matches = globMatches(root, candidate)
      if (matches === 0) return { message: `No file matches: '${candidate}'.`, hint: rootHint(root) }
      continue
    }
    const present = await fs.promises.stat(path.resolve(root, candidate)).then(
      () => true,
      () => false
    )
    if (present) continue
    const elsewhere = await sameNameElsewhere(root, candidate)
    return { message: `File not found: '${candidate}'.`, hint: elsewhere ? `${rootHint(root)}. A file with that name is at '${elsewhere}'.` : rootHint(root) }
  }
  return null
}
