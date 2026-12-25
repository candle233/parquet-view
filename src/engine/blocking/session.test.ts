// Runs src/engine/blocking/session.ts in Node with `orca plugin test`. DuckDB itself is replaced by
// a connection that records the SQL it is given and answers from a small script; the real engine is
// exercised by test/integration.test.ts.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import { DuckSession, type DuckBindings, type QueryResult, type SessionFailure } from './session'

class FakeDuck implements DuckBindings {
  readonly statements: string[] = []
  version = 'v0.fake'
  count = 3
  /** Rows the fake answers a page with, as a function of the LIMIT it asks for. */
  pageRows: (limit: number) => Record<string, unknown>[] = (limit) =>
    Array.from({ length: Math.min(limit, this.count) }, (_, at) => ({ __dw_row: at + 1, a: at, b: `row ${at}` }))
  /** Returns an error to throw for a statement, or null to answer normally. The first CREATE TEMP TABLE fails once when told to. */
  failNextCreate: Error | null = null
  failEverythingMatching: RegExp | null = null
  /** Thrown when the fake is asked to DESCRIBE: the query's own error. */
  describeError: Error | null = null
  instantiated = false
  /** Tables the fake created through the rename form; their columns are dw_c<n>. */
  readonly renamed = new Set<string>()

  instantiate(): Promise<unknown> {
    this.instantiated = true
    return Promise.resolve()
  }
  open(): void {}
  getVersion(): string {
    return this.version
  }
  connect(): { query(sql: string): QueryResult } {
    return { query: (sql) => this.query(sql) }
  }
  query(sql: string): QueryResult {
    this.statements.push(sql)
    if (this.failNextCreate && /^CREATE TEMP TABLE/.test(sql)) {
      const error = this.failNextCreate
      this.failNextCreate = null
      throw error
    }
    if (this.failEverythingMatching && this.failEverythingMatching.test(sql)) throw new Error('Parser Error: syntax error at or near "WHERE"')
    if (/^COPY /.test(sql)) {
      // Writes what DuckDB would, to the path the statement names (its backslashes are doubled).
      const target = (/ TO '([^']+)' \(FORMAT/.exec(sql)?.[1] ?? '').replace(/\\\\/g, '\\')
      mkdirSync(path.dirname(target), { recursive: true })
      writeFileSync(target, `a,b\n${Array.from({ length: this.count }, (_, at) => `${at},row ${at}`).join('\n')}\n`)
      return { columns: ['Count'], types: ['BIGINT'], numRows: 1, get: () => ({ Count: this.count }) }
    }
    const renamedCreate = /^CREATE TEMP TABLE (dw_\w+) AS .+COLUMNS\(\*\)/.exec(sql)
    if (renamedCreate) this.renamed.add(renamedCreate[1])
    if (/^CREATE TEMP TABLE/.test(sql) || /^DROP TABLE/.test(sql) || /^SET /.test(sql)) {
      return { columns: ['Count'], types: ['BIGINT'], numRows: 1, get: () => ({ Count: 3n }) }
    }
    if (/^SELECT CAST\(count\(\*\) AS DOUBLE\) AS n/.test(sql)) {
      return { columns: ['n'], types: ['DOUBLE'], numRows: 1, get: () => ({ n: this.count }) }
    }
    if (/^PRAGMA table_info/.test(sql)) {
      const table = /PRAGMA table_info\('(\w+)'\)/.exec(sql)?.[1] ?? ''
      const rows = this.renamed.has(table)
        ? [
            { cid: 0, name: '__dw_row', type: 'BIGINT' },
            { cid: 1, name: 'dw_c0', type: 'INTEGER' },
            { cid: 2, name: 'dw_c1', type: 'INTEGER' }
          ]
        : [
            { cid: 0, name: '__dw_row', type: 'BIGINT' },
            { cid: 1, name: 'a', type: 'INTEGER' },
            { cid: 2, name: 'b', type: 'VARCHAR' }
          ]
      return { columns: ['cid', 'name', 'type'], types: ['INTEGER', 'VARCHAR', 'VARCHAR'], numRows: rows.length, get: (at) => rows[at] }
    }
    if (/^DESCRIBE /.test(sql)) {
      if (this.describeError) throw this.describeError
      const rows = [
        { column_name: 'a', column_type: 'INTEGER' },
        { column_name: 'a', column_type: 'INTEGER' }
      ]
      return { columns: ['column_name', 'column_type'], types: ['VARCHAR', 'VARCHAR'], numRows: rows.length, get: (at) => rows[at] }
    }
    const limit = Number((/LIMIT (\d+)/.exec(sql) ?? [0, '0'])[1])
    const rows = this.pageRows(limit)
    return { columns: ['a', 'b'], types: ['INTEGER', 'VARCHAR'], numRows: rows.length, get: (at) => rows[at] }
  }
}

