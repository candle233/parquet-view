// Runs src/engine/blocking/pool.ts in Node with `orca plugin test`, against test/fixtures/fake-child.cjs.
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, assert, test } from 'orca/testing'
import { BlockingEngine, childRuntimes, type BlockingEngineOptions } from './pool'
import { EngineError } from '../types'

const FIXTURE = fileURLToPath(new URL('../../../test/fixtures/fake-child.cjs', import.meta.url))
const engines: BlockingEngine[] = []
const folders: string[] = []

afterEach(async () => {
  await Promise.all(engines.splice(0).map((engine) => engine.dispose()))
  // On Windows a just-killed child can hold its working directory for a moment; retry briefly.
  await Promise.all(
    folders.splice(0).map(async (folder) => {
      for (let attempt = 0; attempt < 20; attempt++) {
        try {
          await rm(folder, { recursive: true, force: true })
          return
        } catch (error) {
          if (attempt === 19) throw error
          await delay(50)
        }
      }
    })
  )
})

async function workspace(): Promise<string> {
  const folder = await mkdtemp(path.join(tmpdir(), 'data-workbench-pool-'))
  folders.push(folder)
  return folder
}

function engine(options: Partial<BlockingEngineOptions> = {}): BlockingEngine {
  const made = new BlockingEngine({ childPath: FIXTURE, ...options })
  engines.push(made)
  return made
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const spec = (cwd: string, owner: string, runId: string, sql: string) => ({ owner, runId, sql, cwd, autoLimit: null, timeZone: 'UTC', dateTimeFormat: 'ISO8601' })
const pageOf = (owner: string, runId: string, extra: Partial<Parameters<BlockingEngine['page']>[0]> = {}) => ({ owner, runId, offset: 0, limit: 10, budgetBytes: 1_000_000, dateTimeFormat: 'ISO8601', ...extra })
/** True when the error is an engine failure with this code. */
const codeIs = (code: EngineError['code']) => (error: unknown): boolean => error instanceof EngineError && error.code === code

test('runs a query in a child and pages through its result', async () => {
  const cwd = await workspace()
  const pool = engine()
  const run = await pool.run(spec(cwd, 'p1', 'r1', 'SELECT 1'))
  assert.equal(run.rowCount, 3)
  assert.deepEqual([run.columns, run.types], [['a', 'b'], ['INTEGER', 'VARCHAR']])
  const page = await pool.page(pageOf('p1', 'r1', { offset: 1, limit: 2 }))
  assert.deepEqual(page.rows, [[1, 'x'], [2, 'x']])
  assert.equal(page.rowCount, 3)
  assert.equal(page.shortened, false)
  assert.deepEqual(await pool.describe('p1', 'r1'), [
    { name: 'a', type: 'INTEGER' },
    { name: 'b', type: 'VARCHAR' }
  ])
})

test('gives each owner its own child, so one owner\'s long query never delays another\'s paging', async () => {
  const cwd = await workspace()
  const pool = engine()
  const slow = pool.run(spec(cwd, 'p1', 'slow', 'SELECT /* slow1500 */ 1'))
  await pool.run(spec(cwd, 'p2', 'quick', 'SELECT 1'))
  const started = Date.now()
  await pool.page(pageOf('p2', 'quick'))
  const waited = Date.now() - started
  assert.ok(waited < 1000, `the second owner waited ${waited} ms behind the first one's query`)
  await slow
})

test('cancels a running query by killing its child, then serves the owner from a fresh one', async () => {
  const cwd = await workspace()
  const pool = engine()
  const running = pool.run(spec(cwd, 'p1', 'r1', 'SELECT /* slow5000 */ 1'))
  // Expected before the kill: a rejection nobody is listening to yet fails the test as unhandled.
  const stopped = assert.rejects(running, codeIs('cancelled'))
  await delay(150)
  const started = Date.now()
  await pool.cancel('p1', 'r1')
  await stopped
  assert.ok(Date.now() - started < 2000, 'cancelling waited for the query to finish')
  const again = await pool.run(spec(cwd, 'p1', 'r2', 'SELECT 1'))
  assert.equal(again.rowCount, 3)
})

test('a cancel for a query that is not the one running leaves the session and its results alone', async () => {
  const cwd = await workspace()
  const pool = engine()
  await pool.run(spec(cwd, 'p1', 'r1', 'SELECT 1'))
  await pool.cancel('p1', 'still-being-prepared')
  await pool.cancel('nobody', 'r1')
  assert.equal(pool.childCount, 1)
  assert.equal((await pool.page(pageOf('p1', 'r1'))).rowCount, 3)
})

test('a cancel answers at once, and the next run takes the replacement child rather than starting another', async () => {
  const cwd = await workspace()
  const pool = engine({ env: { DATA_WORKBENCH_FAKE_OPEN_MS: '400' } })
  const running = pool.run(spec(cwd, 'p1', 'slow', 'SELECT /* slow5000 */ 1'))
  const stopped = assert.rejects(running, codeIs('cancelled'))
  await delay(700)
  const started = Date.now()
  await pool.cancel('p1', 'slow')
  assert.ok(Date.now() - started < 300, 'the cancel waited for the replacement child to start')
  await stopped
  const again = await pool.run(spec(cwd, 'p1', 'r2', 'SELECT 1'))
  assert.equal(again.rowCount, 3)
  assert.equal(pool.childCount, 1, 'the run and the background warm each started a child')
})

test('a query cancelled while its process is still starting never runs', async () => {
  const cwd = await workspace()
  const pool = engine({ env: { DATA_WORKBENCH_FAKE_OPEN_MS: '400' } })
  const running = pool.run(spec(cwd, 'p1', 'slow', 'SELECT /* slow5000 */ 1'))
  const stopped = assert.rejects(running, codeIs('cancelled'))
  await delay(50)
  const started = Date.now()
  await pool.cancel('p1', 'slow')
  await stopped
  assert.ok(Date.now() - started < 3000, 'the query was allowed to run first')
  assert.equal(pool.childCount, 0)
})

test('an owner that asks nothing for the idle time loses its process and its results', async () => {
  const cwd = await workspace()
  // Long enough that spawning both children under parallel test load cannot race the idle timer.
  const pool = engine({ idleMs: 1500 })
  await pool.run(spec(cwd, 'p1', 'r1', 'SELECT 1'))
  await pool.warm(cwd)
  assert.equal(pool.childCount, 2)
  // Poll until both idle timers have fired instead of racing a fixed sleep.
  const deadline = Date.now() + 5000
  while (pool.childCount > 0 && Date.now() < deadline) await delay(25)
  assert.equal(pool.childCount, 0)
  await assert.rejects(pool.page(pageOf('p1', 'r1')), codeIs('unknown-run'))
})

test('surfaces SQL and memory errors from the child with their kind', async () => {
  const cwd = await workspace()
  const pool = engine()
  await assert.rejects(pool.run(spec(cwd, 'p1', 'r1', 'boom')), (error: unknown) => error instanceof EngineError && error.code === 'sql' && /syntax error/.test(error.message))
  await assert.rejects(pool.run(spec(cwd, 'p1', 'r2', 'oom')), codeIs('memory'))
})

test('reports a run without a result as executed', async () => {
  const cwd = await workspace()
  const pool = engine()
  const run = await pool.run(spec(cwd, 'p1', 'r1', 'exec CREATE TABLE t AS SELECT 1'))
  assert.equal(run.statements, 'executed')
  assert.equal(run.rowCount, 0)
  assert.equal(pool.childCount, 1)
})

test('rejects a page for a run that was released or never ran', async () => {
  const cwd = await workspace()
  const pool = engine()
  await pool.run(spec(cwd, 'p1', 'r1', 'SELECT 1'))
  await pool.page(pageOf('p1', 'r1', { limit: 1 }))
  await pool.release('p1', 'r1')
  await assert.rejects(pool.page(pageOf('p1', 'r1')), codeIs('unknown-run'))
  await assert.rejects(pool.page(pageOf('p1', 'nope')), codeIs('unknown-run'))
  await assert.rejects(pool.page(pageOf('stranger', 'nope')), codeIs('unknown-run'))
})

test('drops a released result but keeps the owner\'s session until it is closed', async () => {
  const cwd = await workspace()
  const pool = engine()
  await pool.run(spec(cwd, 'p1', 'r1', 'SELECT 1'))
  await pool.run(spec(cwd, 'p1', 'r2', 'SELECT 1'))
  assert.equal(pool.childCount, 1)
  await pool.release('p1', 'r1')
  assert.equal(pool.childCount, 1)
  await pool.page(pageOf('p1', 'r2', { limit: 1 }))
  await pool.release('p1', 'r2')
  assert.equal(pool.childCount, 1)
  await pool.close('p1')
  assert.equal(pool.childCount, 0)
})

test('fails a query whose child dies, then recovers on the next run', async () => {
  const cwd = await workspace()
  const pool = engine()
  await assert.rejects(pool.run(spec(cwd, 'p1', 'r1', 'crash')), codeIs('engine-exited'))
  const next = await pool.run(spec(cwd, 'p1', 'r2', 'SELECT 1'))
  assert.equal(next.rowCount, 3)
})

test('reuses a warmed child for the first run from that folder', async () => {
  const cwd = await workspace()
  const pool = engine({ env: { DATA_WORKBENCH_FAKE_OPEN_MS: '400' } })
  await pool.warm(cwd)
  const started = Date.now()
  await pool.run(spec(cwd, 'p1', 'r1', 'SELECT 1'))
  assert.ok(Date.now() - started < 300, 'the warmed child was not reused')
  assert.equal(pool.childCount, 1)
})

test('a run on another folder does not take a child warmed for this one', async () => {
  const first = await workspace()
  const second = await workspace()
  const pool = engine({ env: { DATA_WORKBENCH_FAKE_OPEN_MS: '400' } })
  await pool.warm(first)
  await pool.run(spec(second, 'p2', 'r1', 'SELECT 1'))
  assert.equal(pool.childCount, 2)
})

test('writes a finished run to a file and reports how large it is', async () => {
  const cwd = await workspace()
  const pool = engine()
  await pool.run(spec(cwd, 'p1', 'r1', 'SELECT 1'))
  const target = path.join(cwd, 'exports', 'result.csv')
  const written = await pool.exportRun('p1', 'r1', { path: target, format: 'csv' })
  assert.equal(written.bytes, readFileSync(target, 'utf8').length)
  assert.equal(readFileSync(target, 'utf8'), 'csv:r1:' + 'x'.repeat(1000) + '\n')
  // The result stays on show, and still belongs to its owner only.
  assert.equal((await pool.page(pageOf('p1', 'r1'))).rowCount, 3)
  await assert.rejects(pool.exportRun('stranger', 'r1', { path: target, format: 'csv' }), codeIs('unknown-run'))
  await pool.release('p1', 'r1')
  await assert.rejects(pool.exportRun('p1', 'r1', { path: target, format: 'csv' }), codeIs('unknown-run'))
})

test('reads a data file\'s shape and metadata in the owner\'s process', async () => {
  const cwd = await workspace()
  const pool = engine()
  const parquet = await pool.inspect('p1', cwd, 'data/sales.parquet')
  assert.deepEqual(parquet.schema, { title: 'Columns', columns: ['column_name', 'column_type'], rows: [['a', 'INTEGER'], ['b', 'VARCHAR']] })
  assert.deepEqual(
    parquet.metadata.map((table) => [table.title, table.more]),
    [
      ['Parquet file', 2],
      ['Row groups', undefined]
    ]
  )
  // Something that is not Parquet has a schema and no Parquet metadata.
  assert.deepEqual((await pool.inspect('p1', cwd, 'data/report.csv')).metadata, [])
})

test('kills every child on dispose', async () => {
  const cwd = await workspace()
  const pool = engine()
  await pool.run(spec(cwd, 'p1', 'r1', 'SELECT 1'))
  await pool.run(spec(cwd, 'p2', 'r1', 'SELECT 1'))
  assert.equal(pool.childCount, 2)
  await pool.dispose()
  assert.equal(pool.childCount, 0)
})

test('fails clearly when the child cannot start', async () => {
  const cwd = await workspace()
  const pool = engine({ childPath: path.join(cwd, 'missing-child.cjs') })
  await assert.rejects(pool.run(spec(cwd, 'p1', 'r1', 'SELECT 1')), codeIs('engine'))
})

test('plain Node starts the child with its own executable', () => {
  const node = 'C:\\Program Files\\nodejs\\node.exe'
  const runtimes = childRuntimes({ execPath: node, bun: false, platform: 'win32', env: {}, exists: (file) => file === node })
  assert.deepEqual(runtimes, [{ program: node }, { program: 'node' }])
})

test('inside Bun a missing baked execPath is skipped for Orca installed next to the resources folder', () => {
  const baked = 'C:\\Users\\IDEA\\AppData\\Local\\Programs\\orca\\resources\\runtime\\bun-aot\\orca-runtime.exe'
  const orca = 'C:\\Users\\Other\\Programs\\orca\\Orca.exe'
  const runtimes = childRuntimes({
    execPath: baked,
    bun: true,
    platform: 'win32',
    env: {},
    resourcesPath: 'C:\\Users\\Other\\Programs\\orca\\resources',
    cwd: 'C:\\Users\\Other\\Programs\\orca',
    exists: (file) => file === orca
  })
  assert.deepEqual(runtimes, [{ program: orca, env: { ELECTRON_RUN_AS_NODE: '1' } }, { program: 'node' }])
})

test('an explicit node option is taken as given, with Electron run as Node', () => {
  const electron = 'C:\\Apps\\orca\\Orca.exe'
  assert.deepEqual(childRuntimes({ node: electron, bun: true, env: {}, exists: () => false }), [
    { program: electron, env: { ELECTRON_RUN_AS_NODE: '1' } }
  ])
  assert.deepEqual(childRuntimes({ node: 'node', env: {}, exists: () => false }), [{ program: 'node' }])
})
