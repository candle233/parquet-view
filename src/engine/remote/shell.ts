// Quoting for a POSIX shell, which is what the other end of an SSH terminal runs.

/** A value as one shell word: bare when it holds only characters a word may, single-quoted otherwise.
 *  Inside single quotes a shell reads nothing, so an embedded quote is closed, escaped and reopened. */
export function quoteForShell(value: string): string {
  if (value !== '' && /^[A-Za-z0-9_./:@%+,=-]+$/.test(value)) return value
  return `'${value.split("'").join("'\\''")}'`
}

export interface RemoteCommandSpec {
  /** The folder on the other machine the query runs in. */
  cwd: string
  /** The engine executable there: one path, spaces and all, never split. */
  engine: string
  /** Flags the engine needs before the script, each its own word; `-batch -csv -f` by default. */
  args?: string[]
  /** The script file the engine reads, already on that machine. */
  script: string
  /** When set, the answer is written to this file instead of being read from the terminal. */
  output?: string
}

/** The line a terminal runs: change into the folder, then run the engine on the script. */
export function remoteCommand(spec: RemoteCommandSpec): string {
  const args = (spec.args ?? ['-batch', '-csv', '-f']).map(quoteForShell).join(' ')
  const run = `${quoteForShell(spec.engine)} ${args} ${quoteForShell(spec.script)}`
  const redirect = spec.output === undefined ? '' : ` > ${quoteForShell(spec.output)}`
  return `cd ${quoteForShell(spec.cwd)} && ${run}${redirect}`
}
