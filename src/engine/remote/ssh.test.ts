// Tests for direct remote server discovery (Orca connected environments + saved direct profiles,
// zero ~/.ssh/config reading), OrcaEnvRunner, OpenSshRunner (`ssh -F none`), RemoteTransportRunner,
// SshEngine (remote DuckDB + remote SQLite LIMIT/OFFSET paging without downloading files), and Workbench routing.
import { gzipSync } from 'node:zlib'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import type { SaveSshProfileInput, SshProfile } from '../../protocol'
import { Workbench } from '../../service'
import { BlockingEngine } from '../blocking/pool'
import {
  buildOrcaScriptCommands,
  OrcaEnvRunner,
  parseOrcaTerminalOutput,
  type OrcaCliExec
} from './orca-env-runner'
import {
  decodeSshWorkspaceId,
  discoverOrcaSshSources,
  encodeSshWorkspaceId,
  listAllSshSources,
  sshHostIdOf,
  type SshProfileStore,
  type SshTarget
} from './ssh-discovery'
import {
  buildDirectSshArgs,
  RemoteTransportRunner,
  SshEngine,
  type SshExecResult,
  type SshRunner
} from './ssh-engine'

test('encodes and decodes direct SSH and Orca environment virtual workspace IDs losslessly', () => {
  const directTarget: SshTarget = {
    host: '192.0.2.10',
    user: 'alice',
    port: 2222,
    path: '/data/lake/',
    engine: '/usr/local/bin/duckdb',
    transport: 'ssh',
    identityFile: '~/.ssh/id_ed25519'
  }
  const directId = encodeSshWorkspaceId(directTarget)
  assert.ok(directId.startsWith('ssh-direct://'))
  assert.deepEqual(decodeSshWorkspaceId(directId), {
    host: '192.0.2.10',
    user: 'alice',
    port: 2222,
    path: '/data/lake',
    engine: '/usr/local/bin/duckdb',
    transport: 'ssh',
    identityFile: '~/.ssh/id_ed25519'
  })
  assert.equal(sshHostIdOf(directTarget), 'ssh:alice@192.0.2.10:2222')

  const orcaTarget: SshTarget = {
    host: '198.51.100.12',
    path: '/data/warehouse/',
    transport: 'orca-env',
    environment: '198.51.100.12'
  }
  const orcaId = encodeSshWorkspaceId(orcaTarget)
  assert.deepEqual(decodeSshWorkspaceId(orcaId), {
    host: '198.51.100.12',
    path: '/data/warehouse',
    transport: 'orca-env',
    environment: '198.51.100.12'
  })
  assert.equal(sshHostIdOf(orcaTarget), 'env:198.51.100.12')
  assert.equal(decodeSshWorkspaceId('local-workspace-id'), null)
})

test('buildDirectSshArgs always bypasses ~/.ssh/config via -F none and supports optional private key', () => {
  const plain = buildDirectSshArgs({ host: '192.0.2.10', user: 'alice', port: 2222, path: '/data' })
  const fIndex = plain.indexOf('-F')
  assert.ok(fIndex >= 0 && plain[fIndex + 1] === 'none', `expected -F none in ${plain.join(' ')}`)
  assert.ok(plain.includes('StrictHostKeyChecking=accept-new'))
  assert.ok(plain.includes('alice@192.0.2.10'))
  assert.equal(plain.includes('-i'), false)

  const withKey = buildDirectSshArgs({
    host: '192.0.2.10',
    user: 'bob',
    path: '/data',
    identityFile: '/keys/prod_ed25519'
  })
  const iIndex = withKey.indexOf('-i')
  assert.ok(iIndex >= 0 && withKey[iIndex + 1] === '/keys/prod_ed25519')
  assert.ok(withKey.includes('IdentitiesOnly=yes'))

  // Does not double-prefix user@ if host already includes user@.
  const inlineUser = buildDirectSshArgs({ host: 'alice@192.0.2.10', user: 'alice', path: '~' })
  assert.ok(inlineUser.includes('alice@192.0.2.10'))
  assert.equal(inlineUser.includes('alice@alice@192.0.2.10'), false)
})