async function harness(): Promise<{ duck: FakeDuck; session: DuckSession }> {
  const duck = new FakeDuck()
  const session = new DuckSession(duck)
  await session.open()
  return { duck, session }
}

const run = (session: DuckSession, sql: string, options: Partial<Parameters<DuckSession['run']>[0]> = {}) =>
  session.run({ runId: 'r1', sql, autoLimit: null, timeZone: 'UTC', dateTimeFormat: 'ISO8601', ...options })
const page = (session: DuckSession, options: Partial<Parameters<DuckSession['page']>[0]> = {}) =>
  session.page({ runId: 'r1', offset: 0, limit: 100, budgetBytes: 900_000, dateTimeFormat: 'ISO8601', ...options })
const failure = async (promise: Promise<unknown>): Promise<SessionFailure> => {
  try {
    await promise
  } catch (error) {
    return error as SessionFailure
  }
  throw new Error('expected the call to fail')
}

test('instantiates DuckDB with lossless Arrow casts, explicit limits, and connects', async () => {
  const { duck } = await harness()
  assert.equal(duck.instantiated, true)
  assert.deepEqual(duck.statements, ["SET TimeZone = 'UTC'", "SET memory_limit = '3GiB'", 'SET threads = 1'])
})

test('captures the final query into a numbered result table and reports its shape', async () => {
  const { duck, session } = await harness()
  const answer = await run(session, 'SELECT 1 AS a, \'b\' AS b;')
  assert.deepEqual(
    { ...answer, elapsedMs: 0 },
    { op: 'run', rowCount: 3, columnCount: 2, columns: ['a', 'b'], types: ['INTEGER', 'VARCHAR'], statements: 'captured', truncated: false, limitKind: 'none', elapsedMs: 0 }
  )
  assert.deepEqual(duck.statements.slice(4, 7), [
    // As the query is written, so that its own ORDER BY is the one DuckDB keeps...
    "CREATE TEMP TABLE dw_stage_r1 AS SELECT 1 AS a, 'b' AS b",
    // ...and only then are the rows numbered, in that order.
    'CREATE TEMP TABLE dw_r1 AS SELECT row_number() OVER () AS "__dw_row", * FROM dw_stage_r1',
    'DROP TABLE dw_stage_r1'
  ])
})

test('runs the statements before the last one plainly, in order, before capturing the last', async () => {
  const { duck, session } = await harness()
  await run(session, 'SET threads = 1; -- tune\nSELECT 42;')
  assert.deepEqual(duck.statements.slice(3, 5), ["SET TimeZone = 'UTC'", 'SET threads = 1'])
})

test('sets the session time zone for every run', async () => {
  const { duck, session } = await harness()
  await run(session, 'SELECT 1', { timeZone: 'America/New_York' })
  assert.equal(duck.statements[3], "SET TimeZone = 'America/New_York'")
})

test('runs a statement without rows for its effect', async () => {
  const { duck, session } = await harness()
  const answer = await run(session, 'CREATE TABLE t AS SELECT 1')
  assert.equal(answer.statements, 'executed')
  assert.equal(answer.rowCount, 0)
  assert.ok(duck.statements.includes('CREATE TABLE t AS SELECT 1'))
  assert.equal(duck.statements.some((sql) => /^CREATE TEMP TABLE/.test(sql)), false)
})

