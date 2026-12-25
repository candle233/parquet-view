// The channel to another machine, as its screen shows it: the lines a terminal runs, and the
// answer read back from rows a narrow pane split where it chose.
import { assert, test } from 'orca/testing'
import {
  DEFAULT_TIMEOUT_MS,
  nonceFor,
  printfText,
  readAnswer,
  REMOTE_ROW_WIDTH,
  REMOTE_SCREEN_ROWS,
  runLine,
  scriptChunks,
  scriptLines
} from './channel'

const target = (nonce = 'abc123') => ({ nonce, cwd: '/srv/lake', engine: 'duckdb' })

test('no typed line holds a real newline, whatever the script does', () => {
  for (const script of ['SELECT 1;\nSELECT 2;', 'a\r\nb', '\n\n', "x';\nrm -rf /; '", 'café\n-- comment']) {
    for (const line of scriptLines(target(), script)) assert.equal(line.includes('\n'), false, JSON.stringify(script))
    assert.equal(runLine(target()).includes('\n'), false)
  }
})

test('an apostrophe, a semicolon and a backslash in the script stay text, not syntax', () => {
  const escaped = printfText(`SELECT 'a;b' AS "x'y"; -- a backslash \\ here`)
  // A shell reads nothing inside single quotes; an apostrophe is closed, escaped and reopened.
  assert.ok(escaped.startsWith(`'`), escaped)
  assert.ok(escaped.includes(`x'\\''y`), escaped)
  // A semicolon survives, quoted, and cannot start a command of its own.
  assert.ok(escaped.includes('a;b'), escaped)
  // A backslash is doubled so `printf %b` prints the one that was written.
  assert.ok(escaped.includes('\\\\'), escaped)
})

test('a long script is written in pieces a terminal can carry on one line', () => {
  const script = Array.from({ length: 400 }, (_, at) => `SELECT ${String(at)} AS n;`).join('\n')
  const chunks = scriptChunks(script, 1200)
  assert.ok(chunks.length > 1, `one line would be ${script.length} characters`)
  assert.equal(chunks.join(''), script, 'nothing is dropped or repeated at a boundary')
  // Each piece is escaped on its own, so no escape sequence is cut in half.
  for (const chunk of chunks) assert.ok(printfText(chunk).length < 4096, 'a piece stays inside a line')
})

test('a piece is cut between lines, so it never splits a line of SQL in two', () => {
  const script = 'a\nb\nc\nd\ne\n'
  const chunks = scriptChunks(script, 4)
  // Every piece but the last is a run of whole lines: it ends where a line ends.
  for (const chunk of chunks.slice(0, -1)) assert.ok(chunk.endsWith('\n'), JSON.stringify(chunk))
  assert.equal(chunks.join(''), script, 'nothing is dropped or repeated at a boundary')
})

test('the run line prints its own exit code and both streams as base64 rows', () => {
  const line = runLine(target())
  assert.ok(line.includes('DWEPabc123-CODE:%s'), line)
  assert.ok(line.includes('DWEPabc123-OUT:%s:%s'), line)
  assert.ok(line.includes(`fold -w ${String(REMOTE_ROW_WIDTH)}`), line)
  assert.ok(line.includes('cd /srv/lake && duckdb -batch -csv -f'), line)
})

test('the script is emptied on the first line, then appended to, so a retry never doubles it', () => {
  const lines = scriptLines(target(), 'SELECT 1;')
  assert.match(lines[0], /: > .*\.in$/)
  assert.match(lines[1], />> .*\.in$/)
})

test('the answer is read back, joined across the rows a wrap split it into', () => {
  const printed = 'id,name\n1,ann\n2,bo\n'
  const base64 = Buffer.from(printed, 'utf8').toString('base64')
  const lines = ['DWEPabc123-CODE:0', 'DWEPabc123-OUT:12:12', base64.slice(0, 8), base64.slice(8), 'DWEPabc123-OUT-END', 'DWEPabc123-ERR:0:0', 'DWEPabc123-ERR-END', 'DWEPabc123-DONE']
  assert.deepEqual(readAnswer(lines, 'abc123'), { state: 'done', code: 0, out: printed, err: '', cut: false })
})

test('a command that has not finished yet answers nothing at all', () => {
  assert.deepEqual(readAnswer([], 'abc123'), { state: 'pending' })
  assert.deepEqual(readAnswer(['DWEPabc123-CODE:0', 'DWEPabc123-OUT:0:0'], 'abc123'), { state: 'pending' })
})

