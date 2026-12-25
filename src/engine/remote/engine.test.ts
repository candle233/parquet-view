// The remote engine against a real shell standing in for the other machine: the terminal is a
// bash process, its screen is its output read as rows, and a pane 80 columns wide wraps them.
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { assert, test } from 'orca/testing'
import { RemoteEngine, type RemoteTerminal, type RemoteTerminals } from './engine'
import { EngineError } from '../types'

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
}/** A terminal that is a shell, its screen its own output wrapped at a pane's width. */
interface ShellScreen extends RemoteTerminal {
  kill(): void
  /** Writes a file inside the shell's own filesystem, so a test can lay out a workspace. */
  writeFile(path: string, text: string): void
}

function shellScreen(shell: string, root: string): ShellScreen {
  const child: ChildProcessWithoutNullStreams = spawn(shell, ['-s'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  let screen = ''
  let read = 0
  child.stdout.on('data', (chunk: Buffer) => {
    screen += chunk.toString('utf8')
  })
  child.stderr.on('data', (chunk: Buffer) => {
    screen += chunk.toString('utf8')
  })
  child.on('error', () => undefined)
  const rows = (): string[] => {
    const lines = screen.split(/\r?\n/)
    const shown: string[] = []
    for (const line of lines) {
      if (line.length <= 80) {
        shown.push(line)
        continue
      }
      for (let at = 0; at < line.length; at += 80) shown.push(line.slice(at, at + 80))
    }
    return shown.slice(-2000)
  }
  return {
    async send(line) {
      child.stdin.write(`${line}\n`)
      // A terminal submits a line and then runs it; the engine polls, so this waits a moment.
      await new Promise((resolve) => setTimeout(resolve, 5))
    },
    async read() {
      const all = rows()
      // `read` answers the newest rows, but a poll must see the whole screen: the answer markers
      // and its own tail are both on it.
      void read
      read = all.length
      return all
    },
    kill() {
      child.kill()
    },
    writeFile(file, text) {
      execFileSync(shell, ['-c', `mkdir -p "$(dirname '${root}/${file}')" && printf '%s' '${text.replace(/'/g, `'\\''`)}' > '${root}/${file}'`], { stdio: 'ignore' })
    }
  }
}

/** A stand-in duckdb on the other machine: it reads the script and answers as the real one does. */
function fakeEngine(root: string, shell: string): string {
  const file = `${root}/fake-duckdb.sh`
  execFileSync(shell, ['-c', `cat > '${file}' <<'EOF'
#!/bin/sh
# Answer from the script it is handed: enough to test the wiring of the remote engine. The answer is
# one JSON object per line keyed by position, as the real engine's scripts ask for.
script=""
while [ $# -gt 0 ]; do
  case "$1" in
    -f) script="$2"; shift 2 ;;
    *) shift ;;
  esac
done
body=$(cat "$script")
# A failing query is refused the way the real engine refuses one, whatever it asked for.
case "$body" in
  *FROM\\ fail*|*fail*)
    printf 'Binder Error: Referenced column "nope" not found\\n' >&2
    exit 1
    ;;
esac
# A data file named in the query that does not exist: DuckDB's own "No files found" refusal.
case "$body" in
  *gone.parquet*)
    printf 'IO Error: No files found that match the pattern "data/gone.parquet"\\n' >&2
    exit 1
    ;;
esac
printf '%s' "$body" | grep -q '__dw_described' && {
  printf '{"c0":"id","c1":"INTEGER"}\\n{"c0":"name","c1":"VARCHAR"}\\n'
  # When the script carries the count too (it asks for both in one command), answer the count
  # after the separator row the engine splits on.
  if printf '%s' "$body" | grep -q '__DW_RUN_SEP__'; then
    printf '__DW_RUN_SEP__\\n{"c0":3}\\n'
  fi
  exit 0
}
printf '%s' "$body" | grep -q '__dw_page' && {
  # The page, then the count of the whole set, as the engine's one script asks for both.
  limit=$(printf '%s' "$body" | sed -n 's/.*LIMIT \\([0-9][0-9]*\\).*/\\1/p' | tail -n 1)
  offset=$(printf '%s' "$body" | sed -n 's/.*OFFSET \\([0-9][0-9]*\\).*/\\1/p' | tail -n 1)
  [ -n "$limit" ] || limit=3
  [ -n "$offset" ] || offset=0
  at=1
  for name in ann bo cy; do
    if [ "$at" -gt "$offset" ] && [ "$at" -le "$((offset + limit))" ]; then
      printf '{"c0":%s,"c1":"%s"}\\n' "$at" "$name"
    fi
    at=$((at + 1))
  done
  printf '{"c0":3}\\n'
  exit 0
}
printf '{"c0":3}\\n'
EOF
chmod +x '${file}'`, ], { stdio: 'ignore' })
  return file
}

const root = (name: string): string => `/tmp/dw-engine-${String(process.pid)}-${name}`

function engineFor(owner: string, shell: string, folder: string): { engine: RemoteEngine; screen: ShellScreen } {
  const screen = shellScreen(shell, folder)
  const terminals: RemoteTerminals = {
    open: () => Promise.resolve(screen),
    close: () => {
      screen.kill()
      return Promise.resolve()
    }
  }
  void owner
  return { engine: new RemoteEngine({ workspaceId: 'ws-remote', engine: fakeEngine(folder, shell), folder: `${folder}/scratch` }, terminals), screen }
}

/** Makes a folder inside the shell's own filesystem, so the paths the test uses are its paths. */
function makeFolder(shell: string, folder: string, inside = ''): void {
  execFileSync(shell, ['-c', `rm -rf '${folder}' && mkdir -p '${folder}${inside}'`], { stdio: 'ignore' })
}

function removeFolder(shell: string, folder: string): void {
  execFileSync(shell, ['-c', `rm -rf '${folder}'`], { stdio: 'ignore' })
}

test('a remote engine with no DuckDB anywhere says where it looked', async () => {
  const shell = shellPath()
  if (shell === null) return
  const folder = root('none')
  makeFolder(shell, folder, '/home')
  execFileSync(shell, ['-c', `mkdir -p '${folder}/scratch'`], { stdio: 'ignore' })
  // A terminal on a machine with no engine anywhere: every known place is empty, so the probe
  // answers nothing and the engine has to say so rather than fail with a shell error.
  const screen = shellScreen(shell, folder)
  const engine = new RemoteEngine(
    { workspaceId: 'ws-remote', engine: '', folder: `${folder}/scratch`, timeoutMs: 15_000 },
    {
      open: () =>
        Promise.resolve({
          send: (line) => screen.send(line),
          read: (maxRows) => screen.read(maxRows)
        }),
      close: () => {
        screen.kill()
        return Promise.resolve()
      }
    }
  )
  try {
    const error = await engine.run(spec('e6', 'r1', 'SELECT 1', folder)).catch((caught: unknown) => caught)
    assert.ok(error instanceof EngineError, String(error))
    assert.match(error.message, /not installed/i)
    // The hint names the places, so a person knows what to do rather than just that it failed.
    assert.match(error.hint ?? '', /\.duckdb\/cli/, error.hint)
  } finally {
    await engine.close('e6')
    removeFolder(shell, folder)
  }
})

const spec = (owner: string, runId: string, sql: string, cwd: string) => ({ owner, runId, sql, cwd, autoLimit: null, timeZone: 'UTC', dateTimeFormat: 'ISO8601' })

test('a remote query is answered, paged and exported through the shell where the data is', async () => {
  const shell = shellPath()
  if (shell === null) return
  const folder = root('main')
  makeFolder(shell, folder)
  const { engine, screen } = engineFor('e1', shell, folder)
  try {
    const outcome = await engine.run(spec('e1', 'r1', 'SELECT id, name FROM t', folder))
    assert.deepEqual([outcome.rowCount, outcome.columns, outcome.types, outcome.statements], [3, ['id', 'name'], ['INTEGER', 'VARCHAR'], 'captured'])
    const page = await engine.page({ owner: 'e1', runId: 'r1', offset: 1, limit: 5, budgetBytes: 900_000, dateTimeFormat: 'ISO8601' })
    assert.deepEqual(page.columns, ['id', 'name'])
    assert.equal(page.rowCount, 3)
    assert.equal(page.rows[0][0], 2, 'row numbers follow the offset')
    const described = await engine.describe('e1', 'r1')
    assert.deepEqual(described, [{ name: 'id', type: 'INTEGER' }, { name: 'name', type: 'VARCHAR' }])
  } finally {
    await engine.close('e1')
    removeFolder(shell, folder)
  }
})

test("says what the engine on the other machine said went wrong", async () => {
  const shell = shellPath()
  if (shell === null) return
  const folder = root('fail')
  makeFolder(shell, folder)
  const { engine } = engineFor('e2', shell, folder)
  try {
    const error = await engine.run(spec('e2', 'r1', 'SELECT * FROM (SELECT id FROM fail)', folder)).catch((caught: unknown) => caught)
    assert.ok(error instanceof EngineError && error.code === 'sql', String(error))
    assert.match((error as EngineError).message, /Referenced column "nope"/)
  } finally {
    await engine.close('e2')
    removeFolder(shell, folder)
  }
})

test('a file the query reads that is not there is named before the engine runs', async () => {
  const shell = shellPath()
  if (shell === null) return
  const folder = root('missing')
  makeFolder(shell, folder)
  const { engine } = engineFor('e3', shell, folder)
  try {
    const error = await engine.run(spec('e3', 'r1', "SELECT * FROM 'data/gone.parquet'", folder)).catch((caught: unknown) => caught)
    assert.ok(error instanceof EngineError && error.code === 'sql', String(error))
    assert.match((error as EngineError).message, /data\/gone\.parquet/)
    assert.match((error as EngineError).hint ?? '', /Relative paths resolve from the workspace root/)
  } finally {
    await engine.close('e3')
    removeFolder(shell, folder)
  }
})

test('the files of the workspace on the other machine are listed with their sizes', async () => {
  const shell = shellPath()
  if (shell === null) return
  const folder = root('files')
  makeFolder(shell, folder, '/data')
  const { engine, screen } = engineFor('e4', shell, folder)
  try {
    screen.writeFile('data/sales.parquet', 'abcd')
    screen.writeFile('data/notes.txt', 'no')
    screen.writeFile('node_modules/x/y.csv', 'no')
    const listing = await engine.list('e4', folder)
    assert.deepEqual(listing.files, [{ path: 'data/sales.parquet', size: 4 }])
  } finally {
    await engine.close('e4')
    removeFolder(shell, folder)
  }
})

