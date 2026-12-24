// Runs the real query engine, vendor/duckdb-child.cjs, through the process pool in Node with
// `orca plugin test`. Data files are made in the system temp folder, never inside the plugin.
// The tests share one engine process (it takes about three seconds to start) and run in order.
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'
import { BlockingEngine } from '../src/engine/blocking/pool'
import { EngineError, type RunOutcome, type SqlEngine } from '../src/engine/types'

const CHILD = fileURLToPath(new URL('../vendor/duckdb-child.cjs', import.meta.url))
const OWNER = 'editor-1'

interface RunOptions {
  autoLimit?: number | null
  dateTimeFormat?: string
  timeZone?: string
}

interface Harness {
  engine: BlockingEngine
  cwd: string
  run: (runId: string, sql: string, options?: RunOptions) => Promise<RunOutcome>
  /** Runs and asserts the run captured rows. */
  capture: (runId: string, sql: string, options?: RunOptions) => Promise<RunOutcome>
  /** Captures, then answers the rows of page 1, the row number first in each. */
  first: (runId: string, sql: string, options?: RunOptions & { rows?: number }) => Promise<unknown[][]>
  page: (runId: string, options?: Partial<Parameters<SqlEngine['page']>[0]>) => ReturnType<SqlEngine['page']>
  fails: (runId: string, sql: string) => Promise<EngineError>
}

let shared: Promise<Harness> | null = null

/** One engine for the whole file; disposed by the last test. */
function harness(): Promise<Harness> {
  shared ??= (async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'data-workbench-engine-'))
    const engine = new BlockingEngine({ childPath: CHILD })
    const run = (runId: string, sql: string, options: RunOptions = {}) =>
      engine.run({ owner: OWNER, cwd, runId, sql, autoLimit: options.autoLimit ?? null, timeZone: options.timeZone ?? 'UTC', dateTimeFormat: options.dateTimeFormat ?? 'ISO8601' })
    const page = (runId: string, options: Partial<Parameters<SqlEngine['page']>[0]> = {}) =>
      engine.page({ owner: OWNER, runId, offset: 0, limit: 500, budgetBytes: 900 * 1024, dateTimeFormat: 'ISO8601', ...options })
    const capture = async (runId: string, sql: string, options: RunOptions = {}) => {
      const outcome = await run(runId, sql, options)
      assert.equal(outcome.statements, 'captured', sql)
      return outcome
    }
    const first = async (runId: string, sql: string, options: RunOptions & { rows?: number } = {}) => {
      await capture(runId, sql, options)
      return (await page(runId, { limit: options.rows ?? 500 })).rows
    }
    const fails = async (runId: string, sql: string) => {
      try {
        await run(runId, sql)
      } catch (error) {
        return error as EngineError
      }
      throw new Error(`expected "${sql}" to fail`)
    }
    return { engine, cwd, run, page, capture, first, fails }
  })()
  return shared
}

test('the real engine reads, pages and formats files from the folder it was started in', async () => {
  const h = await harness()
  await writeFile(path.join(h.cwd, 'people.csv'), 'id,name\n1,ann\n2,bo\n')

  // A statement that returns no rows runs for its effect: here, writing a Parquet file.
  const setup = await h.run('setup', "COPY (SELECT i AS id, i * 1.5 AS price, 'name_' || i AS name, (DATE '2024-01-01' + INTERVAL (i % 365) DAY)::DATE AS day FROM range(250) t(i)) TO 'items.parquet' (FORMAT PARQUET)")
  assert.equal(setup.statements, 'executed')

  // Relative paths resolve against the child's folder, the workspace root.
  const run = await h.capture('items', "SELECT * FROM read_parquet('items.parquet') ORDER BY id")
  assert.deepEqual([run.rowCount, run.columns, run.types], [250, ['id', 'price', 'name', 'day'], ['BIGINT', 'DECIMAL(21,1)', 'VARCHAR', 'DATE']])
  const first = await h.page('items', { limit: 100 })
  assert.equal(first.rows.length, 100)
  assert.deepEqual(first.rows[0], [1, '0', '0.0', 'name_0', '2024-01-01'])
  assert.deepEqual(first.rows[99], [100, '99', '148.5', 'name_99', '2024-04-09'])
  const third = await h.page('items', { offset: 200, limit: 100 })
  assert.deepEqual([third.rows.length, third.rowCount, third.shortened], [50, 250, false])
  assert.deepEqual(third.rows[0], [201, '200', '300.0', 'name_200', '2024-07-19'])
  const descending = await h.page('items', { sort: [{ column: 'id', direction: 'desc' }], limit: 2 })
  assert.deepEqual(
    descending.rows.map((row) => row[1]),
    ['249', '248']
  )
  const found = await h.page('items', { search: 'name_12' })
  assert.deepEqual(found.rows.map((row) => row[1]), ['12', '120', '121', '122', '123', '124', '125', '126', '127', '128', '129'])

  // count(*) is a BIGINT, so it travels as exact text like every 64-bit integer.
  assert.deepEqual(await h.first('csv', "SELECT count(*) AS n FROM read_csv('people.csv')"), [[1, '2']])
  assert.deepEqual(await h.first('glob', "SELECT count(*) AS n FROM read_parquet('*.parquet')"), [[1, '250']])
})

