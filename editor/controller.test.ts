// Runs editor/controller.ts in Node with `orca plugin test`: the editor's logic without a DOM,
// over a worker that answers when the test says so.
import { assert, test } from 'orca/testing'
import type { DataFile, PageOutput, RunState } from '../src/protocol'
import { QueryClient, type RequestFn, type Snapshot } from './controller'

const PAGE: PageOutput = { columns: ['a'], types: ['INTEGER'], rows: [[1, 1], [2, 2]], rowCount: 450, page: 1, pageCount: 5, pageSize: 100, returned: 2, shortened: false }
const FILES: DataFile[] = [{ path: 'a/x.parquet', kind: 'parquet', size: 10 }]

/** A request function whose answers the test hands out, in the order it chooses. */
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

type Answer = (input: Record<string, unknown>) => Promise<unknown> | unknown

function setup() {
  const calls: Array<{ name: string; input: Record<string, unknown> }> = []
  const answers: Record<string, Answer> = {}
  let posted: ((state: RunState) => void) | null = null
  let stopped = 0
  const request = (async (name: string, input: Record<string, unknown>) => {
    calls.push({ name, input })
    const answer = answers[name]
    if (!answer) throw new Error(`no answer for ${name}`)
    return answer(input)
  }) as unknown as RequestFn
  const client = new QueryClient({
    request,
    clientId: 'me',
    listen: (handler) => {
      posted = handler
      return () => {
        stopped++
        posted = null
      }
    }
  })
  const post = (state: RunState): void => posted?.(state)
  const callsTo = (name: string) => calls.filter((call) => call.name === name)
  return { client, calls, answers, post, callsTo, get stopped() { return stopped } }
}

const done = (runId: string): RunState => ({ runId, client: 'me', state: 'done', rowCount: 3, columnCount: 1, elapsedMs: 4, truncated: false, engine: 'wasm' })

async function runOnce(h: ReturnType<typeof setup>, runId = 'r1'): Promise<void> {
  h.answers['workbench.run'] = () => ({ runId })
  h.answers['workbench.page'] = () => ({ ...PAGE })
  await h.client.run({ workspaceId: 'w1', sql: 'SELECT 1' })
}

test('loads the data files of a workspace, and keeps the answer of the latest request', async () => {
  const h = setup()
  const first = deferred<unknown>()
  const second = deferred<unknown>()
  h.answers['workbench.files'] = (input) => (input.workspaceId === 'w1' ? first.promise : second.promise)
  const loading = h.client.loadFiles('w1')
  assert.equal(h.client.snapshot.filesLoading, true)
  const newer = h.client.loadFiles('w2')
  second.resolve({ root: '/two', files: [], truncated: false, scanned: { dirs: 0, files: 0 } })
  await newer
  first.resolve({ root: '/one', files: FILES, truncated: false, scanned: { dirs: 0, files: 0 } })
  await loading
  assert.deepEqual([h.client.snapshot.root, h.client.snapshot.files, h.client.snapshot.filesLoading], ['/two', [], false])
})

test('says why nothing is listed, or that the listing failed', async () => {
  const h = setup()
  h.answers['workbench.files'] = () => ({ root: null, files: [], truncated: true, scanned: { dirs: 0, files: 0 }, note: 'remote-workspace' })
  await h.client.loadFiles('w1')
  assert.deepEqual([h.client.snapshot.root, h.client.snapshot.filesNote, h.client.snapshot.filesTruncated], [null, 'remote-workspace', true])
  h.answers['workbench.files'] = () => Promise.reject(new Error('the worker did not answer'))
  await h.client.loadFiles('w1')
  assert.equal(h.client.snapshot.filesError, 'the worker did not answer')
  assert.equal(h.client.snapshot.filesLoading, false)
})

test('tells every subscriber about each change, until they stop listening', async () => {
  const h = setup()
  let changes = 0
  const stop = h.client.subscribe(() => changes++)
  h.answers['workbench.files'] = () => ({ root: '/one', files: FILES, truncated: false, scanned: { dirs: 0, files: 0 } })
  await h.client.loadFiles('w1')
  assert.equal(changes, 2)
  stop()
  await h.client.loadFiles('w1')
  assert.equal(changes, 2)
})