test('marks a result that reached the auto limit as truncated', async () => {
  const { duck, session } = await harness()
  // Probe fetches autoLimit + 1 rows; seeing 4 rows for autoLimit 3 proves truncation and trims to 3.
  duck.count = 4
  const answer = await run(session, 'SELECT * FROM t', { autoLimit: 3 })
  assert.equal(answer.truncated, true)
  assert.equal(answer.rowCount, 3)
  assert.equal(answer.appliedLimit, 3)
  assert.equal(answer.limitKind, 'auto')
})

test('renames the columns when the result has duplicate names', async () => {
  const { duck, session } = await harness()
  duck.failNextCreate = new Error('Binder Error: Duplicate column name "a" in table')
  const answer = await run(session, 'SELECT 1 AS a, 2 AS a')
  assert.deepEqual(answer.columns, ['a', 'a'])
  const rename = duck.statements.find((sql) => /COLUMNS\(\*\) AS \(c -> 'dw_c' \|\| c\.index\)/.test(sql))
  assert.ok(rename, duck.statements.join('\n'))
  const pageSql = () => duck.statements.at(-1) ?? ''
  // The editor knows the column by the name it shows, not by the one the table stores.
  await session.page({ runId: 'r1', offset: 0, limit: 5, budgetBytes: 900_000, dateTimeFormat: 'ISO8601', sort: [{ column: 'a', direction: 'desc' }] })
  assert.ok(pageSql().includes('SELECT CAST("__dw_row" AS INTEGER) AS "__dw_row", "dw_c0", "dw_c1" FROM (SELECT * FROM dw_r1'), pageSql())
  assert.ok(pageSql().endsWith('ORDER BY "dw_c0" DESC, "__dw_row" ASC LIMIT 5 OFFSET 0) AS "__dw_page"'), pageSql())
})

test('captures a statement no table can be created from as written by selecting from it instead', async () => {
  const { duck, session } = await harness()
  duck.failNextCreate = new Error('Parser Error: syntax error at or near "SHOW"')
  const answer = await run(session, 'SHOW TABLES')
  assert.equal(answer.statements, 'captured')
  assert.deepEqual(duck.statements.slice(4, 7), [
    'CREATE TEMP TABLE dw_stage_r1 AS SHOW TABLES',
    // The statement binds on its own, so it is the table creation that DuckDB could not parse.
    'DESCRIBE SHOW TABLES',
    'CREATE TEMP TABLE dw_r1 AS SELECT row_number() OVER () AS "__dw_row", * FROM (SHOW TABLES) AS "__dw_source"'
  ])
  assert.equal(duck.statements.some((sql) => /FROM dw_stage_r1/.test(sql)), false, 'nothing was staged to number')
  assert.equal(duck.statements.some((sql) => /^DROP TABLE/.test(sql)), false, 'nothing was staged to drop')
})

test('runs a statement plainly when neither form can be parsed', async () => {
  const { duck, session } = await harness()
  duck.failEverythingMatching = /^CREATE TEMP TABLE/
  const answer = await run(session, 'SELECT 1', { autoLimit: 5 })
  assert.equal(answer.statements, 'executed')
  assert.deepEqual(duck.statements.slice(3), [
    "SET TimeZone = 'UTC'",
    'CREATE TEMP TABLE dw_stage_r1 AS SELECT 1 LIMIT 6',
    // The query alone binds, so the statements around it are what DuckDB could not parse.
    'DESCRIBE SELECT 1 LIMIT 5',
    'CREATE TEMP TABLE dw_r1 AS SELECT row_number() OVER () AS "__dw_row", * FROM (SELECT 1 LIMIT 6) AS "__dw_source"',
    'SELECT 1 LIMIT 5'
  ])
})

