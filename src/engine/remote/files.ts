// The data files of a workspace on another machine, found by a shell there.
//
// The file walk cannot run here: the files are not on this computer. A `find` runs where they are,
// and prints one line per file: its size, a tab, its path. Everything is kept to what a POSIX shell
// and a POSIX `find` do, because the other machine may be any Linux, BSD or macOS.
import { quoteForShell } from './shell'

/** Folders no data file is looked for in: build, cache, VCS and virtualenv directories. */
const SKIPPED = [
  'node_modules',
  'dist',
  'build',
  'target',
  '__pycache__',
  'venv',
  '.venv',
  'coverage',
  'cache',
  '.cache',
  'tmp',
  '.tmp',
  '.pytest_cache',
  '.mypy_cache',
  '.ipynb_checkpoints',
  '__MACOSX'
]

/** File names to list, as `find -name` patterns. */
const PATTERNS = [
  '*.parquet',
  '*.parq',
  '*.pq',
  '*.csv',
  '*.tsv',
  '*.json',
  '*.ndjson',
  '*.jsonl',
  '*.avro',
  '*.sqlite',
  '*.sqlite3',
  '*.db',
  '*.duckdb',
  '*.ddb'
]

export interface RemoteListing {
  path: string
  size: number
}

export interface RemoteFindOptions {
  /** Files listed before the walk stops. */
  maxFiles?: number
  /** Folder levels below the root that are walked. */
  maxDepth?: number
  /** Maximum directory entries inspected in BFS scan before stopping. */
  maxEntries?: number
  /** Maximum seconds the remote scan may spend before returning partial results. */
  timeBudgetSec?: number
}

/**
 * The `find` a shell runs: from the workspace folder, skipping build and dependency folders and
 * dot-folders, printing `size<TAB>path` for every file of a kind the workbench reads.
 *
 * The size comes from `wc -c`, which is POSIX; `find -printf` and `stat -c` are not, and a machine
 * may have either. One process per file costs more than `-printf`, so the number of files is
 * capped and the answer says when it was.
 */
export function remoteFindCommand(options: RemoteFindOptions = {}): string {
  const maxDepth = options.maxDepth ?? 12
  const prune = SKIPPED.map((name) => `-name ${quoteForShell(name)}`).join(' -o ')
  const names = PATTERNS.map((pattern) => `-iname ${quoteForShell(pattern)}`).join(' -o ')
  return [
    // `-mindepth 1`: the start `.` matches `-name '.*'` too, and with no depth to spare the walk
    // would prune the workspace folder itself and find nothing at all.
    // A dot-folder is skipped as a class, as the local walk does.
    `find . -mindepth 1 -maxdepth ${String(maxDepth)} \\( -name '.*' -o ${prune} \\) -prune -o -type f \\( ${names} \\) -print`
  ].join(' ')
}

/** Fast GNU `find -printf` variant: emits `size<TAB>path` in a single process without per-file `wc -c` forks. */
export function remoteFindPrintfCommand(options: RemoteFindOptions = {}): string {
  const maxDepth = options.maxDepth ?? 12
  const prune = SKIPPED.map((name) => `-name ${quoteForShell(name)}`).join(' -o ')
  const names = PATTERNS.map((pattern) => `-iname ${quoteForShell(pattern)}`).join(' -o ')
  return `find . -mindepth 1 -maxdepth ${String(maxDepth)} \\( -name '.*' -o ${prune} \\) -prune -o -type f \\( ${names} \\) -printf '%s\\t%p\\n'`
}

/** A command that prints each file's size and path, given the paths `find` printed (POSIX fallback). */
export function remoteSizeCommand(): string {
  return `while IFS= read -r f; do printf '%s\\t%s\\n' "$(wc -c < "$f" 2>/dev/null || echo 0)" "$f"; done`
}

/**
 * Compact Python 3 breadth-first scanner using `os.scandir`: visits shallow folders first, skips
 * hidden/build/cache/venv directories, and enforces file count, entry count, depth, and wall-time
 * budgets so giant remote repositories return in milliseconds instead of hanging.
 */
