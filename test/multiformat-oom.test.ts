// End-to-end integration tests with the REAL bundled DuckDB WASM engine (`vendor/duckdb-child.cjs`)
// and REAL local SQLite engine (`node:sqlite`), proving:
// 1. Large 100,000-row Parquet file LIMIT/OFFSET batch paging & anti-OOM safety cap (no full load).
// 2. Multi-format support: Parquet, CSV/TSV, JSON/NDJSON, DuckDB (.duckdb), and SQLite (.sqlite).
// 3. Schema nullability, column filtering, SUMMARIZE statistics, and current-page CSV/JSON/TSV export.
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'
import { pageToCsv, pageToJson, pageToTsv } from '../editor/format'
import { BlockingEngine } from '../src/engine/blocking/pool'
import { CliEngine } from '../src/engine/cli/engine'
import { listDataFiles } from '../src/engine/files'
import { SqliteEngine } from '../src/engine/sqlite'
import { EngineError } from '../src/engine/types'

const CHILD = fileURLToPath(new URL('../vendor/duckdb-child.cjs', import.meta.url))
const OWNER = 'multi-test'

test('end-to-end multi-format viewing, 100k-row Parquet LIMIT batch paging, filters, stats, and page export', async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'data-workbench-multi-'))
  const duck = new BlockingEngine({ childPath: CHILD })
  const sqlite = new SqliteEngine()
  try {
    // Prepare fixtures: CSV, TSV, JSON array, NDJSON, package.json (config), SQLite DB, DuckDB DB, and 100k-row Parquet.
    await writeFile(path.join(cwd, 'metrics.csv'), 'id,region,score\n1,east,91.5\n2,west,\n3,east,88.0\n')
    await writeFile(path.join(cwd, 'events.tsv'), 'id\tkind\n10\tclick\n20\tbuy\n')
    await writeFile(path.join(cwd, 'records.json'), JSON.stringify([{ id: 1, tag: 'a', ok: true }, { id: 2, tag: 'b', ok: false }]))
    await writeFile(path.join(cwd, 'stream.ndjson'), '{"id":1,"v":10}\n{"id":2,"v":20}\n')
    await writeFile(path.join(cwd, 'package.json'), '{"name":"ignored-config"}')

    const db = new DatabaseSync(path.join(cwd, 'local.sqlite'))
    db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, age INTEGER);')
    db.exec("INSERT INTO users VALUES (1, 'Alice', 30), (2, 'Bob', NULL), (3, 'Carol', 25);")
    db.close()

    // Create a 100,000-row Parquet file + a persistent .duckdb file via DuckDB.
    await duck.run({
      owner: OWNER,
      runId: 'mk_parquet',
      cwd,
      sql: "COPY (SELECT i AS id, 'grp_' || (i % 10) AS grp, CASE WHEN i % 20 = 0 THEN NULL ELSE i * 0.5 END AS val FROM range(100000) t(i)) TO 'large_100k.parquet' (FORMAT PARQUET)",
      autoLimit: null,
      timeZone: 'UTC',
      dateTimeFormat: 'ISO8601'
    })
    // Create a persistent .duckdb file using DuckDB CLI when available, or a placeholder for listing.
    const cliPath = process.env.DATA_WORKBENCH_CLI?.trim() ?? ''
    const hasCli = cliPath !== '' && existsSync(cliPath)
    const cli = hasCli ? new CliEngine({ cliPath }) : null
    if (cli) {
      await cli.run({
        owner: 'builder',
        runId: 'mk_duckdb',
        cwd,
        sql: "ATTACH 'warehouse.duckdb' AS w; CREATE TABLE w.products (sku VARCHAR NOT NULL, price DECIMAL(10,2)); INSERT INTO w.products VALUES ('A1', 12.50), ('B2', 99.00); CHECKPOINT w; DETACH w;",
        autoLimit: null,
        timeZone: 'UTC',
        dateTimeFormat: 'ISO8601'
      })
    } else {
      await writeFile(path.join(cwd, 'warehouse.duckdb'), '')
    }

    // 1. Directory listing recognizes all data formats and skips package.json.
    const listing = await listDataFiles(cwd)
    assert.deepEqual(
      listing.files.map((f) => [f.path, f.kind]),
      [
        ['events.tsv', 'csv'],
        ['large_100k.parquet', 'parquet'],
        ['local.sqlite', 'sqlite'],
        ['metrics.csv', 'csv'],
        ['records.json', 'json'],
        ['stream.ndjson', 'json'],
        ['warehouse.duckdb', 'duckdb']
      ]
    )

    // 2. Large 100k-row Parquet file: autoLimit caps at 200 rows (never loads 100k rows!), detects truncation accurately.
    const batch1 = await duck.run({
      owner: OWNER,
      runId: 'big1',
      cwd,
      sql: "SELECT * FROM read_parquet('large_100k.parquet') ORDER BY id ASC",
      autoLimit: 200,
      timeZone: 'UTC',
      dateTimeFormat: 'ISO8601'
    })
    assert.equal(batch1.rowCount, 200)
    assert.equal(batch1.truncated, true)
    assert.equal(batch1.appliedLimit, 200)
    assert.equal(batch1.limitKind, 'auto')

    // Walk to batch 2 (OFFSET 200) without loading the full 100k file.
    const batch2 = await duck.run({
      owner: OWNER,
      runId: 'big2',
      cwd,
      sql: "SELECT * FROM read_parquet('large_100k.parquet') ORDER BY id ASC",
      autoLimit: 200,
      offset: 200,
      timeZone: 'UTC',
      dateTimeFormat: 'ISO8601'
    })
    assert.equal(batch2.appliedOffset, 200)
    assert.equal(batch2.truncated, true)
    const b2p1 = await duck.page({ owner: OWNER, runId: 'big2', offset: 0, limit: 2, budgetBytes: 900 * 1024, dateTimeFormat: 'ISO8601' })
    assert.equal(b2p1.rows[0][1], '200')
    assert.equal(b2p1.rows[1][1], '201')

    // Safety cap when autoLimit is disabled still prevents unbounded OOM scan.
    const safeRun = await duck.run({
      owner: OWNER,
      runId: 'big_safe',
      cwd,
      sql: "SELECT * FROM read_parquet('large_100k.parquet')",
      autoLimit: null,
      safetyLimit: 350,
      timeZone: 'UTC',
      dateTimeFormat: 'ISO8601'
    })
    assert.equal(safeRun.rowCount, 350)
    assert.equal(safeRun.truncated, true)
    assert.equal(safeRun.limitKind, 'safety')

    // Exact count == limit must NOT falsely report truncated.
    const exactRun = await duck.run({
      owner: OWNER,
      runId: 'exact_json',
      cwd,
      sql: "SELECT * FROM read_json_auto('records.json')",
      autoLimit: 2,
      timeZone: 'UTC',
      dateTimeFormat: 'ISO8601'
    })
    assert.equal(exactRun.rowCount, 2)
    assert.equal(exactRun.truncated, false)

    // Set operation (UNION ALL) wrapped in subquery with LIMIT.
    const unionRun = await duck.run({
      owner: OWNER,
      runId: 'union_safe',
      cwd,
      sql: "SELECT id FROM read_json_auto('records.json') UNION ALL SELECT id FROM read_json_auto('stream.ndjson')",
      autoLimit: 3,
      timeZone: 'UTC',
      dateTimeFormat: 'ISO8601'
    })
    assert.equal(unionRun.rowCount, 3)
    assert.equal(unionRun.truncated, true)

    // 3. Column filtering, Schema nullability, Summary stats, and current-page export!
    const filtered = await duck.page({
      owner: OWNER,
      runId: 'big1',
      offset: 0,
      limit: 50,
      budgetBytes: 900 * 1024,
      dateTimeFormat: 'ISO8601',
      filters: [
        { column: 'grp', op: 'eq', value: 'grp_5' },
        { column: 'val', op: 'is_not_null' },
        { column: 'val', op: 'gt', value: '50' }
      ],
      sort: [{ column: 'id', direction: 'desc' }]
    })
    assert.ok(filtered.rows.length > 0)
    assert.equal(filtered.rows[0][2], 'grp_5')
    assert.ok(Number(filtered.rows[0][3]) > 50)

    const csvPage = pageToCsv(filtered)
    assert.ok(csvPage.startsWith('id,grp,val\n'))
    const jsonPage = JSON.parse(pageToJson(filtered)) as Array<{ grp: string }>
    assert.equal(jsonPage[0].grp, 'grp_5')
    assert.ok(pageToTsv(filtered).startsWith('id\tgrp\tval\n'))

    const desc = await duck.describe(OWNER, 'big1')
    assert.equal(desc.length, 3)
    assert.equal(desc[0].nullable, 'YES')

    const stats = await duck.summarize(OWNER, 'big1')
    assert.equal(stats.title, 'Summary Statistics')
    assert.equal(stats.rows.length, 3)
    assert.ok(stats.columns.includes('null_percentage'))

    // 4. Lightweight metadata inspection across Parquet, JSON, DuckDB (.duckdb), and SQLite (.sqlite).
    const pqInspect = await duck.inspect(OWNER, cwd, 'large_100k.parquet')
    assert.equal(pqInspect.schema.rows.length, 3)
    assert.equal(pqInspect.metadata.length, 4)

    const jsonInspect = await duck.inspect(OWNER, cwd, 'records.json')
    assert.equal(jsonInspect.schema.rows.length, 3)

    if (cli) {
      const ddbInspect = await cli.inspect(OWNER, cwd, 'warehouse.duckdb')
      assert.equal(ddbInspect.metadata[0].title, 'Tables')
      assert.equal(ddbInspect.metadata[0].rows[0][1], 'products')
      assert.equal(ddbInspect.schema.rows.length, 2)
      const ddbRun = await cli.run({
        owner: OWNER,
        runId: 'ddb_q',
        cwd,
        sql: "ATTACH 'warehouse.duckdb' AS w (READ_ONLY); SELECT * FROM w.products ORDER BY sku",
        autoLimit: 100,
        timeZone: 'UTC',
        dateTimeFormat: 'ISO8601'
      })
      assert.equal(ddbRun.rowCount, 2)
      assert.equal(ddbRun.truncated, false)
      await cli.dispose()
    } else {
      // Built-in WASM engine gives a clear actionable hint for .duckdb files.
      await assert.rejects(
        duck.inspect(OWNER, cwd, 'warehouse.duckdb'),
        (error: unknown) => error instanceof EngineError && Boolean(error.hint?.includes('DuckDB CLI'))
      )
    }

    const sqInspect = await sqlite.inspect(OWNER, cwd, 'local.sqlite')
    assert.equal(sqInspect.schema.rows.length, 3)
    assert.equal(sqInspect.metadata[0].rows[0][0], 'users')
  } finally {
    await duck.dispose()
    await sqlite.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})
