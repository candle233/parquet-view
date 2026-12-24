import { assert, test } from 'orca/testing'
import { cellText, formatBytes, formatCount, formatMs, isNumericType, kindLabel, pageToTsv, readerFor, sqlText, workspaceChoiceLabel } from './format'

test('every kind of data file gets a reader, because a bare path is not readable for all of them', () => {
  // Measured with DuckDB 2.0.1: `SELECT * FROM 'x.avro'` fails with "No extension found that is
  // capable of reading the file", while `read_avro('x.avro')` reads it. The suffix mapping covers
  // Parquet, CSV and NDJSON but not Avro, so the reader is always named.
  assert.equal(readerFor('avro'), 'read_avro')
  assert.equal(readerFor('parquet'), 'read_parquet')
  assert.equal(readerFor('csv'), 'read_csv_auto')
  assert.equal(readerFor('json'), 'read_json_auto')
})

test('a path in SQL is one literal, whatever quotes it holds', () => {
  assert.equal(sqlText('data/sales.parquet'), "'data/sales.parquet'")
  assert.equal(sqlText("it's/a file.csv"), "'it''s/a file.csv'")
  assert.equal(sqlText('a"b.parquet'), `'a"b.parquet'`, 'a double quote needs nothing')
})

test('a page copies as tab-separated text that spreadsheets read', () => {
  const text = pageToTsv({
    columns: ['id', 'name', 'note'],
    rows: [
      [1, 1, 'Ada', 'plain'],
      [2, 2, 'Grace "Amazing" Hopper', 'a\tb'],
      [3, 3, null, 'two\nlines']
    ]
  })
  assert.equal(text, 'id\tname\tnote\n1\tAda\tplain\n2\t"Grace ""Amazing"" Hopper"\t"a\tb"\n3\t\t"two\nlines"')
})

test('a page without rows still has its header', () => {
  assert.equal(pageToTsv({ columns: ['a', 'b'], rows: [] }), 'a\tb')
})

test('a cell reads as text: null is spelled out, numbers exactly as they came', () => {
  assert.deepEqual(
    [cellText(null), cellText(12.5), cellText(true), cellText('a,b'), cellText(1e21), cellText(0), cellText('')],
    ['NULL', '12.5', 'true', 'a,b', '1e+21', '0', '']
  )
})

test('file sizes read in the unit people expect', () => {
  assert.deepEqual(
    [0, 999, 1024, 1536, 300 * 1024 * 1024, 1022.6 * 1024 * 1024, 5 * 1024 ** 3, -1].map(formatBytes),
    ['0 B', '999 B', '1.0 KiB', '1.5 KiB', '300.0 MiB', '1022.6 MiB', '5.0 GiB', '0 B']
  )
})

test('durations drop what is zero', () => {
  assert.deepEqual(
    [0, 4, 999, 1000, 1234, 59_940, 60_000, 125_000, 3_600_000, 3_725_000, 86_400_000].map(formatMs),
    ['0 ms', '4 ms', '999 ms', '1.0 s', '1.2 s', '59.9 s', '1 min', '2 min 5 s', '1 h', '1 h 2 min 5 s', '24 h']
  )
})

test('counts are grouped, and file kinds have readable names', () => {
  assert.deepEqual([0, 999, 1000, 1_234_567, 1_000_000_000].map(formatCount), ['0', '999', '1,000', '1,234,567', '1,000,000,000'])
  assert.deepEqual(
    ['parquet', 'csv', 'json', 'avro', 'sqlite', 'duckdb'].map((kind) => kindLabel(kind as 'parquet')),
    ['Parquet', 'CSV / TSV', 'JSON / NDJSON', 'Avro', 'SQLite', 'DuckDB']
  )
})

test('numeric columns are told apart from the rest, so their cells can line up right', () => {
  const numeric = ['INTEGER', 'BIGINT', 'UBIGINT', 'HUGEINT', 'DECIMAL(18,3)', 'NUMERIC(10,2)', 'DOUBLE', 'FLOAT', 'REAL', 'TINYINT', 'SMALLINT', 'INT128', 'UINTEGER']
  const other = ['VARCHAR', 'TEXT', 'BOOLEAN', 'DATE', 'TIMESTAMP', 'TIMESTAMPTZ', 'TIME', 'INTERVAL', 'BLOB', 'UUID', 'INTEGER[]', 'STRUCT(a INTEGER)', 'DECIMAL(18,3)[]', 'VARCHAR(20)', '']
  assert.deepEqual(numeric.filter((type) => !isNumericType(type)), [])
  assert.deepEqual(other.filter(isNumericType), [])
})

test('disambiguates workspace choice labels so multiple main branches are distinguishable', () => {
  assert.equal(workspaceChoiceLabel('main', 'C:\\Projects\\parquet_view'), 'parquet_view · main')
  assert.equal(workspaceChoiceLabel('main', 'D:/sample-app/'), 'sample-app · main')
  assert.equal(workspaceChoiceLabel('demo', 'C:\\Projects\\work\\demo'), 'demo')
  assert.equal(workspaceChoiceLabel('', '/data/lake'), 'lake')
})
