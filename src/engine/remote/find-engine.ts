// Finding the DuckDB on the other machine, when the settings name none.
//
// A terminal Orca opens does not always read the same startup files a person's interactive shell
// does, so `duckdb` on the PATH of a hand-typed shell can be missing from the terminal the plugin
// types into. A DuckDB installed with its own installer lands in `~/.duckdb/cli/latest`, one
// installed by hand in `~/.local/bin` or `/usr/local/bin`. So the plugin looks in those places,
// and every candidate it finds must answer `--version` before it is used.

/** Places a DuckDB install is known to put the executable, in the order they are tried. */
export const KNOWN_ENGINE_PATHS = [
  '$HOME/.duckdb/cli/latest/duckdb',
  '$HOME/.local/bin/duckdb',
  '$HOME/bin/duckdb',
  '/usr/local/bin/duckdb',
  '/usr/bin/duckdb',
  '/opt/duckdb/duckdb',
  '/snap/bin/duckdb'
]

/**
 * The probe a shell runs: the PATH's own `duckdb` first, then the places an install is known to
 * use. Each candidate has to be an executable that answers `--version`, so a half-install is not
 * chosen and a broken one is not either.
 *
 * No login shell is consulted. `bash -lc` would source a person's startup files, which can prompt,
 * print a motd or wait on input, and a probe that hangs is worse than one that looks in a few more
 * places: the paths below cover what the DuckDB installer and a hand install actually do.
 */
export function engineProbeScript(): string {
  return [
    'candidates=""',
    // A real newline between candidates, built once: a `\n` inside double quotes is a literal
    // backslash and an `n`, and `read` would then see one long line instead of several.
    'NL=$(printf \'\\n_\')',
    'NL=${NL%_}',
    // The PATH the query itself runs with comes first: what it finds is what a person would see.
    'c=$(command -v duckdb 2>/dev/null)',
    '[ -n "$c" ] && candidates="$c"',
    // An install that put duckdb somewhere the PATH does not have: each such place is tried.
    ...KNOWN_ENGINE_PATHS.map((where) => `candidates="$candidates$NL${where}"`),
    'printf \'%s\\n\' "$candidates" | while IFS= read -r c; do',
    '  [ -n "$c" ] || continue',
    '  [ -x "$c" ] || continue',
    '  "$c" --version >/dev/null 2>&1 || continue',
    '  printf \'%s\\n\' "$c"',
    '  break',
    'done'
  ].join('\n')
}

/**
 * What the probe printed, read as one path; null when it found nothing.
 *
 * The last absolute path ending in `duckdb` wins: a login shell can print its own notices first
 * (a motd, a "welcome" line), and the probe's answer is the last thing it says.
 */
export function chooseEnginePath(output: string): string | null {
  const lines = output.split(/\r?\n/).map((line) => line.trim())
  for (let at = lines.length - 1; at >= 0; at--) {
    const line = lines[at]
    if (line.startsWith('/') && /(^|\/)duckdb$/.test(line)) return line
  }
  return null
}

/** Where the probe looked, for a message a person can act on. */
export function whereItLooked(): string {
  return [...KNOWN_ENGINE_PATHS, 'the login shell\'s PATH'].map((where) => where.replace('$HOME', '~')).join(', ')
}
