// Runs src/engine/blocking/projection.ts in Node with `orca plugin test`.
import { assert, test } from 'orca/testing'
import { pageProjection, quoteIdent } from './projection'

const col = (name: string, type: string) => ({ name, type })
const cast = (name: string) => `CAST("${name}" AS VARCHAR) AS "${name}"`

test('casts 64-bit integers and decimals to exact text', () => {
  const columns = [
    col('a', 'BIGINT'),
    col('b', 'UBIGINT'),
    col('c', 'HUGEINT'),
    col('d', 'UHUGEINT'),
    col('e', 'DECIMAL(18,3)'),
    col('f', 'DECIMAL')
  ]
  assert.deepEqual(pageProjection(columns), columns.map((c) => cast(c.name)))
})

test('is case-insensitive about type names', () => {
  assert.deepEqual(pageProjection([col('a', 'bigint'), col('b', 'decimal(10,2)')]), [cast('a'), cast('b')])
})

test('keeps small integers, doubles, booleans and text as native JSON values', () => {
  const columns = [
    col('i', 'INTEGER'),
    col('s', 'SMALLINT'),
    col('t', 'TINYINT'),
    col('u', 'USMALLINT'),
    col('v', 'UINTEGER'),
    col('w', 'UTINYINT'),
    col('d', 'DOUBLE'),
    col('b', 'BOOLEAN'),
    col('x', 'VARCHAR')
  ]
  assert.deepEqual(pageProjection(columns), columns.map((c) => `"${c.name}"`))
})

test('prints single-precision floats as DuckDB text so float32 artifacts do not leak', () => {
  assert.deepEqual(pageProjection([col('r', 'REAL')]), [cast('r')])
  assert.deepEqual(pageProjection([col('f', 'FLOAT')]), [cast('f')])
})

test('renders naive timestamps in ISO 8601 with a trimmed fraction', () => {
  assert.deepEqual(pageProjection([col('ts', 'TIMESTAMP')]), [
    `rtrim(rtrim(strftime("ts", '%Y-%m-%dT%H:%M:%S.%f'), '0'), '.') AS "ts"`
  ])
  assert.deepEqual(pageProjection([col('ts', 'TIMESTAMP_NS')]), [
    `rtrim(rtrim(strftime("ts", '%Y-%m-%dT%H:%M:%S.%f'), '0'), '.') AS "ts"`
  ])
})

test('renders timestamps with a time zone as ISO 8601 with a HH:MM offset', () => {
  const text = `(replace(substr(CAST("ts" AS VARCHAR), 1, 19), ' ', 'T') || substr(CAST("ts" AS VARCHAR), 20))`
  assert.deepEqual(pageProjection([col('ts', 'TIMESTAMP WITH TIME ZONE')]), [
    `(CASE WHEN right(${text}, 3) SIMILAR TO '[+-][0-9]{2}' THEN substr(${text}, 1, length(${text}) - 3) || right(${text}, 3) || ':00' ELSE ${text} END) AS "ts"`
  ])
})

test('renders dates and times as text, or with the configured strftime format', () => {
  assert.deepEqual(pageProjection([col('d', 'DATE'), col('t', 'TIME')]), [cast('d'), cast('t')])
  const custom = { dateTimeFormat: '%Y/%m/%d %H:%M' }
  assert.deepEqual(
    pageProjection([col('d', 'DATE'), col('t', 'TIME'), col('ts', 'TIMESTAMP'), col('z', 'TIMESTAMP WITH TIME ZONE')], custom),
    [
      `strftime("d", '%Y/%m/%d %H:%M') AS "d"`,
      cast('t'),
      `strftime("ts", '%Y/%m/%d %H:%M') AS "ts"`,
      `strftime("z", '%Y/%m/%d %H:%M') AS "z"`
    ]
  )
})

test('renders nested values as JSON text', () => {
  const columns = [col('s', 'STRUCT(a INTEGER, b VARCHAR[])'), col('l', 'INTEGER[]'), col('m', 'MAP(VARCHAR, INTEGER)')]
  assert.deepEqual(pageProjection(columns), columns.map((c) => `TO_JSON("${c.name}") AS "${c.name}"`))
})

test('renders blobs as a hex preview with the byte count, cut off past 64 bytes', () => {
  const body = `octet_length("b") <= 64 THEN '0x' || hex("b") ELSE '0x' || substr(hex("b"), 1, 128) || '…' END) || ' (' || octet_length("b") || ' bytes)'`
  assert.deepEqual(pageProjection([col('b', 'BLOB')]), [`(CASE WHEN ${body} AS "b"`])
})

test('quotes identifiers by doubling double quotes', () => {
  assert.equal(quoteIdent('a"b'), '"a""b"')
  assert.equal(quoteIdent('plain'), '"plain"')
  assert.deepEqual(pageProjection([col('x]y', 'INTEGER')]), ['"x]y"'])
})
