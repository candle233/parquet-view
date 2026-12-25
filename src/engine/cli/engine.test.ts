// What the CLI engine reads from the executables it starts, and how it asks. The CLI itself is a
// real duckdb binary when there is one; the tests use a stand-in script that prints what it is told.
import { mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import { CliEngine, cellOf, needsShell, parseCsv, parseRows, quoteNonFinite, splitCsvLine } from './engine'
import { EngineError, type RunSpec } from '../types'

const folder = mkdtempSync(path.join(tmpdir(), 'data-workbench-cli-'))

/** A stand-in duckdb fed over stdin like the real `duckdb -batch`: it answers the statements the
 *  engine writes, one JSON object per line, keyed by position (`c0`, `c1`, ...), with no header. */
function fakeCli(): string {
  const script = path.join(folder, 'fake-duckdb.cjs')
  writeFileSync(
    script,
    `// Stand-in DuckDB CLI on stdin: answers the engine's statements.
const say = (line) => process.stdout.write(line + '\\n')
// One row, keyed by position as the engine reads it.
const object = (values) => JSON.stringify(Object.fromEntries(values.map((value, at) => ['c' + at, value])))
const rows = ['ann', 'bo', 'cy']

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  for (;;) {
    const at = buffer.indexOf('\\n')
    if (at < 0) break
    handle(buffer.slice(0, at))
    buffer = buffer.slice(at + 1)
  }
})
process.stdin.on('end', () => process.exit(0))

let table = null
function handle(line) {
  const text = line.trim()
  if (text === '' || text.startsWith('.')) return
  if (text === 'BEGIN;' || text === 'COMMIT;') return
  if (/^SET TimeZone/.test(text)) return
  // The engine's markers: SELECT '<mark>' AS "__dw_mark";
  const mark = /^SELECT '([^']+)' AS "__dw_mark";$/.exec(text)
  if (mark) {
    say(mark[1])
    return
  }
  if (text === 'SELECT 1;') {
    say('1')
    return
  }
  if (/^CREATE OR REPLACE TEMP TABLE (\\w+) AS /.test(text)) {
    table = /^CREATE OR REPLACE TEMP TABLE (\\w+) AS /.exec(text)[1]
    return
  }
  if (/^DELETE FROM dw_/.test(text)) {
    return
  }
  if (/^DROP TABLE/.test(text)) {
    if (table && text.includes(table)) table = null
    return
  }
  if (/fail/i.test(text)) {
    process.stderr.write('Binder Error: Referenced column "nope" not found\\n')
    process.stderr.write('TransactionContext Error: Current transaction is aborted (please ROLLBACK)\\n')
    return
  }
  if (/^COPY /.test(text)) {
    const target = (/ TO '([^']+)' \\(FORMAT/.exec(text)?.[1] ?? '').replace(/\\\\/g, '\\\\')
    require('node:fs').writeFileSync(target, 'a,b\\n' + rows.map((name, at) => at + ',' + name).join('\\n') + '\\n')
    return
  }
  if (/"__dw_described"/.test(text)) {
    // DESCRIBE of a query: two columns, name and type.
    if (/SELECT \\* FROM dw_/.test(text)) {
      say(object(['__dw_row', 'BIGINT', 'YES', null, null]))
      say(object(['id', 'INTEGER', 'YES', null, null]))
      say(object(['name', 'VARCHAR', 'YES', null, null]))
    } else {
      say(object(['id', 'INTEGER', 'YES', null, null]))
      say(object(['name', 'VARCHAR', 'YES', null, null]))
    }
    return
  }
  if (/__dw_n/.test(text)) {
    say(JSON.stringify({ __dw_n: rows.length }))
    return
  }
  if (/"__dw_page"/.test(text)) {
    // A page from the materialized table: honour the LIMIT and the OFFSET.
    const limit = Number((/LIMIT (\\d+)/.exec(text) || [0, '3'])[1])
    const offset = Number((/OFFSET (\\d+)/.exec(text) || [0, '0'])[1])
    for (const name of rows.slice(offset, offset + limit)) say(JSON.stringify({ c0: 1, c1: name }))
    return
  }
  if (/^SUMMARIZE/.test(text)) {
    say(JSON.stringify({ column_name: 'id', column_type: 'INTEGER', count: rows.length }))
    return
  }
  if (/^CREATE TABLE |^INSERT |^ATTACH |^DETACH |^CHECKPOINT /.test(text)) {
    return
  }
}
`
  )
  const shim = path.join(folder, process.platform === 'win32' ? 'duckdb.cmd' : 'duckdb.sh')
  writeFileSync(shim, process.platform === 'win32' ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`)
  if (process.platform !== 'win32') chmodSync(shim, 0o755)
  return shim
}

const spec = (owner: string, runId: string, sql: string): RunSpec => ({ owner, runId, sql, cwd: folder, autoLimit: null, timeZone: 'UTC', dateTimeFormat: 'ISO8601' })

test('a CSV line is split the way DuckDB writes it, doubled quotes and all', () => {
  assert.deepEqual(splitCsvLine('1,ann,true'), ['1', 'ann', 'true'])
  assert.deepEqual(splitCsvLine('1,"Hopper, Grace",x'), ['1', 'Hopper, Grace', 'x'])
  assert.deepEqual(splitCsvLine('1,"say ""hi""",x'), ['1', 'say "hi"', 'x'])
  assert.deepEqual(splitCsvLine('1,,x'), ['1', '', 'x'])
  assert.deepEqual(splitCsvLine(''), [''])
})

test('a page is read as one JSON object per line, keyed by position', () => {
  // Position keys are what keeps a result that names a column twice readable at all.
  const parsed = parseRows('{"c0":1,"c10":"b","c2":null}\n{"c0":2,"c10":"c","c2":""}\n')
  assert.deepEqual(parsed.map(({ row }) => row), [[1, null, 'b'], [2, '', 'c']], 'the keys are read in order, not as text')
  assert.deepEqual(parseRows(''), [])
  // A header line, a notice, or a half-written row is skipped rather than guessed at.
  assert.deepEqual(parseRows('__dw_row\n{"c0":1}\n{"c0":\n').map(({ row }) => row), [[1]])
})

test('a NULL, an empty string and the text NULL are three different values', () => {
  // Measured with DuckDB 2.0.1: CSV prints the first and the third as `NULL`, so a page read as CSV
  // could not tell a missing value from the text "NULL".
  const [row] = parseRows('{"c0":null,"c1":"","c2":"NULL"}\n').map(({ row }) => row.map(cellOf))
  assert.deepEqual(row, [null, '', 'NULL'])
})

test('a wide integer and a decimal stay exact, and a non-finite double arrives as text', () => {
  // JSON has no integer past 2^53 and no NaN, so the engine asks DuckDB for the first two as text
  // and reads the last one as the words it printed. A number JSON can carry stays a number.
  assert.deepEqual(
    parseRows('{"c0":"9007199254740993","c1":"1.23456789012345678","c2":1.5,"c3":"NaN","c4":42}\n').map(({ row }) => row.map(cellOf)),
    [['9007199254740993', '1.23456789012345678', 1.5, 'NaN', 42]]
  )
})

test('a NaN or an Infinity DuckDB printed bare is read as the text it is, never as invalid JSON', () => {
  assert.equal(quoteNonFinite('[{"a":NaN,"b":Infinity,"c":-Infinity,"d":1.5}]'), '[{"a":"NaN","b":"Infinity","c":"-Infinity","d":1.5}]')
  // The person's own text is left alone, including a word that merely contains one of them.
  assert.equal(quoteNonFinite('["NaN","a NaN b","Infinityx"]'), '["NaN","a NaN b","Infinityx"]')
  // A backslash in a string is an escape: the character after it is its text, quote or not.
  assert.equal(quoteNonFinite('["a\\"NaN"]'), '["a\\"NaN"]')
  assert.deepEqual(parseRows('{"c0":NaN}\n').map(({ row }) => row.map(cellOf)), [['NaN']])
})

test('only a wrapper script goes through a shell; anything else is started directly', () => {
  // Node cannot start a .cmd or .bat by itself on Windows, and nothing else needs the shell.
  for (const wrapper of ['duckdb.cmd', 'C:\\tools\\duckdb.CMD', '/opt/duckdb.bat']) assert.equal(needsShell(wrapper), true, wrapper)
  for (const direct of ['duckdb', '/usr/bin/duckdb', 'C:\\tools\\duckdb.exe', '/srv/my lake/duckdb', 'duckdb.sh']) {
    assert.equal(needsShell(direct), false, direct)
  }
})

test('what the CSV reader makes of a header and its rows, an empty cell being NULL', () => {
  // The remote engine still reads CSV, because an SSH answer travels as text through a terminal.
  const parsed = parseCsv('id,name\n1,ann\n2,\n3,cy\n')
  assert.deepEqual(parsed.columns, ['id', 'name'])
  assert.deepEqual(parsed.rows, [['1', 'ann'], ['2', ''], ['3', 'cy']])
  assert.deepEqual(parseCsv(''), { columns: [], rows: [] })
})

test('a shape is read by position, so a name DuckDB quotes or repeats is harmless', async () => {
  const engine = new CliEngine({ cliPath: fakeCli() })
  await engine.run(spec('e1', 'r1', 'SELECT id, name FROM t'))
  assert.deepEqual(
    (await engine.describe('e1', 'r1')).map(({ name, type }) => ({ name, type })),
    [
      { name: 'id', type: 'INTEGER' },
      { name: 'name', type: 'VARCHAR' }
    ]
  )
  await engine.dispose()
})

test('a path that is not there is refused before anything is started', async () => {
  const engine = new CliEngine({ cliPath: path.join(folder, 'missing-duckdb.exe') })
  assert.equal(engine.available(), false)
  const error = await engine.run(spec('e1', 'r1', 'SELECT 1')).catch((caught: unknown) => caught)
  assert.ok(error instanceof EngineError && error.code === 'engine', String(error))
  assert.match((error as EngineError).message, /not at .*missing-duckdb\.exe/)
  await engine.dispose()
})

test('the CLI runs a query and its result is paged from the statements it ran', async () => {
  const engine = new CliEngine({ cliPath: fakeCli() })
  assert.equal(engine.available(), true)
  const outcome = await engine.run(spec('e1', 'r1', 'SELECT id, name FROM t'))
  assert.deepEqual([outcome.rowCount, outcome.columns, outcome.types, outcome.statements], [3, ['id', 'name'], ['INTEGER', 'VARCHAR'], 'captured'])
  const page = await engine.page({ owner: 'e1', runId: 'r1', offset: 1, limit: 5, budgetBytes: 900_000, dateTimeFormat: 'ISO8601' })
  assert.deepEqual(page.columns, ['id', 'name'])
  assert.equal(page.rowCount, 3)
  assert.equal(page.returned, 2)
  assert.equal(page.rows[0][0], 2, 'row numbers follow the offset')
  await engine.dispose()
})

test('says what the CLI said went wrong, and which kind of failure it was', async () => {
  const engine = new CliEngine({ cliPath: fakeCli() })
  const error = await engine.run(spec('e1', 'r1', 'SELECT * FROM (SELECT id, name FROM fail)')).catch((caught: unknown) => caught)
  assert.ok(error instanceof EngineError && error.code === 'sql', String(error))
  assert.match((error as EngineError).message, /Referenced column "nope"/)
  await engine.dispose()
})

test('a cancel stops the process it is running, and a closed owner forgets its results', async () => {
  const engine = new CliEngine({ cliPath: fakeCli() })
  await engine.run(spec('e1', 'r1', 'SELECT 1'))
  await engine.cancel('e1', 'r1')
  await engine.close('e1')
  const error = await engine.page({ owner: 'e1', runId: 'r1', offset: 0, limit: 10, budgetBytes: 900_000, dateTimeFormat: 'ISO8601' }).catch((caught: unknown) => caught)
  assert.ok(error instanceof EngineError && error.code === 'unknown-run', String(error))
  await engine.dispose()
})

/**
 * The real CLI, when this machine has one: `DATA_WORKBENCH_CLI` names it. The stand-in above
 * answers the shape the engine asks for; only a real duckdb.exe proves the shape is the one DuckDB
 * prints. Two measured surprises are pinned here: 2.0.1 writes a NULL and the text NULL as the same
 * `NULL` in CSV, and it writes a non-finite double as the bare word `NaN`, which is not JSON.
 */
const realCli = process.env.DATA_WORKBENCH_CLI ?? ''

test('the real CLI keeps a NULL, an empty string and the text NULL apart', async () => {
  if (realCli === '') return
  const engine = new CliEngine({ cliPath: realCli })
  try {
    await engine.run(spec('e1', 'r1', "SELECT NULL::INTEGER AS n, '' AS e, 'NULL' AS lit, 42 AS i, 9007199254740993::BIGINT AS big"))
    const page = await engine.page({ owner: 'e1', runId: 'r1', offset: 0, limit: 10, budgetBytes: 900_000, dateTimeFormat: 'ISO8601' })
    assert.deepEqual(page.rows[0].slice(1), [null, '', 'NULL', 42, '9007199254740993'])
    assert.deepEqual(page.types, ['INTEGER', 'VARCHAR', 'VARCHAR', 'INTEGER', 'BIGINT'])
  } finally {
    await engine.dispose()
  }
})

test('the real CLI answers a page of a file, sorted and searched where the data is', async () => {
  if (realCli === '') return
  const file = path.join(folder, 'sales.csv')
  writeFileSync(file, 'region,amount\nnorth,10\nsouth,30\nnorth,20\n', 'utf8')
  const engine = new CliEngine({ cliPath: realCli })
  try {
    const outcome = await engine.run(spec('e1', 'r1', `SELECT region, amount FROM '${file.replace(/\\/g, '/')}'`))
    // A CSV column of whole numbers is BIGINT to DuckDB, and its values travel as exact text.
    assert.deepEqual([outcome.rowCount, outcome.columns, outcome.types], [3, ['region', 'amount'], ['VARCHAR', 'BIGINT']])
    const sorted = await engine.page({ owner: 'e1', runId: 'r1', offset: 0, limit: 10, budgetBytes: 900_000, dateTimeFormat: 'ISO8601', sort: [{ column: 'amount', direction: 'desc' }] })
    assert.deepEqual(sorted.rows.map((row) => row[2]), ['30', '20', '10'], 'the engine sorts the numbers, not the text the page shows')
    const searched = await engine.page({ owner: 'e1', runId: 'r1', offset: 0, limit: 10, budgetBytes: 900_000, dateTimeFormat: 'ISO8601', search: 'north' })
    assert.deepEqual([searched.rowCount, searched.returned], [2, 2], 'the count follows the search')
  } finally {
    await engine.dispose()
  }
})

test('the real CLI writes the export where it is asked to', async () => {
  if (realCli === '') return
  const file = path.join(folder, 'export-source.csv')
  writeFileSync(file, 'a,b\n1,x\n2,y\n', 'utf8')
  const target = path.join(folder, 'out.ndjson')
  const engine = new CliEngine({ cliPath: realCli })
  try {
    await engine.run(spec('e1', 'r1', `SELECT * FROM '${file.replace(/\\/g, '/')}'`))
    const { bytes } = await engine.exportRun('e1', 'r1', { path: target, format: 'json' })
    assert.ok(bytes > 0, String(bytes))
    const lines = readFileSync(target, 'utf8').trim().split('\n')
    assert.deepEqual(lines.map((line) => JSON.parse(line)), [{ a: 1, b: 'x' }, { a: 2, b: 'y' }])
  } finally {
    await engine.dispose()
  }
})

test('the real CLI reads Avro by its reader, not by its suffix', async () => {
  if (realCli === '') return
  // Measured with 2.0.1: the suffix mapping covers Parquet, CSV and NDJSON but not Avro, so
  // `FROM 'x.avro'` fails with "No extension found that is capable of reading the file" while
  // `read_avro('x.avro')` reads it. The editor writes the reader for that reason.
  const avro = path.join(folder, 'probe.avro').replace(/\\/g, '/')
  const engine = new CliEngine({ cliPath: realCli })
  try {
    await engine.run(spec('e1', 'w1', `COPY (SELECT 1 AS id, 'ann' AS name UNION ALL SELECT 2, 'bo') TO '${avro}' (FORMAT AVRO);`))
    const bare = await engine.run(spec('e1', 'bare', `SELECT * FROM '${avro}'`)).catch((caught: unknown) => caught)
    assert.ok(bare instanceof EngineError, 'a bare Avro path is expected to fail')
    const outcome = await engine.run(spec('e1', 'reader', `SELECT * FROM read_avro('${avro}')`))
    assert.deepEqual([outcome.rowCount, outcome.columns, outcome.types], [2, ['id', 'name'], ['INTEGER', 'VARCHAR']])
    const page = await engine.page({ owner: 'e1', runId: 'reader', offset: 0, limit: 10, budgetBytes: 900_000, dateTimeFormat: 'ISO8601' })
    assert.deepEqual(page.rows.map((row) => row.slice(1)), [[1, 'ann'], [2, 'bo']])
  } finally {
    await engine.dispose()
  }
})

process.on('exit', () => rmSync(folder, { recursive: true, force: true }))
void readFileSync