test('starts a run, then asks for the first page once the worker says it is done', async () => {
  const h = setup()
  h.answers['workbench.run'] = () => ({ runId: 'r1' })
  h.answers['workbench.page'] = () => ({ ...PAGE })
  await h.client.run({ workspaceId: 'w1', sql: '  SELECT 1\n' })
  assert.deepEqual(h.callsTo('workbench.run').map((call) => call.input), [{ client: 'me', workspaceId: 'w1', sql: 'SELECT 1' }])
  assert.deepEqual([h.client.snapshot.phase, h.client.snapshot.runId, h.client.snapshot.result], ['running', 'r1', null])
  assert.equal(h.callsTo('workbench.page').length, 0)

  h.post(done('r1'))
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual([h.client.snapshot.phase, h.client.snapshot.result?.rowCount, h.client.snapshot.result?.engine], ['done', 3, 'wasm'])
  assert.deepEqual(h.callsTo('workbench.page').map((call) => call.input), [{ runId: 'r1', page: 1, pageSize: 100 }])
  assert.deepEqual([h.client.snapshot.page.status, h.client.snapshot.page.data?.pageCount], ['ready', 5])
})

test('ignores states meant for another frame or for a run it did not start', async () => {
  const h = setup()
  await runOnce(h)
  h.post({ ...done('r1'), client: 'another-frame' })
  h.post(done('someone-elses-run'))
  assert.equal(h.client.snapshot.phase, 'running')
  h.post(done('r1'))
  assert.equal(h.client.snapshot.phase, 'done')
})

test('keeps a state that arrives before the run has an id', async () => {
  const h = setup()
  const started = deferred<unknown>()
  h.answers['workbench.run'] = () => started.promise
  h.answers['workbench.page'] = () => ({ ...PAGE })
  const running = h.client.run({ workspaceId: 'w1', sql: 'SELECT 1' })
  h.post(done('r1'))
  assert.equal(h.client.snapshot.phase, 'running')
  started.resolve({ runId: 'r1' })
  await running
  assert.deepEqual([h.client.snapshot.phase, h.client.snapshot.runId, h.client.snapshot.result?.rowCount], ['done', 'r1', 3])
})

test('shows the error and the hint when a run fails', async () => {
  const h = setup()
  await runOnce(h)
  h.post({ runId: 'r1', client: 'me', state: 'error', error: { message: 'Binder Error: nope', hint: 'Check the name.' }, elapsedMs: 3 })
  assert.deepEqual(h.client.snapshot.phase, 'error')
  assert.deepEqual(h.client.snapshot.error, { message: 'Binder Error: nope', hint: 'Check the name.' })
  assert.equal(h.client.snapshot.elapsedMs, 3)
  assert.equal(h.callsTo('workbench.page').length, 0)
})

test('shows a failure of the run request itself', async () => {
  const h = setup()
  h.answers['workbench.run'] = () => Promise.reject(new Error('unavailable: no worker'))
  await h.client.run({ workspaceId: 'w1', sql: 'SELECT 1' })
  assert.deepEqual([h.client.snapshot.phase, h.client.snapshot.error], ['error', { message: 'unavailable: no worker' }])
})

test('cancels a run, and waits for the worker to say it stopped', async () => {
  const h = setup()
  await runOnce(h)
  h.answers['workbench.cancel'] = () => ({ cancelled: true })
  await h.client.cancel()
  assert.deepEqual(h.callsTo('workbench.cancel').map((call) => call.input), [{ runId: 'r1' }])
  assert.equal(h.client.snapshot.phase, 'running')
  h.post({ runId: 'r1', client: 'me', state: 'cancelled' })
  assert.equal(h.client.snapshot.phase, 'cancelled')
  assert.equal(h.client.snapshot.page.status, 'empty')
})

test('calls a run cancelled here when the worker no longer knows it', async () => {
  const h = setup()
  await runOnce(h)
  h.answers['workbench.cancel'] = () => ({ cancelled: false })
  await h.client.cancel()
  assert.equal(h.client.snapshot.phase, 'cancelled')
})