test('cells stay exact for the types Arrow would blur', async () => {
  const h = await harness()
  const rows = await h.first(
    'types',
    `SELECT 9223372036854775807::BIGINT AS big, 1.5::DECIMAL(18,3) AS price, 123456789012345678901234567890::HUGEINT AS huge,
            '2026-12-20 01:02:03.123456'::TIMESTAMP AS ts, '2026-12-20 01:02:03.5'::TIMESTAMP AS half, '2026-12-20'::DATE AS day, '12:34:56.789'::TIME AS t,
            {'a': 1, 'b': [1, 2]} AS s, 'abc'::BLOB AS blob, 0.1::REAL AS single, 2.5::DOUBLE AS dbl, true AS flag, NULL AS nothing`
  )
  assert.deepEqual(rows[0], [
    1,
    '9223372036854775807',
    '1.500',
    '123456789012345678901234567890',
    '2026-12-20T01:02:03.123456',
    '2026-12-20T01:02:03.5',
    '2026-12-20',
    '12:34:56.789',
    '{"a":1,"b":[1,2]}',
    '0x616263 (3 bytes)',
    '0.1',
    2.5,
    true,
    null
  ])
})

test('timestamps with a zone print in the configured zone and format', async () => {
  const h = await harness()
  const utc = await h.first('utc', "SELECT '2026-12-20 01:02:03.123456+08:00'::TIMESTAMPTZ AS at", { timeZone: 'UTC' })
  assert.deepEqual(utc[0], [1, '2026-12-19T17:02:03.123456+00:00'])
  const local = await h.first('local', "SELECT '2026-12-20 01:02:03.123456+08:00'::TIMESTAMPTZ AS at", { timeZone: 'America/New_York' })
  assert.deepEqual(local[0], [1, '2026-12-19T12:02:03.123456-05:00'])
  // The format travels with every page request, so a settings change applies without a rerun.
  const custom = await h.capture('custom', "SELECT '2026-12-20 01:02:03'::TIMESTAMP AS at, '2026-12-20'::DATE AS day")
  void custom
  const page = await h.page('custom', { dateTimeFormat: '%Y/%m/%d %H:%M' })
  assert.deepEqual(page.rows[0], [1, '2026/12/20 01:02', '2026/12/20 00:00'])
})

test('the auto limit caps a query and says so', async () => {
  const h = await harness()
  const run = await h.capture('capped', 'SELECT i FROM range(1000) t(i)', { autoLimit: 100 })
  assert.deepEqual([run.rowCount, run.truncated], [100, true])
  const exact = await h.capture('exact', 'SELECT i FROM range(1000) t(i) LIMIT 7', { autoLimit: 100 })
  assert.deepEqual([exact.rowCount, exact.truncated], [7, false])
})

test('results with duplicate column names are captured with the names DuckDB gives them', async () => {
  const h = await harness()
  const run = await h.capture('dupes', "SELECT 1 AS a, 2 AS a, 'x' AS a")
  assert.deepEqual(run.columns, ['a', 'a_1', 'a_2'])
  const page = await h.page('dupes', { sort: [{ column: 'a_1', direction: 'desc' }] })
  assert.deepEqual([page.rows, page.columns, page.types], [[[1, 1, 2, 'x']], ['a', 'a_1', 'a_2'], ['INTEGER', 'INTEGER', 'VARCHAR']])
  // A column named like the row number does not collide with it either.
  const clash = await h.first('clash', 'SELECT 1 AS "__dw_row", 2 AS b')
  assert.deepEqual(clash, [[1, 1, 2]])
})

test('a script keeps its earlier statements and the session keeps what they made', async () => {
  const h = await harness()
  assert.deepEqual(await h.first('script', "SET default_order = 'desc'; SELECT current_setting('default_order') AS o"), [[1, 'DESC']])
  const made = await h.run('made', 'CREATE TEMP TABLE kept AS SELECT 42 AS answer')
  assert.equal(made.statements, 'executed')
  assert.deepEqual(await h.first('kept', 'SELECT * FROM kept'), [[1, 42]])
})

