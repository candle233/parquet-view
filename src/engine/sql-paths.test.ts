// Runs src/engine/sql-paths.ts in Node with `orca plugin test`.
import { assert, test } from 'orca/testing'
import { findDataPaths } from './sql-paths'

test('finds the file of a reader call', () => {
  assert.deepEqual(findDataPaths("SELECT * FROM read_parquet('data/a.parquet')"), {
    paths: ['data/a.parquet'],
    dynamic: false
  })
  assert.deepEqual(findDataPaths(`SELECT * FROM read_csv_auto("data/b.csv")`), { paths: [], dynamic: true })
})

test('finds every file of a list and ignores the named options that follow', () => {
  const sql = "SELECT * FROM read_csv(['a.csv', 'b.csv'], delim = ';', header = true, columns = {'x': 'VARCHAR'})"
  assert.deepEqual(findDataPaths(sql), { paths: ['a.csv', 'b.csv'], dynamic: false })
})

test('finds a FROM clause file, a COPY target and an attached database', () => {
  assert.deepEqual(findDataPaths("SELECT count(*) FROM 'x.parquet'"), { paths: ['x.parquet'], dynamic: false })
  assert.deepEqual(findDataPaths("SELECT * FROM t JOIN 'y.parquet' USING (id)"), { paths: ['y.parquet'], dynamic: false })
  assert.deepEqual(findDataPaths("COPY (SELECT 1) TO 'out/result.csv' (FORMAT CSV, HEADER)"), {
    paths: ['out/result.csv'],
    dynamic: false
  })
  assert.deepEqual(findDataPaths("ATTACH 'db/stats.duckdb' AS stats"), { paths: ['db/stats.duckdb'], dynamic: false })
})

test('skips comments and strings that are not file arguments', () => {
  const sql =
    "SELECT 'not a path' AS s, 'read_csv(''no.csv'')' AS q -- read_csv('no.csv')\n" +
    "/* read_parquet('x.parquet') */ FROM t WHERE note = 'to' AND label = 'from'"
  assert.deepEqual(findDataPaths(sql), { paths: [], dynamic: false })
})

test('flags a non-literal argument instead of guessing', () => {
  assert.deepEqual(findDataPaths("SELECT * FROM read_parquet('data/' || name || '.parquet')"), { paths: [], dynamic: true })
  assert.deepEqual(findDataPaths('SELECT * FROM read_parquet($file)'), { paths: [], dynamic: true })
  assert.deepEqual(findDataPaths('SELECT * FROM read_parquet(?)'), { paths: [], dynamic: true })
})

test('keeps glob patterns', () => {
  assert.deepEqual(findDataPaths("SELECT * FROM read_parquet('data/**/*.parquet', union_by_name = true)"), {
    paths: ['data/**/*.parquet'],
    dynamic: false
  })
})