test('gives up on a run the worker says it cancelled but never reports again', async () => {
  const answers: Record<string, (input: Record<string, unknown>) => unknown> = {
    'workbench.run': () => ({ runId: 'r1' }),
    'workbench.cancel': () => ({ cancelled: true })
  }
  const client = new QueryClient({
    request: ((name: string, input: Record<string, unknown>) => Promise.resolve(answers[name]?.(input))) as unknown as RequestFn,
    clientId: 'me',
    cancelGraceMs: 20,
    listen: () => () => {}
  })
  await client.run({ workspaceId: 'w1', sql: 'SELECT 1' })
  await client.cancel()
  assert.equal(client.snapshot.phase, 'running', 'the worker said it stopped the run; its post may still come')
  // A run whose post never comes is not left spinning for good.
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(client.snapshot.phase, 'cancelled')
})

test('does not send an empty query, or a second one while the first runs', async () => {
  const h = setup()
  await h.client.run({ workspaceId: 'w1', sql: ' \n\t\n' })
  assert.equal(h.callsTo('workbench.run').length, 0)
  await runOnce(h)
  h.post(done('r1'))
  await new Promise((resolve) => setTimeout(resolve, 0))
  await h.client.run({ workspaceId: 'w1', sql: 'SELECT 2' })
  assert.equal(h.callsTo('workbench.run').length, 2)
})

test('a finished run goes when the next one starts', async () => {
  const h = setup()
  await runOnce(h, 'r1')
  h.post(done('r1'))
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(h.client.snapshot.page.status, 'ready')
  h.answers['workbench.run'] = () => ({ runId: 'r2' })
  await h.client.run({ workspaceId: 'w1', sql: 'SELECT 2' })
  assert.deepEqual([h.client.snapshot.phase, h.client.snapshot.runId, h.client.snapshot.page.status, h.client.snapshot.result], ['running', 'r2', 'empty', null])
})

test('keeps only the page that was asked for last, however the answers arrive', async () => {
  const h = setup()
  const pages = new Map<number, ReturnType<typeof deferred<unknown>>>()
  h.answers['workbench.run'] = () => ({ runId: 'r1' })
  h.answers['workbench.page'] = () => ({ ...PAGE })
  await h.client.run({ workspaceId: 'w1', sql: 'SELECT 1' })
  h.post(done('r1'))
  await new Promise((resolve) => setTimeout(resolve, 0))
  h.answers['workbench.page'] = (input) => {
    const page = Number(input.page)
    pages.set(page, deferred<unknown>())
    return pages.get(page)!.promise
  }
  const second = h.client.loadPage(2)
  const third = h.client.loadPage(3)
  assert.equal(h.client.snapshot.page.status, 'loading')
  pages.get(3)!.resolve({ ...PAGE, page: 3 })
  await third
  pages.get(2)!.resolve({ ...PAGE, page: 2 })
  await second
  assert.deepEqual([h.client.snapshot.page.status, h.client.snapshot.page.data?.page], ['ready', 3])
})

test('asks for a new first page when the page size changes', async () => {
  const h = setup()
  await runOnce(h)
  h.post(done('r1'))
  await new Promise((resolve) => setTimeout(resolve, 0))
  h.answers['workbench.page'] = () => ({ ...PAGE, pageSize: 25 })
  await h.client.setPageSize(25)
  assert.deepEqual(h.callsTo('workbench.page').at(-1)?.input, { runId: 'r1', page: 1, pageSize: 25 })
  assert.equal(h.client.snapshot.page.data?.pageSize, 25)
})

test('tells when the result is gone, or a page failed', async () => {
  const h = setup()
  await runOnce(h)
  h.post(done('r1'))
  await new Promise((resolve) => setTimeout(resolve, 0))
  h.answers['workbench.page'] = () => ({ unavailable: 'This result is no longer available. Run the query again.' })
  await h.client.loadPage(2)
  assert.deepEqual([h.client.snapshot.page.status, h.client.snapshot.page.note], ['unavailable', 'This result is no longer available. Run the query again.'])
  h.answers['workbench.page'] = () => Promise.reject(new Error('timeout: the engine did not answer'))
  await h.client.loadPage(2)
  assert.deepEqual([h.client.snapshot.page.status, h.client.snapshot.page.error], ['failed', 'timeout: the engine did not answer'])
})