test('errors name the query text, not the wrapper around it', async () => {
  const h = await harness()
  const binder = await h.fails('binder', 'SELECT nope FROM range(3)')
  assert.equal(binder.code, 'sql')
  assert.match(binder.message, /Referenced column "nope" not found/)
  assert.match(binder.message, /LINE 1: SELECT nope FROM range\(3\)/)
  assert.ok(!/__dw_/.test(binder.message), binder.message)

  const parser = await h.fails('parser', 'SELCT 1')
  assert.equal(parser.code, 'sql')
  assert.match(parser.message, /Parser Error|syntax error/i)

  const missing = await h.fails('missing', "SELECT * FROM read_parquet('missing.parquet')")
  assert.equal(missing.code, 'sql')
  assert.match(missing.message, /No files found that match the pattern "missing.parquet"/)
})

test('a result keeps the order its query asked for, top-N queries included', async () => {
  const h = await harness()
  // However many rows a top-N heap holds, the grid shows them in the query's order.
  assert.deepEqual(await h.first('topn', 'SELECT i FROM range(100) t(i) ORDER BY i DESC LIMIT 3'), [[1, '99'], [2, '98'], [3, '97']])
  const ordered = await h.capture('ordered', "SELECT i % 3 AS g, i FROM range(9) t(i) ORDER BY g DESC, i DESC")
  assert.deepEqual([ordered.types, ordered.columns], [['BIGINT', 'BIGINT'], ['g', 'i']])
  assert.deepEqual(
    (await h.page('ordered', { limit: 9 })).rows.map((row) => row[2]),
    ['8', '5', '2', '7', '4', '1', '6', '3', '0']
  )
})

test('a result exports to CSV, Parquet and JSON lines, in its stored order and with its types', async () => {
  const h = await harness()
  await h.capture('export', "SELECT i AS id, i * 1.5 AS price, 'name_' || i AS name FROM range(7) t(i) ORDER BY id DESC")
  // A sort on show does not change what the export holds: it is the result as it was captured.
  await h.page('export', { sort: [{ column: 'id', direction: 'asc' }], limit: 1 })

  const csv = path.join(h.cwd, 'export.csv')
  assert.deepEqual(await h.engine.exportRun(OWNER, 'export', { path: csv, format: 'csv' }), { bytes: (await stat(csv)).size })
  assert.equal(
    await readFile(csv, 'utf8'),
    'id,price,name\n6,9.0,name_6\n5,7.5,name_5\n4,6.0,name_4\n3,4.5,name_3\n2,3.0,name_2\n1,1.5,name_1\n0,0.0,name_0\n'
  )

  // Parquet keeps the stored types; only pages are cast to text.
  const parquet = path.join(h.cwd, 'export.parquet')
  await h.engine.exportRun(OWNER, 'export', { path: parquet, format: 'parquet' })
  const readback = await h.capture('readback', "SELECT id, price, name FROM read_parquet('export.parquet') ORDER BY id ASC")
  assert.deepEqual([readback.types, readback.rowCount], [['BIGINT', 'DECIMAL(21,1)', 'VARCHAR'], 7])
  const firstRows = await h.page('readback', { limit: 2 })
  assert.deepEqual(
    [firstRows.columns, firstRows.types, firstRows.rows],
    [['id', 'price', 'name'], ['BIGINT', 'DECIMAL(21,1)', 'VARCHAR'], [[1, '0', '0.0', 'name_0'], [2, '1', '1.5', 'name_1']]]
  )

  const json = path.join(h.cwd, 'export.json')
  await h.engine.exportRun(OWNER, 'export', { path: json, format: 'json' })
  const lines = (await readFile(json, 'utf8')).trimEnd().split('\n').map((line) => JSON.parse(line) as { id: number; name: string })
  assert.deepEqual(lines.map((line) => [line.id, line.name]), [[6, 'name_6'], [5, 'name_5'], [4, 'name_4'], [3, 'name_3'], [2, 'name_2'], [1, 'name_1'], [0, 'name_0']])
})

test('releases a result, then stops serving its pages, and shuts down cleanly', async () => {
  const h = await harness()
  await h.capture('gone', 'SELECT 1 AS x')
  await h.engine.release(OWNER, 'gone')
  await assert.rejects(h.page('gone'), (error: unknown) => error instanceof EngineError && error.code === 'unknown-run')
  await h.engine.dispose()
  assert.equal(h.engine.childCount, 0)
  await rm(h.cwd, { recursive: true, force: true })
})
