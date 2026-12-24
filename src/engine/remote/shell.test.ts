// A shell line for a command run on another machine. The remote end is a shell, so a value that
// came from a person is quoted for it rather than pasted in.
import { assert, test } from 'orca/testing'
import { quoteForShell, remoteCommand } from './shell'

test('a plain word needs no quotes', () => {
  assert.equal(quoteForShell('duckdb'), 'duckdb')
  assert.equal(quoteForShell('/usr/local/bin/duckdb'), '/usr/local/bin/duckdb')
  assert.equal(quoteForShell('a-b_c.d:e/f'), 'a-b_c.d:e/f')
})

test('anything else is single-quoted, with an embedded quote spelled the shell way', () => {
  assert.equal(quoteForShell('my file.sql'), "'my file.sql'")
  assert.equal(quoteForShell("it's"), `'it'\\''s'`)
  assert.equal(quoteForShell('a;rm -rf /'), "'a;rm -rf /'")
  assert.equal(quoteForShell('$HOME'), "'$HOME'")
  assert.equal(quoteForShell(''), "''")
})

test('the command changes into the workspace folder, then runs the engine with the script', () => {
  const line = remoteCommand({ cwd: '/srv/lake', engine: 'duckdb', script: '/tmp/dw/r1.sql' })
  assert.equal(line, 'cd /srv/lake && duckdb -batch -csv -f /tmp/dw/r1.sql')
})

test('a query folder or an engine path with a space is one quoted word', () => {
  assert.equal(
    remoteCommand({ cwd: '/srv/my lake', engine: '/opt/duck db/duckdb', script: '/tmp/a.sql' }),
    "cd '/srv/my lake' && '/opt/duck db/duckdb' -batch -csv -f /tmp/a.sql"
  )
  // Flags of its own travel as their own words.
  assert.equal(
    remoteCommand({ cwd: '/srv', engine: 'python3', args: ['-m', 'duckdb_cli'], script: '/tmp/a.sql' }),
    'cd /srv && python3 -m duckdb_cli /tmp/a.sql'
  )
})

test('the output file of an export is written by the engine, so its path is quoted too', () => {
  assert.equal(
    remoteCommand({ cwd: '/srv', engine: 'duckdb', script: '/tmp/a.sql', output: '/srv/out file.csv' }),
    "cd /srv && duckdb -batch -csv -f /tmp/a.sql > '/srv/out file.csv'"
  )
})
