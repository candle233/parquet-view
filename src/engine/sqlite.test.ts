// Automated tests for local read-only SQLite engine: schema inspect (without full scan),
// LIMIT/OFFSET batch paging, anti-OOM safety caps, column filters, summary stats, and streaming export.
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, assert, test } from 'orca/testing'
import { SqliteEngine } from './sqlite'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function makeSqliteFixture(rowCount = 2500): Promise<{ dir: string; file: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), 'data-workbench-sqlite-'))
  dirs.push(dir)
  const file = 'sample.sqlite'
  const db = new DatabaseSync(path.join(dir, file))
  db.exec(`
    CREATE TABLE orders (
      id INTEGER PRIMARY KEY,
      region TEXT NOT NULL DEFAULT 'CN',
      amount REAL,
      note TEXT,
      payload BLOB
    );
    CREATE VIEW big_orders AS SELECT id, region, amount FROM orders WHERE amount >= 500;
  `)
  const insert = db.prepare('INSERT INTO orders (id, region, amount, note, payload) VALUES (?, ?, ?, ?, ?)')
  db.exec('BEGIN')
  const regions = ['East', 'North', 'South', 'West']
  for (let i = 1; i <= rowCount; i++) {
    const region = regions[i % regions.length]
    const amount = i % 10 === 0 ? null : i * 1.5
    const note = i % 5 === 0 ? null : `order_${i}`
    const payload = i === 1 ? Buffer.from([0xde, 0xad, 0xbe, 0xef]) : null
    insert.run(i, region, amount, note, payload)
  }
  db.exec('COMMIT')
  db.close()
  return { dir, file }
}

test('SQLite inspect reads tables, columns, nullability, PK and DB metadata without full table scan', async () => {
  const { dir, file } = await makeSqliteFixture(500)
  const engine = new SqliteEngine()
  const inspected = await engine.inspect('owner-1', dir, file)
  assert.equal(inspected.schema.title, 'Columns')
  assert.deepEqual(inspected.schema.columns, ['table_name', 'column_name', 'data_type', 'nullable', 'key', 'default_value'])
  const idRow = inspected.schema.rows.find((r) => r[0] === 'orders' && r[1] === 'id')
  assert.deepEqual(idRow, ['orders', 'id', 'INTEGER', 'YES', 'PK', null])
  const regionRow = inspected.schema.rows.find((r) => r[0] === 'orders' && r[1] === 'region')
  assert.deepEqual(regionRow, ['orders', 'region', 'TEXT', 'NO', null, "'CN'"])
  const tablesMeta = inspected.metadata.find((m) => m.title === 'Tables & Views')
  assert.ok(tablesMeta)
  assert.deepEqual(
    tablesMeta.rows.map((r) => [r[0], r[1]]),
    [
      ['orders', 'table'],
      ['big_orders', 'view']
    ]
  )
  await engine.dispose()
})

