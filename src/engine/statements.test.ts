// Runs src/engine/statements.ts in Node with `orca plugin test`.
import { assert, test } from 'orca/testing'
import { planStatements } from './statements'

test('plans a single query for the temp table with the auto limit appended', () => {
  const plan = planStatements('SELECT * FROM read_parquet(\'a.parquet\')', { autoLimit: 100 })
  assert.equal(plan.empty, false)
  if (plan.empty) return
  assert.deepEqual(plan.pre, [])
  assert.equal(plan.final, "SELECT * FROM read_parquet('a.parquet')")
  assert.equal(plan.finalKind, 'query')
  assert.equal(plan.limited, true)
  assert.equal(plan.sql, "SELECT * FROM read_parquet('a.parquet') LIMIT 100")
})

test('leaves a query that already has a top-level LIMIT alone', () => {
  const plan = planStatements('SELECT * FROM t LIMIT 5;', { autoLimit: 100 })
  if (plan.empty) throw new Error('expected a plan')
  assert.equal(plan.limited, false)
  assert.equal(plan.sql, 'SELECT * FROM t LIMIT 5')
})

test('appends the limit when LIMIT only appears inside a subquery or a string', () => {
  const inner = planStatements("SELECT * FROM (SELECT * FROM t LIMIT 3) s WHERE note = 'limit'", { autoLimit: 50 })
  if (inner.empty) throw new Error('expected a plan')
  assert.equal(inner.limited, true)
  assert.equal(inner.sql, "SELECT * FROM (SELECT * FROM t LIMIT 3) s WHERE note = 'limit' LIMIT 50")
})

test('does not append a limit when none is configured', () => {
  const plan = planStatements('SELECT 1', { autoLimit: null })
  if (plan.empty) throw new Error('expected a plan')
  assert.equal(plan.limited, false)
  assert.equal(plan.sql, 'SELECT 1')
})

test('runs the statements before the last one plainly and captures only the last', () => {
  const plan = planStatements("SET threads = 1; -- tune\nSELECT 42;", { autoLimit: null })
  if (plan.empty) throw new Error('expected a plan')
  assert.deepEqual(plan.pre, ['SET threads = 1'])
  assert.equal(plan.final, 'SELECT 42')
  assert.equal(plan.finalKind, 'query')
})

test('classifies statements that return no rows as exec', () => {
  for (const sql of [
    'CREATE TABLE t AS SELECT 1',
    'INSERT INTO t VALUES (1)',
    'UPDATE t SET a = 1',
    'DELETE FROM t',
    'SET memory_limit = \'1GB\'',
    'ATTACH \'db.duckdb\'',
    'COPY (SELECT 1) TO \'out.csv\'',
    'BEGIN TRANSACTION',
    'DROP TABLE t',
    'CREATE OR REPLACE VIEW v AS SELECT 1'
  ]) {
    const plan = planStatements(sql, { autoLimit: 10 })
    if (plan.empty) throw new Error(`expected a plan for ${sql}`)
    assert.equal(plan.finalKind, 'exec', sql)
    assert.equal(plan.limited, false, sql)
  }
})

test('treats row-returning statement kinds as queries', () => {
  for (const sql of [
    'SELECT 1',
    'WITH x AS (SELECT 1) SELECT * FROM x',
    "FROM 'a.parquet'",
    'VALUES (1), (2)',
    'TABLE t',
    'PIVOT t ON a USING sum(b)',
    'SHOW TABLES',
    'DESCRIBE SELECT 1',
    'PRAGMA table_info(\'t\')',
    'EXPLAIN SELECT 1',
    '(SELECT 1) UNION ALL (SELECT 2)',
    'CALL dbgen(sf = 0.01)'
  ]) {
    const plan = planStatements(sql, { autoLimit: null })
    if (plan.empty) throw new Error(`expected a plan for ${sql}`)
    assert.equal(plan.finalKind, 'query', sql)
  }
})

test('does not append a limit to statements that return rows but take no LIMIT', () => {
  for (const sql of ['SHOW TABLES', 'DESCRIBE SELECT 1', "PRAGMA table_info('t')", 'SUMMARIZE t', 'CALL dbgen(sf = 0.01)']) {
    const plan = planStatements(sql, { autoLimit: 10 })
    if (plan.empty) throw new Error(`expected a plan for ${sql}`)
    assert.equal(plan.finalKind, 'query', sql)
    assert.equal(plan.limited, false, sql)
    assert.equal(plan.sql, sql)
  }
})

test('ignores semicolons inside strings, quoted identifiers, comments and dollar quotes', () => {
  const sql = "SELECT ';' AS a, \"b;\" AS b -- ;\n/* ; */ , $$;$$ AS c"
  const plan = planStatements(sql, { autoLimit: null })
  if (plan.empty) throw new Error('expected a plan')
  assert.deepEqual(plan.pre, [])
  assert.equal(plan.final, sql)
})

test('drops empty statements between semicolons', () => {
  const plan = planStatements(';; SELECT 1 ; ;', { autoLimit: null })
  if (plan.empty) throw new Error('expected a plan')
  assert.deepEqual(plan.pre, [])
  assert.equal(plan.final, 'SELECT 1')
})

test('returns an empty plan for blank or comment-only input', () => {
  assert.deepEqual(planStatements('   \n-- just a comment\n', { autoLimit: 100 }), { empty: true })
  assert.deepEqual(planStatements('', { autoLimit: 100 }), { empty: true })
})