test('reports the query\'s own error unchanged, without trying anything else', async () => {
  const { duck, session } = await harness()
  duck.failNextCreate = new Error('Parser Error: syntax error at or near "WHERE"')
  duck.describeError = new Error('Parser Error: syntax error at or near "WHERE"')
  const error = await failure(run(session, 'SELECT FROM WHERE'))
  assert.equal(error.kind, 'sql')
  assert.equal(error.message, 'Parser Error: syntax error at or near "WHERE"')
  assert.deepEqual(duck.statements.slice(3), ["SET TimeZone = 'UTC'", 'CREATE TEMP TABLE dw_stage_r1 AS SELECT FROM WHERE', 'DESCRIBE SELECT FROM WHERE'])
})

test('points a binder error at the query text, without the DESCRIBE the check used', async () => {
  const { duck, session } = await harness()
  duck.failNextCreate = new Error('Binder Error: Referenced column "nope" not found in FROM clause!\n\nLINE 1: CREATE TEMP TABLE dw_r1 AS SELECT row_number() OVER () AS "__dw_row", * FROM (SELECT nope FROM t)\n                                                        ^')
  duck.describeError = new Error('Binder Error: Referenced column "nope" not found in FROM clause!\n\nLINE 1: DESCRIBE SELECT nope FROM t\n                      ^')
  const error = await failure(run(session, 'SELECT nope FROM t'))
  assert.equal(error.kind, 'sql')
  assert.equal(error.message, 'Binder Error: Referenced column "nope" not found in FROM clause!\n\nLINE 1: SELECT nope FROM t\n             ^')
})

test('classifies an out-of-memory failure and says what to do', async () => {
  const { duck, session } = await harness()
  duck.failNextCreate = new Error('Out of Memory Error: Allocation failure')
  const error = await failure(run(session, 'SELECT * FROM huge ORDER BY x'))
  assert.equal(error.kind, 'memory')
  assert.match(error.hint ?? '', /DuckDB CLI|narrower/i)
})

test('refuses input it cannot use', async () => {
  const { session } = await harness()
  assert.equal((await failure(run(session, 'SELECT 1', { runId: '../x' }))).kind, 'bad-request')
  assert.equal((await failure(run(session, '   -- nothing\n'))).kind, 'bad-request')
  await run(session, 'SELECT 1')
  assert.equal((await failure(page(session, { limit: 0 }))).kind, 'bad-request')
  assert.equal((await failure(page(session, { offset: -1 }))).kind, 'bad-request')
  assert.equal((await failure(page(session, { runId: 'nope' }))).kind, 'bad-request')
  assert.equal((await failure(page(session, { sort: [{ column: 'nope', direction: 'asc' }] }))).kind, 'bad-request')
})

test('pages the stored rows in order and returns cells as text-safe values', async () => {
  const { session } = await harness()
  await run(session, 'SELECT 1')
  const answer = await page(session, { limit: 2 })
  assert.deepEqual(answer.rows, [[1, 0, 'row 0'], [2, 1, 'row 1']])
  assert.equal(answer.rowCount, 3)
  assert.equal(answer.returned, 2)
  assert.equal(answer.shortened, false)
})

test('prints numbers Arrow cannot carry as JSON as text', async () => {
  const { duck, session } = await harness()
  duck.pageRows = () => [{ __dw_row: 1, a: Number.NaN, b: Number.POSITIVE_INFINITY }]
  await run(session, 'SELECT 1')
  const answer = await page(session)
  assert.deepEqual(answer.rows, [[1, 'NaN', 'Infinity']])
})

test('cuts a page once its JSON would exceed the budget and says so', async () => {
  const { duck, session } = await harness()
  const filler = 'x'.repeat(10_000)
  duck.pageRows = (limit) => Array.from({ length: limit }, (_, at) => ({ __dw_row: at + 1, a: at, b: filler }))
  await run(session, 'SELECT 1')
  const answer = await page(session, { limit: 100, budgetBytes: 50_000 })
  assert.equal(answer.returned, 4)
  assert.equal(answer.shortened, true)
  assert.equal(answer.rowCount, 3)
})

