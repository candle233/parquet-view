// Stands in for vendor/duckdb-child.cjs in pool.test.ts: the same line protocol, no DuckDB.
// The SQL it receives steers it: "slow500" blocks for 500 ms the way a real query would,
// "boom" and "oom" answer errors, "crash" exits, "rows7" captures 7 rows, "exec" runs for effect.
const readline = require('node:readline')

const openMs = Number(process.env.DATA_WORKBENCH_FAKE_OPEN_MS || 0)
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n')
const sleep = (ms) => {
  const end = Date.now() + ms
  while (Date.now() < end) {}
}
const held = new Map()

function handle(message) {
  const reply = (answer) => send({ id: message.id, ok: true, ...answer })
  const fail = (kind, text) => send({ id: message.id, ok: false, error: { kind, message: text } })
  switch (message.op) {
    case 'open':
      sleep(openMs)
      return reply({ op: 'open', version: 'fake-1' })
    case 'run': {
      if (/crash/.test(message.sql)) process.exit(3)
      if (/boom/.test(message.sql)) return fail('sql', 'Parser Error: syntax error at or near "boom"')
      if (/oom/.test(message.sql)) return fail('memory', 'Out of Memory Error: Allocation failure')
      const slow = /slow(\d+)/.exec(message.sql)
      if (slow) sleep(Number(slow[1]))
      if (/^exec/.test(message.sql)) {
        return reply({ op: 'run', rowCount: 0, columnCount: 0, columns: [], types: [], statements: 'executed', truncated: false, elapsedMs: 1 })
      }
      const rowCount = Number((/rows(\d+)/.exec(message.sql) || [0, 3])[1])
      held.set(message.runId, { rowCount, columns: ['a', 'b'], types: ['INTEGER', 'VARCHAR'] })
      return reply({ op: 'run', rowCount, columnCount: 2, columns: ['a', 'b'], types: ['INTEGER', 'VARCHAR'], statements: 'captured', truncated: false, elapsedMs: 1 })
    }
    case 'page': {
      const run = held.get(message.runId)
      if (!run) return fail('bad-request', `unknown run ${message.runId}`)
      const count = Math.max(0, Math.min(message.limit, run.rowCount - message.offset))
      const rows = []
      let bytes = 0
      for (let at = 0; at < count; at++) {
        const row = [message.offset + at, message.search ? 'match' : 'x']
        const size = JSON.stringify(row).length + 1
        if (bytes + size > message.budgetBytes) break
        bytes += size
        rows.push(row)
      }
      return reply({ op: 'page', columns: run.columns, types: run.types, rows, rowCount: run.rowCount, returned: rows.length, shortened: rows.length < count })
    }
    case 'describe': {
      const run = held.get(message.runId)
      if (!run) return fail('bad-request', `unknown run ${message.runId}`)
      return reply({ op: 'describe', columns: run.columns.map((name, at) => ({ name, type: run.types[at] })) })
    }
    case 'export': {
      // As DuckDB would: writes the file, and says how large it is.
      const run = held.get(message.runId)
      if (!run) return fail('bad-request', `unknown run ${message.runId}`)
      const fs = require('node:fs')
      fs.mkdirSync(require('node:path').dirname(message.path), { recursive: true })
      fs.writeFileSync(message.path, `${message.format}:${message.runId}:${'x'.repeat(1000)}\n`)
      return reply({ op: 'export', bytes: fs.statSync(message.path).size })
    }
    case 'inspect': {
      const parquet = /\.(parquet|parq|pq)$/i.test(message.file)
      const schema = { title: 'Columns', columns: ['column_name', 'column_type'], rows: [['a', 'INTEGER'], ['b', 'VARCHAR']] }
      const metadata = parquet
        ? [
            { title: 'Parquet file', columns: ['num_rows'], rows: [[3]], more: 2 },
            { title: 'Row groups', columns: ['row_group_id'], rows: [[0]] }
          ]
        : []
      return reply({ op: 'inspect', schema, metadata })
    }
    case 'release':
      held.delete(message.runId)
      return reply({ op: 'release', ok: true })
    case 'ping':
      return reply({ op: 'ping', ms: 0 })
    default:
      return fail('bad-request', `unknown op ${message.op}`)
  }
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (line.trim()) handle(JSON.parse(line))
})
process.stdout.on('error', () => process.exit(0))
process.stdin.on('end', () => process.exit(0))