function remotePythonScanSnippet(options: RemoteFindOptions): string {
  const maxFiles = options.maxFiles ?? 500
  const maxDepth = options.maxDepth ?? 8
  const maxEntries = options.maxEntries ?? 15_000
  const budget = options.timeBudgetSec ?? 3
  const skipPy = SKIPPED.map((s) => JSON.stringify(s)).join(',')
  const code = [
    'import os,time',
    'from collections import deque',
    `SKIP={${skipPy}}`,
    "EXTS=('.parquet','.parq','.pq','.csv','.tsv','.json','.ndjson','.jsonl','.avro','.sqlite','.sqlite3','.db','.duckdb','.ddb')",
    "SKIP_CFG={'package.json','package-lock.json','tsconfig.json','jsconfig.json','orca-plugin.json','composer.json','manifest.json'}",
    'q=deque([(".",0)]);found=0;entries=0;t0=time.monotonic();trunc=False',
    'while q:',
    ' d,dep=q.popleft()',
    ` if dep>${maxDepth} or time.monotonic()-t0>${budget} or entries>=${maxEntries} or found>=${maxFiles}: trunc=True; break`,
    ' try:',
    '  with os.scandir(d) as it:',
    '   for e in it:',
    '    entries+=1',
    `    if entries>=${maxEntries} or time.monotonic()-t0>${budget}: trunc=True; break`,
    '    n=e.name',
    '    if n.startswith(".") or e.is_symlink(): continue',
    '    if e.is_dir(follow_symlinks=False):',
    `     if n not in SKIP and dep<${maxDepth}: q.append((os.path.join(d,n),dep+1))`,
    '    elif e.is_file(follow_symlinks=False):',
    '     lo=n.lower()',
    '     if lo not in SKIP_CFG and lo.endswith(EXTS):',
    '      try: sz=e.stat(follow_symlinks=False).st_size',
    '      except OSError: sz=0',
    '      p=os.path.join(d,n).replace("\\\\","/")',
    '      print(f"{sz}\\t{p}")',
    '      found+=1',
    `      if found>=${maxFiles}: trunc=True; break`,
    ' except OSError: pass',
    'if trunc: print("TRUNCATED\\t")'
  ].join('\n')
  return `python3 -c ${quoteForShell(code)}`
}

/**
 * The whole listing as one shell command:
 * 1) Python 3 breadth-first `os.scandir` with strict entry/file/time budgets (milliseconds even on huge trees);
 * 2) GNU `find -printf` (single process, no per-file `wc -c` forks, capped with `timeout` if available);
 * 3) Portable POSIX `find -print | wc -c` fallback for minimal BSD/macOS shells.
 */
export function remoteListingCommand(options: RemoteFindOptions = {}): string {
  const maxFiles = options.maxFiles ?? 500
  const cap = String(maxFiles + 1)
  const budget = Math.max(1, Math.round(options.timeBudgetSec ?? 4))
  const py = remotePythonScanSnippet(options)
  const gnuFind = remoteFindPrintfCommand(options)
  const posixFind = remoteFindCommand(options)
  return [
    `if command -v python3 >/dev/null 2>&1 && python3 -c 'import os' >/dev/null 2>&1; then ${py};`,
    `elif find . -maxdepth 0 -printf '' 2>/dev/null; then`,
    `if command -v timeout >/dev/null 2>&1; then timeout ${budget}s ${gnuFind} 2>/dev/null | head -n ${cap}; else ${gnuFind} 2>/dev/null | head -n ${cap}; fi;`,
    `else ${posixFind} 2>/dev/null | head -n ${cap} | ${remoteSizeCommand()}; fi`
  ].join(' ')
}

/** What the shells printed, read as paths with sizes. `./` is dropped so paths read like the
 *  local listing's, and one more than asked for (or a `TRUNCATED` sentinel) means the walk was cut. */
export function parseRemoteListing(text: string, maxFiles = 500): { files: RemoteListing[]; truncated: boolean } {
  const files: RemoteListing[] = []
  let sentinelTruncated = false
  for (const line of text.split(/\r?\n/)) {
    if (line === '') continue
    if (line === 'TRUNCATED\t' || line === 'TRUNCATED') {
      sentinelTruncated = true
      continue
    }
    const tab = line.indexOf('\t')
    if (tab <= 0) continue
    const size = Number(line.slice(0, tab))
    const path = line.slice(tab + 1).replace(/\\/g, '/').replace(/^\.\//, '')
    if (!Number.isFinite(size) || path === '') continue
    files.push({ path, size })
  }
  // `head -n maxFiles+1` asks for one more than is kept, which is how a cut walk is known.
  return { files: files.slice(0, maxFiles), truncated: sentinelTruncated || files.length > maxFiles }
}

/** The kind of a data file, from its name, as the local listing names kinds. */
export function remoteKind(file: string): 'parquet' | 'csv' | 'json' | 'avro' | 'sqlite' | 'duckdb' | null {
  const base = file.split('/').at(-1)?.toLowerCase() ?? ''
  if (
    base === 'package.json' ||
    base === 'package-lock.json' ||
    base === 'tsconfig.json' ||
    base === 'jsconfig.json' ||
    base === 'orca-plugin.json' ||
    base === 'composer.json' ||
    base === 'manifest.json'
  ) {
    return null
  }
  const lower = file.toLowerCase()
  if (/\.(parquet|parq|pq)$/.test(lower)) return 'parquet'
  if (/\.(csv|tsv)$/.test(lower)) return 'csv'
  if (/\.(json|ndjson|jsonl)$/.test(lower)) return 'json'
  if (/\.avro$/.test(lower)) return 'avro'
  if (/\.(sqlite|sqlite3|db)$/.test(lower)) return 'sqlite'
  if (/\.(duckdb|ddb)$/.test(lower)) return 'duckdb'
  return null
}
