// Finding DuckDB on the other machine, run against a real shell so the probe is not just a string.
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { assert, test } from 'orca/testing'
import { chooseEnginePath, engineProbeScript, KNOWN_ENGINE_PATHS, whereItLooked } from './find-engine'
import { printfText } from './channel'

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

/** A shell command line that runs `script` in a shell: what `runLine` does, with `sh` as engine. */
function runInShell(shell: string, script: string, cwd = '/'): string {
  return `printf '%b' ${printfText(script)} | ( cd '${cwd}' && ${shell} )`
}

test('the probe looks in the places an install puts duckdb, the PATH first', () => {
  const script = engineProbeScript()
  assert.match(script, /command -v duckdb/, 'the PATH is asked first')
  for (const where of KNOWN_ENGINE_PATHS) assert.ok(script.includes(where), where)
  // An executable that cannot answer --version is not chosen: a half-install would fail later.
  assert.match(script, /--version/)
  assert.match(script, /\[ -x "\$c" \]/)
})

test('what the probe printed is read as the last absolute path to duckdb', () => {
  assert.equal(chooseEnginePath('/usr/bin/duckdb\n'), '/usr/bin/duckdb')
  // A login shell can print notices before the answer; the answer is the last one.
  assert.equal(chooseEnginePath('Welcome to the machine\n/usr/bin/duckdb\n'), '/usr/bin/duckdb')
  assert.equal(chooseEnginePath('/home/me/.duckdb/cli/latest/duckdb\r\n'), '/home/me/.duckdb/cli/latest/duckdb')
  assert.equal(chooseEnginePath(''), null)
  assert.equal(chooseEnginePath('duckdb: not found'), null)
  // A path that is not duckdb is not the engine.
  assert.equal(chooseEnginePath('/usr/bin/duckdb-utils'), null)
})

test('the message names every place it looked', () => {
  const said = whereItLooked()
  assert.match(said, /\.duckdb\/cli/, said)
  assert.match(said, /\.local\/bin/, said)
  assert.match(said, /login shell/, said)
})

test('a real shell finds a duckdb that is not on its PATH, and refuses one that does not run', () => {
  const shell = shellPath()
  if (shell === null) return
  const root = `/tmp/dw-probe-${String(process.pid)}`
  execFileSync(shell, ['-c', `rm -rf '${root}' && mkdir -p '${root}/home/.duckdb/cli/latest'`], { stdio: 'ignore' })
  const probe = `${root}/probe.sh`
  // Written by the shell itself: `/tmp` is not a path this Node process can open on Windows.
  execFileSync(shell, ['-c', `cat > '${probe}' <<'PROBE_EOF'\n${engineProbeScript()}\nPROBE_EOF`], { stdio: 'ignore' })
  const good = `${root}/home/.duckdb/cli/latest/duckdb`
  // The probe is run with HOME pointed at the stand-in's tree and no PATH at all, so only the
  // known places can answer: that is the case a terminal without the person's startup files hits.
  // `sh` is named by its own path, since the empty PATH is what the test is about.
  const probeAnswer = (): string =>
    execFileSync(shell, ['-c', `env -i HOME='${root}/home' PATH=/nonexistent /bin/sh '${probe}'`], { encoding: 'utf8' })
  try {
    execFileSync(shell, ['-c', `printf '%s\\n' '#!/bin/sh' 'echo "v1.4.3 stand-in"' > '${good}' && chmod +x '${good}'`], { stdio: 'ignore' })
    assert.equal(chooseEnginePath(probeAnswer()), good)

    // Something that is not an executable file is passed over. A directory is used rather than a
    // file with its x bit cleared: Git Bash on Windows keeps the bit whatever chmod says.
    execFileSync(shell, ['-c', `rm -f '${good}' && mkdir -p '${good}'`], { stdio: 'ignore' })
    assert.equal(chooseEnginePath(probeAnswer()), null)

    // So is one that cannot answer its own --version: a half-install would fail later.
    execFileSync(shell, ['-c', `rmdir '${good}' && printf '%s\\n' '#!/bin/sh' 'exit 1' > '${good}' && chmod +x '${good}'`], { stdio: 'ignore' })
    assert.equal(chooseEnginePath(probeAnswer()), null, 'a duckdb that cannot run is not chosen')
  } finally {
    execFileSync(shell, ['-c', `rm -rf '${root}'`], { stdio: 'ignore' })
  }
})

test('the probe is a script the channel can carry', () => {
  // The escaping the channel applies to every script: no real newline survives it.
  assert.equal(printfText(engineProbeScript()).includes('\n'), false)
})
