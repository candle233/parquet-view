// A command and its answer, carried by an Orca terminal.
//
// Orca reaches another machine through a terminal: `terminal.create` opens a shell there,
// `terminal.sendText` types into it, `terminal.read` answers the newest rows the screen holds.
// Four facts shape everything here.
//
// 1. A typed line is submitted at its first newline, so nothing may hold a real newline: the
//    script travels as `printf '%b'` text, with backslashes doubled and newlines escaped.
// 2. A terminal in its usual canonical mode takes about 4 KiB per line, so a script is written in
//    chunks, one typed line each, rather than in one long line.
// 3. `terminal.read` answers rows of a *screen*, not a byte stream: 2,000 rows at most, and a row
//    wider than the pane arrives as several rows. So the answer is base64 first, printed in rows
//    of 300 characters, and read back by joining the rows and dropping the whitespace a wrap left
//    behind. Base64 holds no whitespace of its own, so joining restores exactly what was printed.
// 4. There is no exit code to wait on. The command prints its own, with how many bytes of each
//    stream it printed against how many there were, so a reader knows a whole answer from a cut
//    one, and polls until the end marker of that nonce arrives.
import { quoteForShell } from './shell'

/** Characters of base64 a command prints per row; a wrapped row still joins back into one. */
export const REMOTE_ROW_WIDTH = 300
/** Bytes of standard output one answer carries by default, before base64 makes it larger. */
export const REMOTE_OUT_BUDGET = 32 * 1024
/** Bytes of standard error one answer carries: enough for DuckDB's message, not for a flood. */
export const REMOTE_ERR_BUDGET = 16 * 1024
/** Rows `terminal.read` answers at most; a longer screen loses its oldest rows. */
export const REMOTE_SCREEN_ROWS = 2000
/** Characters of script one typed line writes; escaped and quoted it stays under about 4 KiB. */
export const REMOTE_WRITE_CHUNK = 1200

export interface RemoteTarget {
  /** A random name no earlier command used; the markers of this answer carry it. */
  nonce: string
  /** The folder the query runs in, on the other machine. */
  cwd: string
  /** The engine there, as one path, with any spaces in it. */
  engine: string
  /** Its flags before the script, each its own word. */
  args?: string[]
  /** Where the temporary files go on that machine. */
  folder?: string
}

export interface RemoteBudgets {
  out?: number
  err?: number
}

/** A nonce as a shell word and a marker can share it: letters and digits only. */
const bare = (nonce: string): string => nonce.replace(/[^A-Za-z0-9]/g, '')
const markerOf = (nonce: string): string => `DWEP${bare(nonce)}`
const baseFolder = (target: RemoteTarget): string => target.folder ?? '/tmp/data-workbench'
const baseFile = (target: RemoteTarget): string => `${baseFolder(target)}/${markerOf(target.nonce)}`

/** Text as the argument of `printf '%b'`: a backslash is doubled so it survives, and a newline
 *  becomes the two characters `%b` turns back into one. Single quotes make the shell read the
 *  rest of it as nothing at all. The doubling is a function: a replacement *string* reads `\\\\`
 *  as one backslash of its own. */
export function printfText(text: string): string {
  return quoteForShell(text.replace(/\\/g, () => '\\\\').replace(/\n/g, () => '\\n'))
}

/** The script split into pieces a typed line can carry, each escaped on its own so no escape
 *  sequence is ever cut in half. Splitting between newlines keeps a piece a run of whole lines. */
export function scriptChunks(script: string, size = REMOTE_WRITE_CHUNK): string[] {
  const chunks: string[] = []
  let rest = script
  while (rest.length > size) {
    const at = rest.lastIndexOf('\n', size)
    // No newline before the limit: cut at the limit rather than drop anything.
    const cut = at > 0 ? at + 1 : size
    chunks.push(rest.slice(0, cut))
    rest = rest.slice(cut)
  }
  if (rest !== '') chunks.push(rest)
  return chunks
}

/** The lines that write `script` to a file on the other machine: the first empties it. */
export function scriptLines(target: RemoteTarget, script: string): string[] {
  const file = quoteForShell(`${baseFile(target)}.in`)
  const chunks = scriptChunks(script)
  return [
    `mkdir -p ${quoteForShell(baseFolder(target))}; : > ${file}`,
    ...chunks.map((chunk) => `printf '%b' ${printfText(chunk)} >> ${file}`)
  ]
}

