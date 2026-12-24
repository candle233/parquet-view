// Finding a workspace's data files on another machine, and reading the answer back.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import { parseRemoteListing, remoteFindCommand, remoteKind, remoteListingCommand } from './files'

const SHELLS = ['C:\\Program Files\\Git\\bin\\bash.exe', '/bin/sh']

function shellPath(): string | null {
  for (const candidate of SHELLS) {
    if (candidate.startsWith('/')) {
      try {
        execFileSync(candidate, ['-c', 'true'], { stdio: 'ignore' })
        return candidate
      } catch {
        continue
      }
    } else if (existsSync(candidate)) return candidate
  }
  return null
}

test('the walk skips build folders and dot-folders, and lists the kinds the workbench reads', () => {
  const command = remoteFindCommand()
  for (const name of ['node_modules', 'dist', 'target', '__pycache__', 'venv', 'coverage', 'build']) {
    assert.ok(command.includes(`-name ${name}`), name)
  }
  for (const pattern of ['*.parquet', '*.csv', '*.tsv', '*.ndjson', '*.jsonl', '*.avro']) {
    assert.ok(command.includes(`'${pattern}'`), pattern)
  }
  assert.ok(command.includes('-prune'), 'a skipped folder is not walked into')
  assert.ok(command.includes("-name '.*'"), 'a dot-folder is skipped as a class')
  // Without this the start folder matches `-name '.*'` and the whole walk finds nothing.
  assert.ok(command.includes('-mindepth 1'), command)
})

test('the listing pairs every path with its size, and a walk cut at the cap says so', () => {
  const text = '41\t./data/sales.parquet\n0\t./data/empty.csv\n'
  assert.deepEqual(parseRemoteListing(text, 10), { files: [{ path: 'data/sales.parquet', size: 41 }, { path: 'data/empty.csv', size: 0 }], truncated: false })
  const many = Array.from({ length: 4 }, (_, at) => `${String(at)}\t./f${String(at)}.csv`).join('\n')
  assert.deepEqual(parseRemoteListing(many, 3), { files: [{ path: 'f0.csv', size: 0 }, { path: 'f1.csv', size: 1 }, { path: 'f2.csv', size: 2 }], truncated: true })
})

test('a path with a space or a tab in its size line is still read as one path', () => {
  const text = '7\t./my data/a file.csv\n'
  assert.deepEqual(parseRemoteListing(text), { files: [{ path: 'my data/a file.csv', size: 7 }], truncated: false })
})

test('a line a shell printed oddly is dropped rather than guessed at', () => {
  assert.deepEqual(parseRemoteListing('not a size line\n\n\t\n'), { files: [], truncated: false })
})

test('the kind comes from the name, as the local listing names kinds', () => {
  assert.equal(remoteKind('a.parquet'), 'parquet')
  assert.equal(remoteKind('A.PQ'), 'parquet')
  assert.equal(remoteKind('b.tsv'), 'csv')
  assert.equal(remoteKind('c.jsonl'), 'json')
  assert.equal(remoteKind('d.avro'), 'avro')
  assert.equal(remoteKind('e.json'), 'json')
  assert.equal(remoteKind('package.json'), null)
  assert.equal(remoteKind('data.sqlite'), 'sqlite')
  assert.equal(remoteKind('lake.duckdb'), 'duckdb')
  assert.equal(remoteKind('f.parquet.bak'), null)
})

test('the listing command asks for one more than it keeps, uses fast GNU find -printf with POSIX fallback, and skips cache/venv dirs', () => {
  const cmd = remoteListingCommand({ maxFiles: 50 })
  assert.ok(cmd.includes('head -n 51'))
  assert.ok(cmd.includes("-printf '%s\\t%p\\n'"), 'uses single-process GNU find -printf when available')
  assert.ok(cmd.includes('wc -c'), 'retains portable POSIX wc -c fallback')
  assert.ok(cmd.includes('-name .venv') || cmd.includes("-name '.venv'"))
  assert.ok(cmd.includes('-name cache'))
})

test('a real shell finds the data files of a folder and reports their sizes', () => {
  const shell = shellPath()
  if (shell === null) return
  // Written inside the shell's own filesystem: a Windows path handed to a POSIX shell is not a
  // path that shell can read, so the folder is made where the shell can write.
  const root = process.platform === 'win32' ? `/tmp/dw-find-${String(process.pid)}` : mkdtempSync(path.join(tmpdir(), 'dw-find-'))
  try {
    const write = (relative: string, text: string): void => {
      execFileSync(shell, ['-c', `mkdir -p "$(dirname '${root}/${relative}')" && printf '%s' '${text}' > '${root}/${relative}'`], { stdio: 'ignore' })
    }
    write('data/sales.parquet', 'abcd')
    write('data/notes.txt', 'ignored')
    write('node_modules/pkg/data.csv', 'ignored')
    write('.git/objects/x.parquet', 'ignored')
    const printed = execFileSync(shell, ['-c', `cd '${root}' && ${remoteListingCommand()}`], { encoding: 'utf8' })
    assert.deepEqual(parseRemoteListing(printed).files, [{ path: 'data/sales.parquet', size: 4 }])
  } finally {
    execFileSync(shell, ['-c', `rm -rf '${root}'`], { stdio: 'ignore' })
    if (process.platform !== 'win32') rmSync(root, { recursive: true, force: true })
  }
})