test('rejects unsafe SSH targets before they can reach OpenSSH arguments', () => {
  for (const host of ['-oProxyCommand=cmd /c calc', '-F', '.bad', 'bad host', 'host\nnext']) {
    let threw = false
    try {
      buildDirectSshArgs({ host, path: '/data' })
    } catch {
      threw = true
    }
    assert.equal(threw, true, `${host} was accepted`)
  }
  assert.throws(() => buildDirectSshArgs({ host: '192.0.2.10', user: 'bad user', path: '/data' }))
  assert.throws(() => buildDirectSshArgs({ host: '192.0.2.10', identityFile: '-oProxyCommand=x', path: '/data' }))
  assert.throws(() => new SshEngine({ target: { host: '-oProxyCommand=x', path: '/data' }, runner: { exec: async () => ({ code: 0, out: '', err: '' }) } }))

  const args = buildDirectSshArgs({ host: '192.0.2.10', user: 'alice', path: '/data' })
  assert.ok(args.includes('ProxyCommand=none'))
  assert.ok(args.includes('PermitLocalCommand=no'))

  // A crafted virtual workspace id with an option-like host is refused when decoded.
  const crafted = `${'ssh-direct://'}${Buffer.from(JSON.stringify({ host: '-oProxyCommand=x', path: '/data' }), 'utf8').toString('base64url')}`
  assert.equal(decodeSshWorkspaceId(crafted), null)
})

test('saving an SSH profile refuses option-like host, user and key paths', async () => {
  const bench = new Workbench({ engine: new BlockingEngine({ childPath: 'unused' }) })
  const worker = await mountWorker({ default: (orca: OrcaWorkerApi) => bench.register(orca) }, { host: mockHost() })
  for (const input of [
    { host: '-oProxyCommand=cmd /c calc', path: '/data' },
    { host: '192.0.2.10', user: 'bad user', path: '/data' },
    { host: '192.0.2.10', identityFile: '-oProxyCommand=x', path: '/data' }
  ]) {
    await assert.rejects(worker.request('workbench.saveSshProfile', input, { panel: 'ed1' }))
  }
  await worker.deactivate()
})

test('discovers connected Unix Orca remote environments without reading ~/.ssh/config and merges saved direct profiles', async () => {
  const mockOrcaCli = async (args: string[]): Promise<string | null> => {
    if (args[0] === 'host') {
      return JSON.stringify({
        result: {
          hosts: [
            { kind: 'local', name: 'this machine', platform: 'win32' },
            { kind: 'ssh', name: '192.0.2.10', connected: true },
            { kind: 'ssh', name: 'offline-alias', connected: false },
            { kind: 'environment', name: '192.0.2.10', platform: 'linux' },
            { kind: 'environment', name: '198.51.100.12', platform: 'darwin' },
            { kind: 'environment', name: '203.0.113.9', platform: 'win32' },
            { kind: 'environment', name: 'offline-env', platform: 'linux' }
          ]
        }
      })
    }
    if (args[0] === 'worktree' && args.includes('192.0.2.10')) {
      return JSON.stringify({
        ok: true,
        result: {
          worktrees: [{ path: '/data/analytics/metrics', displayName: 'metrics' }]
        }
      })
    }
    if (args[0] === 'worktree' && args.includes('198.51.100.12')) {
      return JSON.stringify({
        ok: true,
        result: { worktrees: [] }
      })
    }
    return null
  }

  const orcaOnly = await discoverOrcaSshSources(mockOrcaCli)
  assert.deepEqual(
    orcaOnly.map((s) => `${s.transport}:${s.environment}:${s.path}`),
    ['orca-env:192.0.2.10:/data/analytics/metrics', 'orca-env:198.51.100.12:~']
  )
  assert.equal(orcaOnly.every((s) => s.source === 'orca' && s.connected === true), true)

  const savedStore: SshProfileStore = {
    async list(): Promise<SshProfile[]> {
      return [
        {
          id: 'saved-1',
          label: 'alice@203.0.113.9:/srv/data',
          host: '203.0.113.9',
          user: 'alice',
          path: '/srv/data',
          transport: 'ssh',
          identityFile: '~/.ssh/id_ed25519'
        }
      ]
    },
    async save(input: SaveSshProfileInput): Promise<SshProfile> {
      return { id: 'saved-2', label: input.host, host: input.host, path: input.path }
    },
    async remove(): Promise<void> {}
  }

  const merged = await listAllSshSources({ profiles: savedStore, runOrcaCli: mockOrcaCli })
  assert.deepEqual(
    merged.map((s) => `${s.source}:${s.transport}:${s.host}:${s.path}`),
    [
      'saved:ssh:203.0.113.9:/srv/data',
      'orca:orca-env:192.0.2.10:/data/analytics/metrics',
      'orca:orca-env:198.51.100.12:~'
    ]
  )
})