test('adds the rows a shortened page left out, without changing the page', async () => {
  const h = setup()
  let answers = 0
  h.answers['workbench.run'] = () => ({ runId: 'r1' })
  h.answers['workbench.page'] = () => {
    answers++
    return answers === 1 ? { ...PAGE, rows: [[1, 1], [2, 2]], returned: 2, shortened: true } : { ...PAGE, rows: [[3, 3], [4, 4]], returned: 2, shortened: false }
  }
  await h.client.run({ workspaceId: 'w1', sql: 'SELECT 1' })
  await h.client.more()
  assert.equal(h.callsTo('workbench.page').length, 0, 'nothing to add before a page is on show')
  h.post(done('r1'))
  await new Promise((resolve) => setTimeout(resolve, 0))
  await h.client.more()
  assert.deepEqual(h.callsTo('workbench.page').at(-1)?.input, { runId: 'r1', page: 1, pageSize: 100, offset: 2 })
  const page = h.client.snapshot.page
  assert.deepEqual([page.status, page.data?.page, page.data?.rows, page.data?.returned, page.data?.shortened], ['ready', 1, [[1, 1], [2, 2], [3, 3], [4, 4]], 4, false])
  await h.client.more()
  assert.equal(h.callsTo('workbench.page').length, 2, 'nothing left to add')
})

test('says with each run whether the automatic limit is on', async () => {
  const h = setup()
  assert.equal(h.client.snapshot.autoLimit, true, 'on unless the person turns it off')
  await h.client.setAutoLimit(false)
  assert.equal(h.client.snapshot.autoLimit, false)
  h.answers['workbench.run'] = () => ({ runId: 'r1' })
  await h.client.run({ workspaceId: 'w1', sql: 'SELECT 1' })
  assert.deepEqual(h.callsTo('workbench.run')[0].input, { client: 'me', workspaceId: 'w1', sql: 'SELECT 1', autoLimit: false })
  h.post({ runId: 'r1', client: 'me', state: 'cancelled' })
  await h.client.setAutoLimit(true)
  await h.client.run({ workspaceId: 'w1', sql: 'SELECT 2' })
  assert.deepEqual(h.callsTo('workbench.run')[1].input, { client: 'me', workspaceId: 'w1', sql: 'SELECT 2' }, 'on: the setting decides')
})

test('sorts by a column, cycling up, down and off, and searches within the whole result', async () => {
  const h = setup()
  await runOnce(h)
  h.post(done('r1'))
  await new Promise((resolve) => setTimeout(resolve, 0))
  const asks = () => h.callsTo('workbench.page').map((call) => ({ sort: call.input.sort, search: call.input.search }))
  await h.client.sortBy('name')
  await h.client.sortBy('name')
  await h.client.sortBy('name')
  await h.client.sortBy('other')
  await h.client.search(' Ada ')
  assert.deepEqual(asks(), [
    { sort: undefined, search: undefined },
    { sort: [{ column: 'name', direction: 'asc' }], search: undefined },
    { sort: [{ column: 'name', direction: 'desc' }], search: undefined },
    { sort: undefined, search: undefined },
    { sort: [{ column: 'other', direction: 'asc' }], search: undefined },
    { sort: [{ column: 'other', direction: 'asc' }], search: 'Ada' }
  ])
  assert.deepEqual([h.client.snapshot.page.sort, h.client.snapshot.page.search], [[{ column: 'other', direction: 'asc' }], 'Ada'])
  // Turning the page keeps both.
  await h.client.loadPage(2)
  assert.deepEqual(asks().at(-1), { sort: [{ column: 'other', direction: 'asc' }], search: 'Ada' })
  await h.client.search('   ')
  assert.equal(h.client.snapshot.page.search, undefined, 'blank text clears the search')
})

