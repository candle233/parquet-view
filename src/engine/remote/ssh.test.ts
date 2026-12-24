// Tests for direct SSH discovery (~/.ssh/config, Orca host/worktree discovery, virtual workspace IDs),
// SshEngine (remote DuckDB + remote SQLite LIMIT/OFFSET paging without downloading files), and Workbench routing.
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { Workbench } from '../../service'
import { BlockingEngine } from '../blocking/pool'
import {
  decodeSshWorkspaceId,
  discoverOrcaSshSources,
  encodeSshWorkspaceId,
  listAllSshSources,
  parseSshConfig,
  type SshTarget
} from './ssh-discovery'
import { SshEngine, type SshExecResult, type SshRunner } from './ssh-engine'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

test('encodes and decodes direct SSH virtual workspace IDs losslessly', () => {
  const target: SshTarget = { host: '192.0.2.10', user: 'alice', port: 2222, path: '/data/lake/', engine: '/usr/local/bin/duckdb' }
  const id = encodeSshWorkspaceId(target)
  assert.ok(id.startsWith('ssh-direct://'))
  assert.deepEqual(decodeSshWorkspaceId(id), {
    host: '192.0.2.10',
    user: 'alice',
    port: 2222,
    path: '/data/lake',
    engine: '/usr/local/bin/duckdb'
  })
  assert.equal(decodeSshWorkspaceId('local-workspace-id'), null)
})

test('parses OpenSSH config aliases while ignoring wildcards and comments', () => {
  const config = `
    # Global defaults
    Host *
      ServerAliveInterval 60

    Host gpu-box analytics
      HostName 198.51.100.12
      User analyst
      Port 2200

    Host 192.0.2.10
      User bob
  `
  assert.deepEqual(parseSshConfig(config), [
    { alias: 'gpu-box', hostName: '198.51.100.12', user: 'analyst', port: 2200 },
    { alias: 'analytics', hostName: '198.51.100.12', user: 'analyst', port: 2200 },
    { alias: '192.0.2.10', user: 'bob' }
  ])
})

test('discovers Orca SSH hosts and their remote Linux worktrees and merges with ~/.ssh/config', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'data-workbench-sshcfg-'))
  dirs.push(dir)
  const cfgPath = path.join(dir, 'config')
  await writeFile(cfgPath, 'Host 192.0.2.10\n  User alice\nHost extra-box\n  HostName 203.0.113.9\n')

  const mockOrcaCli = async (args: string[]): Promise<string | null> => {
    if (args[0] === 'host') {
      return JSON.stringify({
        result: {
          hosts: [
            { kind: 'local', name: 'this machine' },
            { kind: 'ssh', name: '192.0.2.10', connected: true },
            { kind: 'environment', name: '192.0.2.10', platform: 'linux' },
            { kind: 'ssh', name: 'offline-box', connected: false }
          ]
        }
      })
    }
    if (args[0] === 'worktree' && args.includes('192.0.2.10')) {
      return JSON.stringify({
        result: {
          worktrees: [{ path: '/data/analytics/metrics', displayName: 'metrics' }]
        }
      })
    }
    return null
  }

  const orcaOnly = await discoverOrcaSshSources(mockOrcaCli)
  assert.equal(orcaOnly.length, 2)
  assert.equal(orcaOnly[0].host, '192.0.2.10')
  assert.equal(orcaOnly[0].path, '/data/analytics/metrics')

  const merged = await listAllSshSources({ runOrcaCli: mockOrcaCli, sshConfigPath: cfgPath })
  assert.deepEqual(
    merged.map((s) => `${s.source}:${s.host}:${s.path}`),
    ['orca:192.0.2.10:/data/analytics/metrics', 'orca:offline-box:~', 'ssh-config:extra-box:~']
  )
})

test('SshEngine runs remote DuckDB and SQLite queries with LIMIT/OFFSET paging, filters, stats and zero file download', async () => {
  const calls: { host: string; script: string }[] = []
  const decodeBase64Arg = (script: string): string => {
    const matches = [...script.matchAll(/printf '%s' '?([A-Za-z0-9+/=]+)'? \| base64 -d/g)]
    return matches.length > 0 ? Buffer.from(matches[matches.length - 1][1], 'base64').toString('utf8') : ''
  }

  const mockRunner: SshRunner = {
    async exec(target: SshTarget, shellScript: string): Promise<SshExecResult> {
      calls.push({ host: target.host, script: shellScript })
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
          return { code: 0, out: JSON.stringify({ title: '统计摘要', columns: ['column_name', 'count'], rows: [['id', 100]] }), err: '' }
        }
      }
      // Remote DuckDB SQL script
      const sql = decodeBase64Arg(shellScript)
      if (sql.includes('FROM (DESCRIBE ') && sql.includes('__dw_described')) {
        return {
          code: 0,
          out: '{"c0":"id","c1":"BIGINT","c2":"NO","c3":null,"c4":null}\n{"c0":"val","c1":"DOUBLE","c2":"YES","c3":null,"c4":null}\n',
          err: ''
        }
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

  const target: SshTarget = { host: '192.0.2.10', path: '/data/lake' }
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

  // Remote SQLite query over SSH (no file download!).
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

  // Also verify Workbench routes virtual ssh-direct:// workspace IDs seamlessly!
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
  // package.json is filtered out by remoteKind while huge.parquet and meta.sqlite remain.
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
})