/** One line a terminal runs: the engine on the script, then this answer's markers, exit code and
 *  the two streams as base64. Kept to one line, since a terminal submits at the first newline. */
export function runLine(target: RemoteTarget, budgets: RemoteBudgets = {}): string {
  const marker = markerOf(target.nonce)
  const base = baseFile(target)
  const args = (target.args ?? ['-batch', '-csv', '-f']).map(quoteForShell).join(' ')
  const out = budgets.out ?? REMOTE_OUT_BUDGET
  const err = budgets.err ?? REMOTE_ERR_BUDGET
  // A marker starts a row of its own even when the stream before it ended mid-line.
  const say = (text: string): string => `printf '\\n${marker}-${text}\\n'`
  const stream = (name: string, budget: number, path: string): string[] => [
    // How much was printed against how much there was: the reader tells a whole answer from a cut.
    `printf '\\n${marker}-${name}:%s:%s\\n' "$(head -c ${budget} ${quoteForShell(path)} | wc -c | tr -d ' ')" "$(wc -c < ${quoteForShell(path)} | tr -d ' ')"`,
    `head -c ${budget} ${quoteForShell(path)} | base64 | fold -w ${REMOTE_ROW_WIDTH}`,
    say(`${name}-END`)
  ]
  const script = `${base}.in`
  const outFile = `${base}.out`
  const errFile = `${base}.err`
  return [
    `( cd ${quoteForShell(target.cwd)} && ${quoteForShell(target.engine)} ${args} ${quoteForShell(script)} > ${quoteForShell(outFile)} 2> ${quoteForShell(errFile)} )`,
    `printf '\\n${marker}-CODE:%s\\n' "$?"`,
    ...stream('OUT', out, outFile),
    ...stream('ERR', err, errFile),
    say('DONE'),
    `rm -f ${quoteForShell(script)} ${quoteForShell(outFile)} ${quoteForShell(errFile)}`
  ].join('; ')
}

export type RemoteAnswer =
  /** The command has not printed the end of its answer yet. */
  | { state: 'pending' }
  /** Its whole answer arrived; `cut` when a stream was longer than the budget it was read with. */
  | { state: 'done'; code: number; out: string; err: string; cut: boolean }
  /** The screen no longer holds the start of the answer, so what arrived is incomplete. */
  | { state: 'scrolled' }

/** `DWEP<nonce>-NAME:printed:total` and its numbers. */
const SIZES = /^(DWEP\w+-\w+):(\d+):(\d+)$/
const CODE = /^(DWEP\w+)-CODE:(-?\d+)$/

/** The last row that is exactly this marker, or -1. A wrapped piece of the typed command starts
 *  with the marker but never *is* it, so only a row of the marker itself answers. */
function endRow(lines: string[], wanted: string): number {
  for (let row = lines.length - 1; row >= 0; row--) if (lines[row].trim() === wanted) return row
  return -1
}

/** The last row that is this marker followed by two numbers, or -1. */
function sizeRow(lines: string[], wanted: string): number {
  for (let row = lines.length - 1; row >= 0; row--) {
    const text = lines[row].trim()
    if (!text.startsWith(`${wanted}:`)) continue
    const match = SIZES.exec(text)
    if (match !== null && match[1] === wanted) return row
  }
  return -1
}

/** The last row that is this marker followed by an exit code, or -1. */
function codeRow(lines: string[], marker: string): number {
  for (let row = lines.length - 1; row >= 0; row--) {
    const match = CODE.exec(lines[row].trim())
    if (match !== null && match[1] === marker) return row
  }
  return -1
}

/** The base64 between two rows, joined across the rows a wrap split it into and read as UTF-8. */
function payload(lines: string[], from: number, to: number): { text: string; printed: number; total: number } {
  const sizes = SIZES.exec(lines[from].trim())
  const printed = sizes === null ? 0 : Number(sizes[2])
  const total = sizes === null ? 0 : Number(sizes[3])
  // The pieces hold no whitespace of their own between them, so joining them with nothing is what
  // restores the string that was printed; whatever a wrap or the screen added is dropped.
  const joined = lines.slice(from + 1, to).join('').replace(/\s+/g, '')
  let text: string
  try {
    text = Buffer.from(joined, 'base64').toString('utf8')
  } catch {
    return { text: '', printed, total }
  }
  // `head -c` keeps whole bytes, so base64 of a cut stream can decode to one broken character at
  // its end; a cut stream ends at its last complete line, its newline included.
  return { text: printed < total ? text.slice(0, Math.max(0, text.lastIndexOf('\n') + 1)) : text, printed, total }
}