test('OrcaEnvRunner builds chunked shell commands, parses wrapped gzip output, pools terminals, and retries exited sessions', async () => {
  const shortCmds = buildOrcaScriptCommands('echo hi', 't1', 'DWEPt1', 1024)
  assert.equal(shortCmds.length, 1)
  assert.ok(shortCmds[0].includes('sh -c'))

  const longScript = `echo "${'x'.repeat(2500)}"`
  const longCmds = buildOrcaScriptCommands(longScript, 't2', 'DWEPt2', 1024)
  assert.ok(longCmds.length >= 4, 'long scripts are split into PTY-safe chunks')

  // Verify wrapped gzipped output + ANSI noise + echoed command line are parsed cleanly.
  const payload = JSON.stringify({ ok: true, rows: ['alpha', 'beta', 'gamma'] })
  const gzB64 = gzipSync(Buffer.from(payload, 'utf8')).toString('base64')
  const errB64 = Buffer.from('minor warning\n', 'utf8').toString('base64')
  const parsed = parseOrcaTerminalOutput(
    [
      `\x1b[32muser@host:~$\x1b[0m ${shortCmds[0]}`,
      'DWEPt1-CODE:0',
      'DWEPt1-OUTGZ',
      gzB64.slice(0, 12),
      `  ${gzB64.slice(12)}  `,
      'DWEPt1-OUTGZ-END',
      'DWEPt1-ERR',
      errB64,
      'DWEPt1-ERR-END',
      'DWEPt1-DONE'
    ],
    'DWEPt1'
  )
  assert.deepEqual(parsed, { state: 'done', code: 0, out: payload, err: 'minor warning\n' })

  // Mock Orca CLI for pooled terminal execution + cursor paging + exited-session recovery + dispose().
  let creates = 0
  let closes = 0
  let currentHandle = ''
  let lastMarker = ''
  let pendingReadStep = 0
  let failNextReadAsExited = false

  const mockCli: OrcaCliExec = async (args) => {
    const sub = `${args[0]} ${args[1]}`
    if (sub === 'terminal create') {
      creates++
      currentHandle = `term_${creates}`
      return { code: 0, out: JSON.stringify({ ok: true, result: { terminal: { handle: currentHandle } } }), err: '' }
    }
    if (sub === 'terminal send') {
      const text = args[args.indexOf('--text') + 1] ?? ''
      const m = /(DWEP[a-f0-9]+)/.exec(text)
      if (m) {
        lastMarker = m[1]
        pendingReadStep = 1
      }
      return { code: 0, out: JSON.stringify({ ok: true }), err: '' }
    }
    if (sub === 'terminal read') {
      if (failNextReadAsExited) {
        failNextReadAsExited = false
        return {
          code: 0,
          out: JSON.stringify({ ok: true, result: { terminal: { handle: currentHandle, status: 'exited', tail: [], nextCursor: 5 } } }),
          err: ''
        }
      }
      if (!args.includes('--cursor')) {
        // Initial cursor probe
        return {
          code: 0,
          out: JSON.stringify({ ok: true, result: { terminal: { handle: currentHandle, status: 'running', tail: ['welcome'], nextCursor: 10, latestCursor: 10 } } }),
          err: ''
        }
      }
      if (pendingReadStep === 1) {
        // First paged chunk (limited: true -> runner drains next cursor immediately)
        pendingReadStep = 2
        const outB64 = gzipSync(Buffer.from('result-from-orca-env\n', 'utf8')).toString('base64')
        return {
          code: 0,
          out: JSON.stringify({
            ok: true,
            result: {
              terminal: {
                handle: currentHandle,
                status: 'running',
                tail: [`${lastMarker}-CODE:0`, `${lastMarker}-OUTGZ`, outB64.slice(0, 10)],
                limited: true,
                nextCursor: 13,
                latestCursor: 18
              }
            }
          }),
          err: ''
        }
      }
      pendingReadStep = 0
      const outB64 = gzipSync(Buffer.from('result-from-orca-env\n', 'utf8')).toString('base64')
      return {
        code: 0,
        out: JSON.stringify({
          ok: true,
          result: {
            terminal: {
              handle: currentHandle,
              status: 'running',
              tail: [outB64.slice(10), `${lastMarker}-OUTGZ-END`, `${lastMarker}-ERR`, `${lastMarker}-ERR-END`, `${lastMarker}-DONE`],
              limited: false,
              nextCursor: 18,
              latestCursor: 18
            }
          }
        }),
        err: ''
      }
    }
    if (sub === 'terminal close') {
      closes++
      return { code: 0, out: JSON.stringify({ ok: true }), err: '' }
    }
    return { code: 1, out: '', err: `unexpected cli args: ${args.join(' ')}` }
  }

  const runner = new OrcaEnvRunner({ runCli: mockCli, sleep: async () => undefined })
  const target: SshTarget = { host: '192.0.2.10', environment: '192.0.2.10', transport: 'orca-env', path: '/data/lake' }

  const r1 = await runner.exec(target, 'echo first')
  assert.deepEqual(r1, { code: 0, out: 'result-from-orca-env\n', err: '' })
  assert.equal(creates, 1)

  // Second call reuses the same pooled terminal (no new `terminal create`).
  const r2 = await runner.exec(target, 'echo second')
  assert.deepEqual(r2, { code: 0, out: 'result-from-orca-env\n', err: '' })
  assert.equal(creates, 1)

  // If the terminal exits unexpectedly, runner drops it and retries once on a fresh terminal.
  failNextReadAsExited = true
  const r3 = await runner.exec(target, 'echo third')
  assert.deepEqual(r3, { code: 0, out: 'result-from-orca-env\n', err: '' })
  assert.equal(creates, 2)

  runner.dispose()
  assert.ok(closes >= 1)
})