test('SQLite enforces autoLimit, safetyLimit, batch offset, LIMIT/OFFSET paging, filters, stats and export', async () => {
  const { dir, file } = await makeSqliteFixture(2500)
  const engine = new SqliteEngine()

  // 1. Auto-LIMIT caps unbounded SELECT at 200 rows and detects truncation accurately.
  const run1 = await engine.run({
    owner: 'owner-1',
    runId: 'r1',
    cwd: dir,
    sql: `-- @sqlite '${file}'\nSELECT id, region, amount, note, payload FROM orders ORDER BY id ASC`,
    autoLimit: 200,
    timeZone: 'UTC',
    dateTimeFormat: 'ISO8601'
  })
  assert.equal(run1.statements, 'captured')
  assert.equal(run1.rowCount, 200)
  assert.equal(run1.truncated, true)
  assert.equal(run1.appliedLimit, 200)
  assert.equal(run1.limitKind, 'auto')

  // 2. Paging + BLOB hex formatting + column filtering + sorting.
  const p1 = await engine.page({ owner: 'owner-1', runId: 'r1', offset: 0, limit: 2, budgetBytes: 900 * 1024, dateTimeFormat: 'ISO8601' })
  assert.equal(p1.rows.length, 2)
  assert.equal(p1.rows[0][5], '0xDEADBEEF (4 bytes)')

  const filtered = await engine.page({
    owner: 'owner-1',
    runId: 'r1',
    offset: 0,
    limit: 50,
    budgetBytes: 900 * 1024,
    dateTimeFormat: 'ISO8601',
    filters: [
      { column: 'region', op: 'eq', value: 'East' },
      { column: 'amount', op: 'is_not_null' },
      { column: 'amount', op: 'gte', value: '200' }
    ],
    sort: [{ column: 'id', direction: 'desc' }]
  })
  assert.ok(filtered.rowCount > 0 && filtered.rowCount < 200)
  assert.equal(filtered.rows[0][2], 'East')
  assert.ok(Number(filtered.rows[0][3]) >= 200)

  // 3. Batch offset walks past the first 200 rows cleanly.
  const run2 = await engine.run({
    owner: 'owner-1',
    runId: 'r2',
    cwd: dir,
    sql: `-- @sqlite '${file}'\nSELECT id, region FROM orders ORDER BY id ASC`,
    autoLimit: 200,
    offset: 200,
    timeZone: 'UTC',
    dateTimeFormat: 'ISO8601'
  })
  assert.equal(run2.appliedOffset, 200)
  assert.equal(run2.truncated, true)
  const p2 = await engine.page({ owner: 'owner-1', runId: 'r2', offset: 0, limit: 1, budgetBytes: 900 * 1024, dateTimeFormat: 'ISO8601' })
  assert.equal(p2.rows[0][1], 201)

  // 4. Hard safety cap protects against unbounded SELECT even when autoLimit is null.
  const runSafe = await engine.run({
    owner: 'owner-1',
    runId: 'r3',
    cwd: dir,
    sql: `-- @sqlite '${file}'\nSELECT id FROM orders`,
    autoLimit: null,
    safetyLimit: 300,
    timeZone: 'UTC',
    dateTimeFormat: 'ISO8601'
  })
  assert.equal(runSafe.rowCount, 300)
  assert.equal(runSafe.truncated, true)
  assert.equal(runSafe.limitKind, 'safety')

  // 5. Describe includes nullability and PK, and Summarize computes per-column statistics.
  const cols = await engine.describe('owner-1', 'r1')
  assert.equal(cols.find((c) => c.name === 'id')?.key, 'PK')
  assert.equal(cols.find((c) => c.name === 'region')?.nullable, 'NO')
  const stats = await engine.summarize('owner-1', 'r1')
  assert.equal(stats.rows.length, 5)
  const amountStats = stats.rows.find((r) => r[0] === 'amount')
  assert.ok(amountStats)
  assert.equal(amountStats[6], 200) // count
  assert.equal(amountStats[7], '10.00%') // 20 of 200 rows are NULL

  // 6. Streaming batched export to CSV & NDJSON.
  const csvPath = path.join(dir, 'out.csv')
  const csvExp = await engine.exportRun('owner-1', 'r1', { path: csvPath, format: 'csv' })
  assert.ok(csvExp.bytes > 0)
  const csvLines = (await readFile(csvPath, 'utf8')).trim().split('\n')
  assert.equal(csvLines.length, 201)

  const jsonPath = path.join(dir, 'out.ndjson')
  const jsonExp = await engine.exportRun('owner-1', 'r1', { path: jsonPath, format: 'json' })
  assert.ok(jsonExp.bytes > 0)
  const jsonLines = (await readFile(jsonPath, 'utf8')).trim().split('\n')
  assert.equal(jsonLines.length, 200)
  assert.equal((JSON.parse(jsonLines[0]) as { id: number }).id, 1)

  await engine.dispose()
})