/** What `terminal.read` answered, read as the answer to the command that carried `nonce`.
 *
 *  A read answers the newest rows, and Orca caps that at 120 unless asked for more, so an answer
 *  that is still arriving can be seen with its end marker missing. That is `pending`, not a
 *  failure: a screen that has lost the start is only known to have lost it once the end is there. */
export function readAnswer(lines: string[], nonce: string): RemoteAnswer {
  const marker = markerOf(nonce)
  if (endRow(lines, `${marker}-DONE`) < 0) return { state: 'pending' }
  const codeAt = codeRow(lines, marker)
  const outAt = sizeRow(lines, `${marker}-OUT`)
  const outEnd = endRow(lines, `${marker}-OUT-END`)
  // The end is there but its start is not: the output was longer than the rows the screen keeps.
  if (codeAt < 0 || outAt < 0 || outEnd <= outAt) return { state: 'scrolled' }
  const code = CODE.exec(lines[codeAt].trim())
  if (code === null) return { state: 'scrolled' }
  const out = payload(lines, outAt, outEnd)
  const errAt = sizeRow(lines, `${marker}-ERR`)
  const errEnd = endRow(lines, `${marker}-ERR-END`)
  const err = errAt > outEnd && errEnd > errAt ? payload(lines, errAt, errEnd) : { text: '', printed: 0, total: 0 }
  return {
    state: 'done',
    code: Number(code[2]),
    out: out.text,
    err: err.text,
    cut: out.printed < out.total || err.printed < err.total
  }
}

/** A name no earlier command used, in the shape a marker needs. */
export function nonceFor(seed: string): string {
  const hash = Buffer.from(seed, 'utf8').toString('base64').replace(/[^A-Za-z0-9]/g, '')
  return `${hash.slice(0, 10)}${Date.now().toString(36)}`.replace(/[^A-Za-z0-9]/g, '')
}

/** What the worker needs from Orca's terminal: type a line, and read the newest rows of the screen. */
export interface RemoteTerminal {
  /** Types one line and presses Enter. */
  send(line: string): Promise<void>
  /** The newest rows the screen holds, at most `maxRows`. */
  read(maxRows?: number): Promise<string[]>
}

export interface RunRemoteOptions extends RemoteBudgets {
  /** How often the screen is read while the command runs. */
  pollMs?: number
  /** How long the command may take; 10 minutes by default. */
  timeoutMs?: number
  /** How long to keep watching after the command's end marker was expected; a test uses none. */
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

/** How long a command may take on the other machine, by default: a scan of big data is slow. */
export const DEFAULT_TIMEOUT_MS = 600_000

export interface RemoteResult {
  code: number
  out: string
  err: string
  /** True when a stream was longer than its budget, so its end is what arrived. */
  cut: boolean
}

/** Writes the script, runs it, and reads its answer from the screen until it is all there. */
export async function runRemote(terminal: RemoteTerminal, target: RemoteTarget, script: string, options: RunRemoteOptions = {}): Promise<RemoteResult> {
  for (const line of scriptLines(target, script)) await terminal.send(line)
  await terminal.send(runLine(target, options))
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const now = options.now ?? Date.now
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const deadline = now() + timeoutMs
  const pollMs = options.pollMs ?? 120
  for (;;) {
    const answer = readAnswer(await terminal.read(REMOTE_SCREEN_ROWS), target.nonce)
    if (answer.state === 'done') return { code: answer.code, out: answer.out, err: answer.err, cut: answer.cut }
    // The screen scrolled past the start of the answer: waiting cannot bring it back.
    if (answer.state === 'scrolled') return { code: -1, out: '', err: 'The answer scrolled off the terminal screen before it could be read.', cut: true }
    if (now() > deadline) return { code: -1, out: '', err: `The command did not answer within ${String(Math.round(timeoutMs / 1000))} s.`, cut: true }
    await sleep(pollMs)
  }
}