test('RemoteTransportRunner dispatches orca-env targets to OrcaEnvRunner and ssh targets to OpenSshRunner', async () => {
  const hits: string[] = []
  const fakeSsh: SshRunner = {
    async exec(target) {
      hits.push(`ssh:${target.host}`)
      return { code: 0, out: 'ssh-ok', err: '' }
    }
  }
  const fakeOrca: SshRunner = {
    async exec(target) {
      hits.push(`orca:${target.environment ?? target.host}`)
      return { code: 0, out: 'orca-ok', err: '' }
    }
  }
  const router = new RemoteTransportRunner({ ssh: fakeSsh, orcaEnv: fakeOrca })
  await router.exec({ host: '192.0.2.10', environment: '192.0.2.10', transport: 'orca-env', path: '/data' }, 'echo 1')
  await router.exec({ host: '198.51.100.12', user: 'alice', transport: 'ssh', path: '/data' }, 'echo 2')
  await router.exec({ host: '203.0.113.9', path: '~' }, 'echo 3')
  assert.deepEqual(hits, ['orca:192.0.2.10', 'ssh:198.51.100.12', 'ssh:203.0.113.9'])
})

test('SshEngine runs remote DuckDB and SQLite queries with LIMIT/OFFSET paging, filters, stats and zero file download', async () => {
  const calls: { host: string; transport?: string; script: string }[] = []
  const decodeBase64Arg = (script: string): string => {
    const matches = [...script.matchAll(/printf '%s' '?([A-Za-z0-9+/=]+)'? \| (?:\$_b64|base64 -d)/g)]
    return matches.length > 0 ? Buffer.from(matches[matches.length - 1][1], 'base64').toString('utf8') : ''
  }

  const mockRunner: SshRunner = {
    async exec(target: SshTarget, shellScript: string): Promise<SshExecResult> {
      calls.push({ host: target.host, transport: target.transport, script: shellScript })
      if (shellScript.includes('command -v duckdb')) {
        return { code: 0, out: '/home/user/.local/bin/duckdb\n', err: '' }
      }
      if (shellScript.includes('find . -mindepth 1')) {
        return {
          code: 0,
          out: '104857600\t./huge.parquet\n2048\t./meta.sqlite\n512\t./package.json\n',
          err: ''
        }
      }
      // Remote SQLite python helper
      if (shellScript.includes('dw_sq_')) {
        const req = JSON.parse(decodeBase64Arg(shellScript)) as { op: string }
        if (req.op === 'inspect') {
          return {
            code: 0,
            out: JSON.stringify({
              schema: { title: 'Columns', columns: ['table_name', 'column_name', 'data_type', 'nullable', 'key', 'default_value'], rows: [['events', 'id', 'INTEGER', 'NO', 'PK', null]] },
              metadata: [{ title: 'Tables & Views', columns: ['name', 'type', 'tbl_name', 'sql'], rows: [['events', 'table', 'events', 'CREATE TABLE events(id INT)']] }]
            }),
            err: ''
          }
        }
        if (req.op === 'run') {
          return { code: 0, out: JSON.stringify({ columns: ['id', 'label'], types: ['INTEGER', 'TEXT'], count: 101 }), err: '' }
        }
        if (req.op === 'page') {
          return { code: 0, out: JSON.stringify({ rows: [[1, 10, 'alpha'], [2, 20, 'beta']], count: 100 }), err: '' }
        }
        if (req.op === 'summarize') {
          return { code: 0, out: JSON.stringify({ title: 'Summary Statistics', columns: ['column_name', 'count'], rows: [['id', 100]] }), err: '' }
        }
      }
      // Remote DuckDB SQL script
      const sql = decodeBase64Arg(shellScript)
      if (sql.includes('FROM (DESCRIBE ') && sql.includes('__dw_described')) {
        let out = '{"c0":"id","c1":"BIGINT","c2":"NO","c3":null,"c4":null}\n{"c0":"val","c1":"DOUBLE","c2":"YES","c3":null,"c4":null}\n'
        if (sql.includes('__DW_RUN_SEP__') && sql.includes('__dw_counted')) {
          assert.ok(sql.includes('LIMIT 101'), `expected LIMIT 101 probe in SQL: ${sql}`)
          out += '__DW_RUN_SEP__\n{"c0":101}\n'
        }
        return { code: 0, out, err: '' }
      }
      if (sql.includes('__dw_counted') && !sql.includes('__dw_page')) {
        // Probe query asks LIMIT 101 -> return 101 to prove truncation detection!
        assert.ok(sql.includes('LIMIT 101'), `expected LIMIT 101 probe in SQL: ${sql}`)
        return { code: 0, out: '{"c0":101}\n', err: '' }
      }
      if (sql.includes('__dw_page')) {
        assert.ok(sql.includes('LIMIT 25 OFFSET 25'), `expected LIMIT 25 OFFSET 25 in SQL: ${sql}`)
        assert.ok(sql.includes('#2 > 50'), `expected column filter in SQL: ${sql}`)
        return {
          code: 0,
          out: '{"c0":"26","c1":55.5}\n{"c0":"27","c1":60.0}\n{"c0":40}\n',
          err: ''
        }
      }
      if (sql.includes('SUMMARIZE')) {
        if (sql.includes('__dw_shape')) {
          return { code: 0, out: '{"c0":"column_name"}\n{"c0":"min"}\n{"c0":"max"}\n', err: '' }
        }
        return { code: 0, out: '{"c0":"id","c1":"1","c2":"100"}\n{"c0":"val","c1":"1.5","c2":"99.5"}\n', err: '' }
      }
      return { code: 0, out: '', err: '' }
    }
  }

  const target: SshTarget = { host: '192.0.2.10', environment: '192.0.2.10', transport: 'orca-env', path: '/data/lake' }
  const sshEngine = new SshEngine({ target, runner: mockRunner })
  const listed = await sshEngine.list('ed1', '/data/lake')
  assert.equal(listed.files.length, 3)

  // Remote DuckDB query on a 100 MiB Parquet file with autoLimit 100.
  const outcome = await sshEngine.run({
    owner: 'ed1',
    runId: 'ssh1',
    cwd: '/data/lake',
    sql: "SELECT * FROM read_parquet('huge.parquet')",
    autoLimit: 100,
    timeZone: 'UTC',
    dateTimeFormat: 'ISO8601'
  })
  assert.equal(outcome.rowCount, 100)
  assert.equal(outcome.truncated, true)
  assert.equal(outcome.appliedLimit, 100)
  assert.equal(outcome.limitKind, 'auto')

  const schema = await sshEngine.describe('ed1', 'ssh1')
  assert.equal(schema[0].nullable, 'NO')
  assert.equal(schema[1].nullable, 'YES')

  const page = await sshEngine.page({
    owner: 'ed1',
    runId: 'ssh1',
    offset: 25,
    limit: 25,
    budgetBytes: 900 * 1024,
    dateTimeFormat: 'ISO8601',
    filters: [{ column: 'val', op: 'gt', value: '50' }]
  })
  assert.deepEqual(page.rows, [[26, '26', 55.5], [27, '27', 60]])
  assert.equal(page.rowCount, 40)

  const stats = await sshEngine.summarize('ed1', 'ssh1')
  assert.equal(stats.rows.length, 2)

  // Remote SQLite query (no file download!).
  const sqInspect = await sshEngine.inspect('ed1', '/data/lake', 'meta.sqlite')
  assert.equal(sqInspect.schema.rows[0][0], 'events')
  const sqRun = await sshEngine.run({
    owner: 'ed1',
    runId: 'ssh-sq1',
    cwd: '/data/lake',
    sql: "-- @sqlite 'meta.sqlite'\nSELECT id, label FROM events",
    autoLimit: 100,
    timeZone: 'UTC',
    dateTimeFormat: 'ISO8601'
  })
  assert.equal(sqRun.rowCount, 100)
  assert.equal(sqRun.truncated, true)
  const sqPage = await sshEngine.page({ owner: 'ed1', runId: 'ssh-sq1', offset: 0, limit: 10, budgetBytes: 900 * 1024, dateTimeFormat: 'ISO8601' })
  assert.deepEqual(sqPage.rows[0], [1, 10, 'alpha'])

  // Also verify Workbench routes virtual ssh-direct:// workspace IDs for Orca environments seamlessly!
  const host = mockHost({ settings: { defaultLimit: 100 } })
  const bench = new Workbench({
    engine: new BlockingEngine({ childPath: 'unused' }),
    sshRunner: mockRunner,
    runOrcaCli: async () => null
  })
  const worker = await mountWorker({ default: (orca: OrcaWorkerApi) => bench.register(orca) }, { host })
  const wsId = encodeSshWorkspaceId(target)
  const filesOut = await worker.request('workbench.files', { workspaceId: wsId }, { panel: 'ed1' })
  assert.equal(filesOut.root, '/data/lake')
  assert.deepEqual(
    filesOut.files.map((f) => [f.path, f.kind]),
    [
      ['huge.parquet', 'parquet'],
      ['meta.sqlite', 'sqlite']
    ]
  )
  await worker.deactivate()
  await sshEngine.dispose()
  assert.ok(calls.length > 0)
  assert.equal(calls[0].transport, 'orca-env')
})
