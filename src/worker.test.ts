// Runs src/worker.ts with the orca object Orca passes, over a mock host.
import { existsSync } from 'node:fs'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import type { PageData, PageQuery, RunOutcome, RunSpec, SqlEngine } from './engine/types'
import { Workbench } from './service'
import * as main from './worker'

class NoEngine implements SqlEngine {
  readonly name = 'none'
  readonly closed: string[] = []
  warm(): Promise<void> {
    return Promise.resolve()
  }
  run(_spec: RunSpec): Promise<RunOutcome> {
    return Promise.resolve({ rowCount: 0, columnCount: 0, columns: [], types: [], statements: 'executed', truncated: false, elapsedMs: 0 })
  }
  page(_query: PageQuery): Promise<PageData> {
    return Promise.resolve({ columns: [], types: [], rows: [], rowCount: 0, returned: 0, shortened: false })
  }
  describe() {
    return Promise.resolve([])
  }
  release() {
    return Promise.resolve()
  }
  exportRun(): Promise<{ bytes: number }> {
    return Promise.resolve({ bytes: 0 })
  }
  inspect() {
    return Promise.resolve({ schema: { title: '', columns: [], rows: [] as never[] }, metadata: [] })
  }
  cancel() {
    return Promise.resolve()
  }
  close(owner: string): Promise<void> {
    this.closed.push(owner)
    return Promise.resolve()
  }
  dispose(): Promise<void> {
    this.closed.push('*')
    return Promise.resolve()
  }
}

test('builds the built-in engine around the bundled DuckDB process', () => {
  const engine = main.createEngine()
  assert.equal(engine.name, 'wasm')
  assert.ok(/[\\/]vendor[\\/]duckdb-child\.cjs$/.test(main.CHILD_PATH), main.CHILD_PATH)
  assert.ok(existsSync(main.CHILD_PATH), `the bundled engine is missing: ${main.CHILD_PATH}`)
})

test('activates with a workbench of its own, logging where it runs, and disposes on stop', async () => {
  const engine = new NoEngine()
  const host = mockHost()
  const worker = await mountWorker({ ...main, default: (orca: OrcaWorkerApi) => main.activateWith(orca, new Workbench({ engine })) }, { host })
  assert.ok(worker.logs.some((line) => /data-workbench worker node v\d/.test(line)), JSON.stringify(worker.logs))
  assert.ok(worker.logs.some((line) => line.includes('src/worker.ts') || line.includes('src\\worker.ts')), JSON.stringify(worker.logs))
  const files = await worker.request('workbench.files', { workspaceId: null })
  assert.deepEqual([files.root, files.files, files.note], [null, [], 'no-workspace'])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
  assert.deepEqual(engine.closed, ['*'])
})
