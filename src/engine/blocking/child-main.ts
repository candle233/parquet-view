// The DuckDB child process: line-delimited JSON on stdio, one request at a time, blocking queries.
// esbuild bundles this with duckdb-wasm and apache-arrow into vendor/duckdb-child.cjs; the wasm
// module sits next to that file.
import path from 'node:path'
import readline from 'node:readline'
import { createDuckDB, getPlatformFeatures, NODE_RUNTIME, VoidLogger, type DuckDBConfig } from '@duckdb/duckdb-wasm/blocking'
import { DuckSession, type DuckBindings, type QueryResult } from './session'
import type { ChildAnswer, ChildError, ChildRequest } from './protocol'

const log = (message: string): void => {
  process.stderr.write(`${message}\n`)
}

/** An Arrow table as the session reads it. */
const wrap = (table: unknown): QueryResult => {
  const arrow = table as {
    schema: { fields: { name: string; type: { toString(): string } }[] }
    numRows: number
    get(row: number): unknown
  }
  return {
    columns: arrow.schema.fields.map((field) => field.name),
    types: arrow.schema.fields.map((field) => field.type.toString()),
    numRows: arrow.numRows,
    get: (row) => arrow.get(row) as Record<string, unknown>
  }
}

async function bindings(): Promise<DuckBindings> {
  if (!(await getPlatformFeatures()).wasmExceptions) {
    throw new Error('This Node.js build cannot run the query engine: WebAssembly exception handling is missing.')
  }
  // The bundle is CommonJS, where esbuild leaves `import.meta` empty; `__dirname` is this file.
  const wasm = path.join(__dirname, 'duckdb-eh.wasm')
  const db = await createDuckDB(
    { mvp: { mainModule: wasm, mainWorker: '' }, eh: { mainModule: wasm, mainWorker: '' } },
    new VoidLogger(),
    NODE_RUNTIME
  )
  return {
    instantiate: () => db.instantiate(),
    open: (config) => db.open(config as DuckDBConfig),
    getVersion: () => db.getVersion(),
    connect: () => {
      const connection = db.connect()
      return { query: (sql) => wrap(connection.query(sql)) }
    }
  }
}

const send = (message: unknown): void => {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

async function main(): Promise<void> {
  const session = new DuckSession(await bindings(), log)
  const dispatch = (request: ChildRequest): Promise<ChildAnswer> => {
    switch (request.op) {
      case 'open':
        return session.open()
      case 'ping':
        return Promise.resolve({ op: 'ping', ms: 0 })
      case 'release':
        return session.release(request.runId).then(() => ({ op: 'release' as const, ok: true as const }))
      case 'describe':
        return session.describe(request.runId)
      case 'summarize':
        return session.summarize(request.runId)
      case 'export':
        return session.exportRun({ runId: request.runId, path: request.path, format: request.format })
      case 'inspect':
        return session.inspect(request.file)
      case 'page':
        return session.page({
          runId: request.runId,
          offset: request.offset,
          limit: request.limit,
          budgetBytes: request.budgetBytes,
          dateTimeFormat: request.dateTimeFormat,
          sort: request.sort,
          search: request.search,
          filters: request.filters
        })
      case 'run':
        return session.run({
          runId: request.runId,
          sql: request.sql,
          autoLimit: request.autoLimit,
          safetyLimit: request.safetyLimit,
          offset: request.offset,
          timeZone: request.timeZone,
          dateTimeFormat: request.dateTimeFormat
        })
      default:
        return Promise.reject(Object.assign(new Error(`unknown op ${String((request as { op: unknown }).op)}`), { kind: 'bad-request' }))
    }
  }

  readline
    .createInterface({ input: process.stdin })
    .on('line', (line) => {
      const text = line.trim()
      if (!text) return
      let request: ChildRequest
      try {
        request = JSON.parse(text) as ChildRequest
      } catch {
        return // nothing to answer to without an id
      }
      void dispatch(request).then(
        (answer) => send({ id: request.id, ok: true, ...answer }),
        (error: unknown) => {
          const kind = (error as Partial<ChildError>)?.kind
          send({
            id: request.id,
            ok: false,
            error:
              kind === 'bad-request' || kind === 'sql' || kind === 'memory' || kind === 'engine'
                ? { kind, message: String((error as Error).message), hint: (error as ChildError).hint }
                : { kind: 'engine', message: String((error as Error)?.message ?? error) }
          })
        }
      )
    })

  process.stdin.on('end', () => process.exit(0))
  process.stdout.on('error', () => process.exit(0))
}

void main().catch((error: unknown) => {
  // Nothing can be answered before the first request; the pool reads this from stderr.
  log(`engine failed to start: ${String((error as Error)?.stack ?? error)}`)
  process.exit(1)
})