test('a sort or a search waits for a result that can take it', async () => {
  const h = setup()
  await h.client.sortBy('name')
  await h.client.search('x')
  assert.deepEqual(h.calls, [])
})

test('a new run starts without a sort or a search', async () => {
  const h = setup()
  await runOnce(h, 'r1')
  h.post(done('r1'))
  await new Promise((resolve) => setTimeout(resolve, 0))
  await h.client.search('Ada')
  h.answers['workbench.run'] = () => ({ runId: 'r2' })
  h.answers['workbench.page'] = () => ({ ...PAGE })
  await h.client.run({ workspaceId: 'w1', sql: 'SELECT 2' })
  h.post(done('r2'))
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual([h.client.snapshot.page.sort, h.client.snapshot.page.search, h.client.snapshot.page.page], [undefined, undefined, 1])
})

test('reads the columns of the result for its schema view', async () => {
  const h = setup()
  h.answers['workbench.describe'] = () => ({ columns: [{ name: 'a', type: 'INTEGER' }, { name: 'b', type: 'VARCHAR' }] })
  await h.client.loadSchema()
  assert.equal(h.client.snapshot.schema, null, 'nothing to read before a result')
  await runOnce(h)
  h.post(done('r1'))
  await new Promise((resolve) => setTimeout(resolve, 0))
  await h.client.loadSchema()
  assert.deepEqual(h.client.snapshot.schema, { columns: [{ name: 'a', type: 'INTEGER' }, { name: 'b', type: 'VARCHAR' }], unavailable: null })
  assert.deepEqual(h.callsTo('workbench.describe').map((call) => call.input), [{ runId: 'r1' }])
  // A result with no columns says why rather than showing an empty table.
  h.answers['workbench.describe'] = () => ({ columns: [], unavailable: 'This statement returns no rows, so it has no columns.' })
  await h.client.loadSchema()
  const after = h.client.snapshot.schema as { columns: unknown[]; unavailable: string | null } | null
  assert.ok(after !== null && after.unavailable === 'This statement returns no rows, so it has no columns.', JSON.stringify(after))
})

test('asks for nothing before a run has finished', async () => {
  const h = setup()
  await h.client.loadPage(1)
  await h.client.cancel()
  await h.client.setPageSize(50)
  assert.deepEqual(h.calls, [])
})

test('stops listening to the worker when it is disposed', async () => {
  const h = setup()
  await runOnce(h)
  h.client.dispose()
  assert.equal(h.stopped, 1)
  const before: Snapshot = h.client.snapshot
  h.post(done('r1'))
  assert.equal(h.client.snapshot.phase, before.phase)
})

test('clears previous files immediately when switching sources and never sticks on loading after timeout', async () => {
  let activeResolve: ((v: unknown) => void) | null = null
  const client = new QueryClient({
    request: ((name: string, input: Record<string, unknown>) => {
      if (name === 'workbench.files' && input.workspaceId === 'local-1') {
        return Promise.resolve({ root: '/local', files: FILES, truncated: false, scanned: { dirs: 1, files: 1 } })
      }
      return new Promise((resolve) => {
        activeResolve = resolve
      })
    }) as unknown as RequestFn,
    clientId: 'me',
    filesTimeoutMs: 40,
    listen: () => () => {}
  })
  await client.loadFiles('local-1')
  assert.equal(client.snapshot.files.length, 1)
  assert.equal(client.snapshot.root, '/local')

  // Switching to an SSH source clears old local files immediately while loading.
  const pending = client.loadFiles('ssh-direct://slow')
  assert.equal(client.snapshot.filesLoading, true)
  assert.deepEqual(client.snapshot.files, [])
  assert.equal(client.snapshot.root, null)

  // If the remote listing stalls past timeout, loading clears and an actionable error is shown.
  await pending
  assert.equal(client.snapshot.filesLoading, false)
  assert.match(client.snapshot.filesError ?? '', /timed out/)
  assert.deepEqual(client.snapshot.files, [])
  void activeResolve
  client.dispose()
})
