// The channel run for real: the lines are typed into a POSIX shell, the shell's screen is read
// back through a window that wraps rows the way a terminal pane does, and the answer must be the
// answer. Git Bash is used when it is there; elsewhere the test says so and does nothing.
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import { readAnswer, runLine, scriptLines } from './channel'

/** The shells that can stand in for the other machine's, the nearest first. */
const SHELLS = ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe', '/bin/sh', '/bin/bash']

function shellPath(): string | null {
  for (const candidate of SHELLS) if (!candidate.startsWith('/') && existsSync(candidate)) return candidate
  for (const name of SHELLS.filter((entry) => entry.startsWith('/'))) {
    try {
      execFileSync(name, ['-c', 'true'], { stdio: 'ignore' })
      return name
    } catch {
      continue
    }
  }
  return null
}

/** A shell with a pipe to its standard input and one to its standard output. */
function startShell(shell: string): ChildProcessWithoutNullStreams {
  return spawn(shell, ['-s'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
}

/** A screen that wraps: a row wider than `width` arrives as several rows, the way a pane shows it. */
function wrap(lines: string[], width = 80, rows = 2000): string[] {
  const shown: string[] = []
  for (const line of lines) {
    if (line.length <= width) {
      shown.push(line)
      continue
    }
    for (let at = 0; at < line.length; at += width) shown.push(line.slice(at, at + width))
  }
  return shown.slice(-rows)
}

test('a real shell runs the lines and the answer comes back through a wrapping screen', async () => {
  const shell = shellPath()
  if (shell === null) return
  const child = startShell(shell)
  let screen = ''
  child.stdout.on('data', (chunk: Buffer) => {
    screen += chunk.toString('utf8')
  })
  child.stderr.on('data', (chunk: Buffer) => {
    screen += chunk.toString('utf8')
  })
  const nonce = 'lift01'
  const folder = path.posix.join('/tmp', `dw-test-${String(process.pid)}`)
  const target = { nonce, cwd: '/tmp', engine: 'sh', args: [], script: '', folder }
  // `sh` runs a script with no flags, so the script is written and then handed to it.
  const script = 'printf "id,name\\n1,ann\\n2,bo\\n"'
  try {
    for (const line of scriptLines(target, script)) child.stdin.write(`${line}\n`)
    // `sh file.in` rather than `sh -batch -csv -f`: the engine here is a shell.
    child.stdin.write(`${runLine({ ...target, args: [] }).replace('sh  ', 'sh ')}\n`)
    let answer = readAnswer(wrap(screen.split(/\r?\n/)), nonce)
    const deadline = Date.now() + 15_000
    while (answer.state === 'pending' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50))
      answer = readAnswer(wrap(screen.split(/\r?\n/)), nonce)
    }
    assert.equal(answer.state, 'done', screen)
    assert.ok(answer.state === 'done')
    assert.equal(answer.code, 0, answer.err)
    assert.equal(answer.out, 'id,name\n1,ann\n2,bo\n')
  } finally {
    child.kill()
  }
})

test('a real shell carries a script with quotes, a semicolon and a backslash through intact', async () => {
  const shell = shellPath()
  if (shell === null) return
  const child = startShell(shell)
  let screen = ''
  child.stdout.on('data', (chunk: Buffer) => {
    screen += chunk.toString('utf8')
  })
  const nonce = 'lift02'
  const folder = path.posix.join('/tmp', `dw-test-${String(process.pid)}-b`)
  const target = { nonce, cwd: '/tmp', engine: 'sh', args: [], script: '', folder }
  // Every character a shell would otherwise read as syntax, plus a backslash `printf %b` must keep.
  const script = String.raw`printf '%s\n' "it's; rm -rf /tmp/never" 'a\b' "café"`
  try {
    for (const line of scriptLines(target, script)) child.stdin.write(`${line}\n`)
    child.stdin.write(`${runLine({ ...target, args: [] })}\n`)
    let answer = readAnswer(wrap(screen.split(/\r?\n/)), nonce)
    const deadline = Date.now() + 15_000
    while (answer.state === 'pending' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50))
      answer = readAnswer(wrap(screen.split(/\r?\n/)), nonce)
    }
    assert.equal(answer.state, 'done', screen)
    assert.ok(answer.state === 'done')
    assert.equal(answer.code, 0, answer.err)
    assert.equal(answer.out, `it's; rm -rf /tmp/never\na\\b\ncafé\n`)
  } finally {
    child.kill()
  }
})

test('the run line prints the exit code a failing command had', async () => {
  const shell = shellPath()
  if (shell === null) return
  const child = startShell(shell)
  let screen = ''
  child.stdout.on('data', (chunk: Buffer) => {
    screen += chunk.toString('utf8')
  })
  const nonce = 'lift03'
  const folder = path.posix.join('/tmp', `dw-test-${String(process.pid)}-c`)
  const target = { nonce, cwd: '/tmp', engine: 'sh', args: [], script: '', folder }
  try {
    for (const line of scriptLines(target, 'echo "no such column" >&2; exit 7')) child.stdin.write(`${line}\n`)
    child.stdin.write(`${runLine({ ...target, args: [] })}\n`)
    let answer = readAnswer(wrap(screen.split(/\r?\n/)), nonce)
    const deadline = Date.now() + 15_000
    while (answer.state === 'pending' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50))
      answer = readAnswer(wrap(screen.split(/\r?\n/)), nonce)
    }
    assert.ok(answer.state === 'done', screen)
    assert.equal(answer.code, 7)
    assert.equal(answer.err.trim(), 'no such column')
  } finally {
    child.kill()
  }
})