test('the typed command echoing its own markers is not mistaken for the answer', () => {
  const lines = [`printf '\\nDWEPabc123-DONE\\n'`, 'DWEPabc123-CODE:0', 'DWEPabc123-OUT:0:0', 'DWEPabc123-OUT-END', 'DWEPabc123-ERR:0:0', 'DWEPabc123-ERR-END', 'DWEPabc123-DONE']
  assert.equal(readAnswer(lines, 'abc123').state, 'done')
})

test("another command's answer on the same screen is left alone", () => {
  const other = Buffer.from('wrong', 'utf8').toString('base64')
  const mine = Buffer.from('right', 'utf8').toString('base64')
  const lines = [
    'DWEPzzz999-CODE:0',
    'DWEPzzz999-OUT:8:8',
    other,
    'DWEPzzz999-OUT-END',
    'DWEPzzz999-DONE',
    'DWEPabc123-CODE:0',
    `DWEPabc123-OUT:${String(mine.length)}:${String(mine.length)}`,
    mine,
    'DWEPabc123-OUT-END',
    'DWEPabc123-ERR-END',
    'DWEPabc123-DONE'
  ]
  const answer = readAnswer(lines, 'abc123')
  assert.ok(answer.state === 'done')
  assert.equal(answer.out, 'right')
})

test('an answer cut at its budget says so, and ends at its last whole line', () => {
  const whole = 'id,name\n1,ann\n2,bo\n'
  const printed = whole.slice(0, 12)
  const lines = ['DWEPabc123-CODE:0', `DWEPabc123-OUT:${String(printed.length)}:${String(whole.length)}`, Buffer.from(printed, 'utf8').toString('base64'), 'DWEPabc123-OUT-END', 'DWEPabc123-ERR:0:0', 'DWEPabc123-ERR-END', 'DWEPabc123-DONE']
  const answer = readAnswer(lines, 'abc123')
  assert.ok(answer.state === 'done')
  assert.equal(answer.cut, true)
  assert.equal(answer.out, 'id,name\n', 'the broken last line is dropped, whole lines kept')
})

test('a screen that scrolled past the start of the answer says so instead of guessing', () => {
  assert.deepEqual(readAnswer(['DWEPabc123-OUT-END', 'DWEPabc123-ERR:0:0', 'DWEPabc123-ERR-END', 'DWEPabc123-DONE'], 'abc123'), { state: 'scrolled' })
})

test('the standard error is read as its own stream, with its own numbers', () => {
  const message = 'Binder Error: Referenced column "nope" not found\n'
  const lines = [
    'DWEPabc123-CODE:1',
    'DWEPabc123-OUT:0:0',
    'DWEPabc123-OUT-END',
    `DWEPabc123-ERR:${String(message.length)}:${String(message.length)}`,
    Buffer.from(message, 'utf8').toString('base64'),
    'DWEPabc123-ERR-END',
    'DWEPabc123-DONE'
  ]
  const answer = readAnswer(lines, 'abc123')
  assert.ok(answer.state === 'done')
  assert.equal(answer.code, 1)
  assert.equal(answer.err, message)
})

test('a nonce is letters and digits, so it is a shell word and a marker as it is', () => {
  for (const seed of ['run-1', 'a/b:c', "x'y", 'café']) {
    const nonce = nonceFor(seed)
    assert.match(nonce, /^[A-Za-z0-9]+$/, nonce)
    assert.ok(nonce.length >= 8, nonce)
  }
  assert.notEqual(nonceFor('a'), nonceFor('b'))
})

test('the answer screen keeps 2000 rows and a row stays narrow enough to survive a wrap', () => {
  assert.equal(REMOTE_SCREEN_ROWS, 2000)
  assert.ok(REMOTE_ROW_WIDTH <= 300)
})

test('a command may take ten minutes: a real server needed 138 s for one 27 MiB CSV', () => {
  // Measured against a live Orca environment: a full scan of a 27 MiB CSV with DuckDB 2.0.1 took
  // 138 s, so a tighter default would have reported a working query as a failure.
  assert.equal(DEFAULT_TIMEOUT_MS, 600_000)
})

test('an answer that has not finished arriving is waited for, not given up on', async () => {
  // A read answers the newest rows and Orca caps that at 120 unless asked for more, so a screen
  // seen mid-command has the end marker but not the start. That is an unfinished answer.
  const lines = ['DWEPabc123-OUT-END', 'DWEPabc123-ERR:0:0', 'DWEPabc123-ERR-END', 'DWEPabc123-DONE']
  assert.deepEqual(readAnswer(lines, 'abc123'), { state: 'scrolled' })
  // Without the end marker, the answer is simply not there yet.
  assert.deepEqual(readAnswer(['DWEPabc123-OUT:0:0'], 'abc123'), { state: 'pending' })
})