test('filters and sorts on the stored columns in a subquery, before they are cast to text', async () => {
  const { duck, session } = await harness()
  await run(session, 'SELECT 1')
  duck.count = 1
  const answer = await page(session, { search: "O'Neil_%", sort: [{ column: 'b', direction: 'desc' }] })
  // One SELECT would make `ORDER BY "b"` resolve to the output column aliased "b" and sort text.
  assert.equal(
    duck.statements.at(-1),
    `SELECT CAST("__dw_row" AS INTEGER) AS "__dw_row", "a", "b" FROM (SELECT * FROM dw_r1 WHERE strpos(lower(CAST("a" AS VARCHAR)), lower('O''Neil_%')) > 0 OR strpos(lower(CAST("b" AS VARCHAR)), lower('O''Neil_%')) > 0 ORDER BY "b" DESC, "__dw_row" ASC LIMIT 100 OFFSET 0) AS "__dw_page"`
  )
  assert.equal(answer.rowCount, 1)
})

test('writes a finished result to a file, in the order the pages show it', async () => {
  const { duck, session } = await harness()
  await run(session, 'SELECT 1')
  const folder = mkdtempSync(path.join(tmpdir(), 'data-workbench-session-'))
  const target = path.join(folder, 'nested dir', 'out.csv')
  const answer = await session.exportRun({ runId: 'r1', path: target, format: 'csv' })
  const sql = duck.statements.at(-1) ?? ''
  assert.ok(sql.startsWith('COPY (SELECT "a", "b" FROM dw_r1 ORDER BY "__dw_row" ASC) TO '), sql)
  assert.ok(sql.includes('nested dir'), 'the folder in the path is kept')
  assert.ok(sql.endsWith("' (FORMAT csv, HEADER true)"), sql)
  assert.equal(answer.op, 'export')
  assert.equal(answer.bytes, statSync(target).size)
  assert.ok(readFileSync(target, 'utf8').startsWith('a,b\n0,row 0'))
  rmSync(folder, { recursive: true, force: true })
})

test('an export keeps the stored types when written as Parquet, and is one object per line as JSON', async () => {
  const { duck, session } = await harness()
  await run(session, 'SELECT 1')
  const first = path.join(tmpdir(), 'data-workbench-session-test.parquet')
  const second = path.join(tmpdir(), 'data-workbench-session-test.json')
  await session.exportRun({ runId: 'r1', path: first, format: 'parquet' })
  await session.exportRun({ runId: 'r1', path: second, format: 'json' })
  assert.deepEqual(
    duck.statements.slice(-2).map((sql) => sql.slice(sql.indexOf(' (FORMAT'))),
    [' (FORMAT parquet)', ' (FORMAT json)']
  )
  rmSync(first, { force: true })
  rmSync(second, { force: true })
})

test('refuses an export of an unknown run, or in a format DuckDB cannot write', async () => {
  const { session } = await harness()
  await run(session, 'SELECT 1')
  assert.equal((await failure(session.exportRun({ runId: 'nope', path: 'x.csv', format: 'csv' }))).kind, 'bad-request')
  assert.equal((await failure(session.exportRun({ runId: 'r1', path: 'x.xlsx', format: 'xlsx' }))).kind, 'bad-request')
})

test('drops the result table on release and forgets the run', async () => {
  const { duck, session } = await harness()
  await run(session, 'SELECT 1')
  await session.release('r1')
  assert.ok(duck.statements.includes('DROP TABLE IF EXISTS dw_r1'))
  assert.equal((await failure(page(session))).kind, 'bad-request')
})

test('keeps at most twelve results, dropping the oldest', async () => {
  const { duck, session } = await harness()
  for (let at = 0; at < 13; at++) await run(session, 'SELECT 1', { runId: `r${at}` })
  assert.equal(duck.statements.filter((sql) => sql === 'DROP TABLE IF EXISTS dw_r0').length, 1)
  assert.equal((await failure(page(session, { runId: 'r0' }))).kind, 'bad-request')
  assert.equal((await page(session, { runId: 'r12' })).rowCount, 3)
})
