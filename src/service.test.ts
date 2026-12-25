// Runs src/service.ts in Node with `orca plugin test`: the worker's handlers over a mock host and
// an in-memory engine. Data files are made in the system temp folder, never inside the plugin.
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import { EngineError, type ColumnMeta, type PageData, type PageQuery, type RunOutcome, type RunSpec, type SqlEngine } from './engine/types'
import { fingerprintFile } from './engine/locate'
import type { RemoteChoices } from './engine/remote/choices'
import type { Cell, RunState } from './protocol'
import { Workbench } from './service'
import { timeZoneFor } from './settings'

const OUTCOME: RunOutcome = { rowCount: 3, columnCount: 2, columns: ['a', 'b'], types: ['INTEGER', 'VARCHAR'], statements: 'captured', truncated: false, elapsedMs: 4 }
const PAGE: PageData = { columns: ['a', 'b'], types: ['INTEGER', 'VARCHAR'], rows: [[1, 1, 'x'], [2, 2, 'y']], rowCount: 3, returned: 2, shortened: false }

/** An engine that answers when the test says so, so a run can be left running on purpose. */
class FakeEngine implements SqlEngine {
  readonly name: string
  /** True for the engine of a workspace on another machine: its files are not on this one. */
  readonly remote: boolean
  readonly specs: RunSpec[] = []
  readonly pages: PageQuery[] = []
  readonly released: string[] = []
  readonly cancels: string[] = []
  readonly closes: string[] = []
  readonly warmed: string[] = []
  readonly inspected: { owner: string; cwd: string; file: string }[] = []
  readonly exported: { path: string; format: string }[] = []
  /** Files a remote workspace's engine reports for `list`. */
  readonly listed: { owner: string; cwd: string }[] = []
  remotes: { path: string; size: number }[] = []
  failInspect: Error | null = null
  exportBytes = 7
  constructor(name = 'fake') {
    this.name = name
    this.remote = name === 'remote'
  }
  /** Only a remote engine has this: it lists the files of the folder on the other machine. */
  list(owner: string, cwd: string): Promise<{ files: { path: string; size: number }[]; truncated: boolean }> {
    this.listed.push({ owner, cwd })
    return Promise.resolve({ files: this.remotes, truncated: false })
  }
  private readonly settles = new Map<string, { resolve: (outcome: RunOutcome) => void; reject: (error: Error) => void }>()
  warm(cwd: string): Promise<void> {
    this.warmed.push(cwd)
    return Promise.resolve()
  }
  run(spec: RunSpec): Promise<RunOutcome> {
    this.specs.push(spec)
    return new Promise((resolve, reject) => this.settles.set(spec.runId, { resolve, reject }))
  }
  finish(runId: string, outcome: RunOutcome = OUTCOME): void {
    this.settles.get(runId)?.resolve(outcome)
  }
  fail(runId: string, error: Error): void {
    this.settles.get(runId)?.reject(error)
  }
  page(query: PageQuery): Promise<PageData> {
    this.pages.push(query)
    return Promise.resolve(PAGE)
  }
  describe(): Promise<ColumnMeta[]> {
    return Promise.resolve([])
  }
  release(_owner: string, runId: string): Promise<void> {
    this.released.push(runId)
    return Promise.resolve()
  }
  exportRun(_owner: string, _runId: string, target: { path: string; format: string }): Promise<{ bytes: number }> {
    // As DuckDB would: writes the file, in the order the pages show it. A remote engine writes on
    // the other machine, so it only records where the file went.
    this.exported.push({ path: target.path, format: target.format })
    if (this.remote) return Promise.resolve({ bytes: 1234 })
    const body = 'a,b\n1,2\n'.repeat(Math.max(1, Math.floor(this.exportBytes / 8)))
    return writeFile(target.path, body).then(() => ({ bytes: Buffer.byteLength(body) }))
  }
  inspect(owner: string, cwd: string, file: string) {
    this.inspected.push({ owner, cwd, file })
    if (this.failInspect) return Promise.reject(this.failInspect)
    return Promise.resolve({
      schema: { title: 'Columns', columns: ['name', 'type'], rows: [['a', 'INTEGER']] as Cell[][] },
      metadata: []
    })
  }
  cancel(owner: string, runId: string): Promise<void> {
    this.cancels.push(runId)
    this.settles.get(runId)?.reject(new EngineError('cancelled', 'Query cancelled.'))
    return Promise.resolve()
  }
  close(owner: string): Promise<void> {
    this.closes.push(owner)
    return Promise.resolve()
  }
  dispose(): Promise<void> {
    return Promise.resolve()
  }
}

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})
async function start(settings: Record<string, JsonValue> = {}, hostId: string | null = null, options: { remote?: SqlEngine; choices?: RemoteChoices } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'data-workbench-service-'))
  roots.push(root)
  await writeFile(path.join(root, 'data.csv'), 'a\n1\n')
  const engine = new FakeEngine()
  const host = mockHost({
    settings,
    results: {
      'workspace.list': { workspaces: [{ id: 'w1', kind: 'folder', name: 'demo', path: root, branch: null, hostId }], truncated: false }
    }
  })
  // The test kit gives every caller the panel id "test-panel" and varies only the contribution id.
  const bench = new Workbench({
    engine,
    callerKey: (caller) => caller.contributionId,
    ...(options.remote === undefined ? {} : { remoteEngine: () => options.remote! }),
    ...(options.choices === undefined ? {} : { remoteChoices: options.choices })
  })
  const main = { default: (orca: OrcaWorkerApi) => bench.register(orca) }
  const worker = await mountWorker(main, { host })
  return { root, engine, bench, worker }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const EDITOR = 'query-editor'
const runInput = (sql: string, client = 'c1') => ({ client, workspaceId: 'w1', sql })
type TestWorker = Awaited<ReturnType<typeof mountWorker>>
/** Why a page answer holds no page; undefined when it does. */
const why = (page: { unavailable?: string }): string | undefined => page.unavailable
/** Choices held in a map, the way the plugin's own store holds them. */
class FakeChoices implements RemoteChoices {
  readonly byHost = new Map<string, string>()
  remembered: { hostId: string; engine: string }[] = []
  async engineFor(hostId: string): Promise<string | null> {
    return this.byHost.get(hostId) ?? null
  }
  async remember(hostId: string, engine: string): Promise<void> {
    this.remembered.push({ hostId, engine })
    if (engine.trim() === '') this.byHost.delete(hostId)
    else this.byHost.set(hostId, engine.trim())
  }
  async known(): Promise<{ hostId: string; engine: string }[]> {
    return [...this.byHost].map(([hostId, engine]) => ({ hostId, engine }))
  }
}

/** The run states the worker posted, with the panel each went to. */
const states = (worker: TestWorker): Array<RunState & { panel: string | undefined }> =>
  worker.posts.map((post) => ({ panel: post.panel, ...(post.payload as RunState) }))
const firstState = (worker: TestWorker): RunState & { panel: string | undefined } => {
  const state = states(worker)[0]
  assert.ok(state, 'the worker posted no run state')
  return state
}
const errorOf = (worker: TestWorker): { message: string; hint?: string } => {
  const state = firstState(worker)
  assert.ok(state.state === 'error', JSON.stringify(state))
  return state.error
}

test('answers the workspace root, its data files, and warms an engine for it', async () => {
  const { root, engine, worker } = await start()
  assert.deepEqual(await worker.request('workbench.files', { workspaceId: 'w1' }, { panel: EDITOR }), {
    root,
    files: [{ path: 'data.csv', kind: 'csv', size: 4 }],
    truncated: false,
    scanned: { dirs: 0, files: 1 }
  })
  assert.deepEqual(engine.warmed, [root])
})

test('a workspace the frame names by another id is matched by its path, or when it is the only one', async () => {
  const { root, worker } = await start()
  // The frame's id need not be the one the list uses; a path it ends with finds the folder.
  const byPath = await worker.request('workbench.files', { workspaceId: `identity:wt2:local:abc::${root.replace(/\\/g, '/')}` }, { panel: EDITOR })
  assert.deepEqual([byPath.root, byPath.files.map((file) => file.path)], [root, ['data.csv']])
})

test('says why nothing can be listed', async () => {
  const { root, worker } = await start()
  // An editor frame is given no workspace id; the person picks one from what Orca lists.
  assert.deepEqual(await worker.request('workbench.files', { workspaceId: null }, { panel: EDITOR }), {
    root: null,
    files: [],
    truncated: false,
    scanned: { dirs: 0, files: 0 },
    note: 'no-workspace',
    choices: [{ id: 'w1', name: 'demo', path: root }]
  })
  assert.equal((await worker.request('workbench.files', { workspaceId: 'nope' }, { panel: EDITOR })).note, 'unknown-workspace')
})

test("a remote workspace's files are listed by the machine that holds them", async () => {
  const remote = new FakeEngine('remote')
  remote.remotes = [
    { path: 'lake/sales.parquet', size: 40 },
    { path: 'lake/notes.txt', size: 3 }
  ]
  const { root, worker } = await start({}, 'ssh:box', { remote })
  const answer = await worker.request('workbench.files', { workspaceId: 'w1' }, { panel: EDITOR })
  // The folder is the one Orca records for that workspace, which is the one that machine uses.
  assert.equal(answer.root, root)
  assert.deepEqual(answer.files, [{ path: 'lake/sales.parquet', kind: 'parquet', size: 40 }])
  assert.equal(answer.truncated, false)
  assert.deepEqual(remote.listed.map((call) => call.cwd), [root])
})

test('a remote workspace says plainly that this build cannot read it', async () => {
  const { worker } = await start({}, 'ssh:box')
  const answer = await worker.request('workbench.files', { workspaceId: 'w1' }, { panel: EDITOR })
  assert.equal(answer.note, 'remote-workspace')
  assert.deepEqual(answer.files, [])
})

test('starts a run at once and posts its end state to the editor that asked', async () => {
  const { engine, worker } = await start({ defaultLimit: 50, outputDateTimeFormatInUTC: false })
  const started = await worker.request('workbench.run', runInput('SELECT 1'), { panel: EDITOR })
  const runId = started.runId
  assert.ok(typeof runId === 'string' && runId.length > 0)
  assert.equal(engine.specs.length, 1)
  assert.equal(engine.specs[0].autoLimit, 50)
  assert.equal(engine.specs[0].timeZone, timeZoneFor(false))
  assert.equal(worker.posts.length, 0)

  engine.finish(runId)
  await settle()
  const state = firstState(worker)
  assert.equal(state.panel, EDITOR)
  assert.equal(worker.posts[0].event, 'workbench.runState')
  assert.deepEqual({ ...state, elapsedMs: 0 }, { panel: EDITOR, runId, client: 'c1', state: 'done', rowCount: 3, columnCount: 2, elapsedMs: 0, truncated: false, engine: 'fake' })
  assert.deepEqual(worker.refusals, [])
})

test('keeps the runs of two editors apart', async () => {
  const { engine, worker } = await start()
  const first = (await worker.request('workbench.run', runInput('SELECT 1', 'c1'), { panel: 'editor-a' })).runId
  const second = (await worker.request('workbench.run', runInput('SELECT 2', 'c2'), { panel: 'editor-b' })).runId
  engine.finish(second)
  await settle()
  assert.deepEqual(
    states(worker).map((state) => [state.panel, state.runId, state.client]),
    [['editor-b', second, 'c2']]
  )
  assert.deepEqual(
    engine.specs.map((spec) => [spec.owner, spec.runId]),
    [['editor-a', first], ['editor-b', second]]
  )
})

test('pages a finished run for its editor only', async () => {
  const { engine, worker } = await start()
  const { runId } = await worker.request('workbench.run', runInput('SELECT 1'), { panel: EDITOR })
  engine.finish(runId)
  await settle()
  const page = await worker.request('workbench.page', { runId, page: 2, pageSize: 2 }, { panel: EDITOR })
  assert.deepEqual(page, { columns: ['a', 'b'], types: ['INTEGER', 'VARCHAR'], rows: [[1, 1, 'x'], [2, 2, 'y']], rowCount: 3, page: 2, pageCount: 2, pageSize: 2, returned: 2, shortened: false })
  assert.deepEqual(engine.pages[0], { owner: EDITOR, runId, offset: 2, limit: 2, budgetBytes: 921600, dateTimeFormat: 'ISO8601', sort: undefined, search: undefined })
  assert.equal(why(await worker.request('workbench.page', { runId, page: 1, pageSize: 100 }, { panel: 'someone-else' })), 'This result belongs to another editor tab.')
  assert.equal(why(await worker.request('workbench.page', { runId: 'never-ran', page: 1, pageSize: 100 }, { panel: EDITOR })), 'This result is no longer available. Run the query again.')
})

test('a page can start at any row, to continue one that was cut short', async () => {
  const { engine, worker } = await start()
  const { runId } = await worker.request('workbench.run', runInput('SELECT 1'), { panel: EDITOR })
  engine.finish(runId)
  await settle()
  await worker.request('workbench.page', { runId, page: 1, pageSize: 100, offset: 37 }, { panel: EDITOR })
  await worker.request('workbench.page', { runId, page: 3, pageSize: 100, offset: -1 }, { panel: EDITOR })
  assert.deepEqual(
    engine.pages.map((query) => query.offset),
    [37, 200]
  )
})

test('refuses a page asked out of range or before the run ended', async () => {
  const { engine, worker } = await start()
  const { runId } = await worker.request('workbench.run', runInput('SELECT 1'), { panel: EDITOR })
  assert.equal(why(await worker.request('workbench.page', { runId, page: 1, pageSize: 100 }, { panel: EDITOR })), 'The query is still running.')
  engine.finish(runId)
  await settle()
  await assert.rejects(worker.request('workbench.page', { runId, page: 0, pageSize: 100 }, { panel: EDITOR }))
  await assert.rejects(worker.request('workbench.page', { runId, page: 1, pageSize: 0 }, { panel: EDITOR }))
})

test('cancels a running run and posts that it was cancelled', async () => {
  const { engine, worker } = await start()
  const { runId } = await worker.request('workbench.run', runInput('SELECT /* slow */ 1'), { panel: EDITOR })
  assert.deepEqual(await worker.request('workbench.cancel', { runId }, { panel: EDITOR }), { cancelled: true })
  await settle()
  assert.deepEqual(engine.cancels, [runId])
  assert.deepEqual(
    states(worker).map((state) => [state.panel, state.state]),
    [[EDITOR, 'cancelled']]
  )
  assert.deepEqual(await worker.request('workbench.cancel', { runId }, { panel: EDITOR }), { cancelled: false })
})

test('a new run from the same editor cancels the one still running', async () => {
  const { engine, worker } = await start()
  const first = (await worker.request('workbench.run', runInput('SELECT /* slow */ 1'), { panel: EDITOR })).runId
  const second = (await worker.request('workbench.run', runInput('SELECT 2'), { panel: EDITOR })).runId
  await settle()
  assert.deepEqual(engine.cancels, [first])
  assert.deepEqual(
    states(worker).map((state) => [state.runId, state.state]),
    [[first, 'cancelled']]
  )
  engine.finish(second)
})

test('runs the query exactly as written when the editor turns the automatic limit off', async () => {
  const { engine, worker } = await start({ autoLimit: true, defaultLimit: 20 })
  await worker.request('workbench.run', { ...runInput('SELECT 1'), autoLimit: false }, { panel: EDITOR })
  assert.equal(engine.specs[0].autoLimit, null)
  // The first run is still going, so the second takes its place.
  await worker.request('workbench.run', runInput('SELECT 2'), { panel: EDITOR })
  assert.equal(engine.specs[1].autoLimit, 20)
})

test('explains a missing file before the engine runs anything', async () => {
  const { root, engine, worker } = await start()
  const { runId } = await worker.request('workbench.run', runInput("SELECT * FROM read_csv('missing.csv')"), { panel: EDITOR })
  await settle()
  assert.equal(engine.specs.length, 0)
  const state = firstState(worker)
  assert.equal(state.runId, runId)
  assert.deepEqual(errorOf(worker), { message: "File not found: 'missing.csv'.", hint: `Relative paths resolve from the workspace root: ${root}` })
})

test('carries an engine failure and its hint into the state post', async () => {
  const { engine, worker } = await start()
  const { runId } = await worker.request('workbench.run', runInput('SELECT * FROM huge ORDER BY x'), { panel: EDITOR })
  engine.fail(runId, new EngineError('memory', 'Out of Memory Error: Allocation failure', 'Narrow the query.'))
  await settle()
  assert.deepEqual(errorOf(worker), { message: 'Out of Memory Error: Allocation failure', hint: 'Narrow the query.' })
})

test('says where relative paths resolve when the engine finds no file for a pattern', async () => {
  const { root, engine, worker } = await start()
  const { runId } = await worker.request('workbench.run', runInput("SELECT * FROM read_parquet('data/' || 'x/*.parquet')"), { panel: EDITOR })
  assert.equal(engine.specs.length, 1, 'a pattern built at run time is left to the engine')
  engine.fail(runId, new EngineError('sql', 'No files found that match the pattern "data/x/*.parquet"'))
  await settle()
  assert.deepEqual(errorOf(worker), { message: 'No files found that match the pattern "data/x/*.parquet"', hint: `Relative paths resolve from the workspace root: ${root}` })
})

test('a remote workspace cannot run queries from here', async () => {
  const { engine, worker } = await start({}, 'ssh:box')
  await worker.request('workbench.run', runInput('SELECT 1'), { panel: EDITOR })
  await settle()
  assert.equal(engine.specs.length, 0)
  assert.ok(/remote/i.test(errorOf(worker).message), JSON.stringify(worker.posts[0]))
})

test('a remote workspace runs its query on the engine beside the data', async () => {
  const local = new FakeEngine('fake')
  void local
  const reader = new FakeEngine('remote')
  const remote = await start({}, 'ssh:box', { remote: reader })
  const { runId } = await remote.worker.request('workbench.run', runInput('SELECT * FROM lake'), { panel: EDITOR })
  await settle()
  // The query went to the engine on the other machine, in that machine's folder.
  assert.equal(reader.specs.length, 1)
  assert.equal(remote.engine.specs.length, 0, 'the local engine is not asked')
  assert.equal(reader.specs[0].cwd, remote.root)
  reader.finish(runId)
  await settle()
  const state = firstState(remote.worker)
  assert.ok(state.state === 'done' && state.engine === 'remote', JSON.stringify(state))
  // And its pages come back from there too.
  await remote.worker.request('workbench.page', { runId, page: 1, pageSize: 100 }, { panel: EDITOR })
  assert.equal(reader.pages.length, 1)
  assert.deepEqual(remote.engine.pages, [])
})

test('each server can be given a DuckDB path of its own, and the setting is the fallback', async () => {
  const choices = new FakeChoices()
  choices.byHost.set('ssh:box', '/opt/duckdb/duckdb')
  const { worker } = await start({ remoteCliPath: '/usr/bin/duckdb' }, 'ssh:box', { remote: new FakeEngine('remote'), choices })
  const state = await worker.request('workbench.remoteEngine', { workspaceId: 'w1' }, { panel: EDITOR })
  // The machine's own choice wins over the plugin-wide setting.
  assert.deepEqual(state, { hostId: 'ssh:box', engine: '/opt/duckdb/duckdb', from: 'machine' })
  // With nothing of its own, the setting decides, and says so.
  choices.byHost.delete('ssh:box')
  assert.deepEqual(await worker.request('workbench.remoteEngine', { workspaceId: 'w1' }, { panel: EDITOR }), {
    hostId: 'ssh:box',
    engine: '/usr/bin/duckdb',
    from: 'setting'
  })
})

test('one machine is given a path without touching the other, and a local workspace has none', async () => {
  const choices = new FakeChoices()
  const remote = await start({}, 'ssh:box', { remote: new FakeEngine('remote'), choices })
  const saved = await remote.worker.request('workbench.setRemoteEngine', { workspaceId: 'w1', engine: '/home/me/.local/bin/duckdb' }, { panel: EDITOR })
  assert.deepEqual(saved, { hostId: 'ssh:box', engine: '/home/me/.local/bin/duckdb', from: 'machine' })
  // It is kept under that host, so another machine is untouched.
  assert.deepEqual([...choices.byHost], [['ssh:box', '/home/me/.local/bin/duckdb']])
  // An empty path forgets it, and the machine goes back to looking for its own DuckDB.
  assert.deepEqual(await remote.worker.request('workbench.setRemoteEngine', { workspaceId: 'w1', engine: '' }, { panel: EDITOR }), {
    hostId: 'ssh:box',
    engine: '',
    from: 'found'
  })
  assert.deepEqual([...choices.byHost], [])
  // A local workspace has no remote engine at all, and says so rather than pretending.
  const local = await start({}, 'local', { choices })
  const state = await local.worker.request('workbench.remoteEngine', { workspaceId: 'w1' }, { panel: EDITOR })
  assert.match(state.unavailable ?? '', /on this computer/)
  await assert.rejects(local.worker.request('workbench.setRemoteEngine', { workspaceId: 'w1', engine: '/usr/bin/duckdb' }, { panel: EDITOR }))
})

test('a path that is not a path on that machine is refused', async () => {
  const choices = new FakeChoices()
  const { worker } = await start({}, 'ssh:box', { remote: new FakeEngine('remote'), choices })
  // Windows-style or relative paths are read by that machine, so they have to be absolute there.
  for (const engine of ['C:\\tools\\duckdb.exe', 'duckdb', '~/bin/duckdb']) {
    const error = await worker.request('workbench.setRemoteEngine', { workspaceId: 'w1', engine }, { panel: EDITOR }).catch((caught: unknown) => caught)
    assert.ok(error instanceof Error, `${engine} was accepted`)
    assert.match((error as Error).message, /absolute path/, engine)
  }
  assert.deepEqual([...choices.byHost], [])
})

test('releases a result and closes an editor session', async () => {
  const { engine, bench, worker } = await start()
  const { runId } = await worker.request('workbench.run', runInput('SELECT 1'), { panel: EDITOR })
  engine.finish(runId)
  await settle()
  assert.deepEqual(await worker.request('workbench.release', { runId }, { panel: EDITOR }), { ok: true })
  assert.deepEqual(engine.released, [runId])
  assert.equal(why(await worker.request('workbench.page', { runId, page: 1, pageSize: 100 }, { panel: EDITOR })), 'This result is no longer available. Run the query again.')
  await bench.closed(EDITOR)
  assert.deepEqual(engine.closes, [EDITOR])
})

test('a run that returned no rows says so when paged', async () => {
  const { engine, worker } = await start()
  const { runId } = await worker.request('workbench.run', runInput('CREATE TABLE t AS SELECT 1'), { panel: EDITOR })
  engine.finish(runId, { rowCount: 0, columnCount: 0, columns: [], types: [], statements: 'executed', truncated: false, elapsedMs: 1 })
  await settle()
  assert.equal(firstState(worker).state, 'done')
  assert.equal(why(await worker.request('workbench.page', { runId, page: 1, pageSize: 100 }, { panel: EDITOR })), 'The statement ran. It returns no rows.')
})

test('inspects a data file in the workspace folder and reports why it cannot', async () => {
  const { root, engine, worker } = await start()
  assert.deepEqual(await worker.request('workbench.inspect', { workspaceId: 'w1', path: 'data.csv' }, { panel: EDITOR }), {
    path: 'data.csv',
    schema: { title: 'Columns', columns: ['name', 'type'], rows: [['a', 'INTEGER']] },
    metadata: []
  })
  assert.deepEqual(engine.inspected, [{ owner: EDITOR, cwd: root, file: 'data.csv' }])
  // Without an engine that runs there, a remote workspace's file is not read from here.
  const remote = await start({}, 'ssh:box')
  const answer = await remote.worker.request('workbench.inspect', { workspaceId: 'w1', path: 'x.parquet' }, { panel: EDITOR })
  assert.match(answer.error?.message ?? '', /another machine/i)
  // With one, the engine on that machine reads it, in that machine's folder.
  const reader = new FakeEngine('remote')
  const viaRemote = await start({}, 'ssh:box', { remote: reader })
  await viaRemote.worker.request('workbench.inspect', { workspaceId: 'w1', path: 'x.parquet' }, { panel: EDITOR })
  assert.deepEqual(reader.inspected.map((call) => call.file), ['x.parquet'])
  assert.deepEqual(viaRemote.engine.inspected, [], 'the local engine is not asked')
  const failing = await start()
  failing.engine.failInspect = new EngineError('sql', 'IO Error: No such file')
  assert.deepEqual((await failing.worker.request('workbench.inspect', { workspaceId: 'w1', path: 'gone.parquet' }, { panel: EDITOR })).error?.message, 'IO Error: No such file')
})

test("a remote result's export is written on that machine, and is never read back here", async () => {
  const reader = new FakeEngine('remote')
  const remote = await start({}, 'ssh:box', { remote: reader })
  const { runId } = await remote.worker.request('workbench.run', runInput('SELECT 1'), { panel: EDITOR })
  reader.finish(runId)
  await settle()
  const plan = await remote.worker.request('workbench.export', { runId, format: 'csv' }, { panel: EDITOR })
  // The plan says the file is elsewhere, so the editor offers no save dialog for it.
  assert.equal(plan.remote, true)
  assert.equal(plan.bytes, 1234)
  assert.ok(plan.path.startsWith('/'), plan.path)
  assert.ok(plan.path.endsWith('.csv'), plan.path)
  assert.deepEqual(reader.exported.map((call) => call.format), ['csv'])
  assert.deepEqual(remote.engine.exported, [], 'the local engine writes nothing')
  // A chunk would need a file on this machine, which there is none of.
  await assert.rejects(remote.worker.request('workbench.exportChunk', { runId, format: 'csv', offset: 0, length: 4 }, { panel: EDITOR }))
})

test('exports a result to a file the worker holds, then hands it over in chunks', async () => {
  const { engine, worker } = await start()
  const { runId } = await worker.request('workbench.run', runInput('SELECT 1'), { panel: EDITOR })
  engine.finish(runId)
  await settle()
  const plan = await worker.request('workbench.export', { runId, format: 'csv' }, { panel: EDITOR })
  assert.deepEqual(
    [plan.bytes, plan.tooLarge, plan.mimeType, plan.chunkBytes, plan.path.endsWith('.csv'), plan.suggestedName.startsWith('result-')],
    [8, false, 'text/csv', 512 * 1024, true, true]
  )
  const first = await worker.request('workbench.exportChunk', { runId, format: 'csv', offset: 0, length: 4 }, { panel: EDITOR })
  assert.deepEqual(first, { base64: Buffer.from('a,b\n').toString('base64'), done: false })
  const rest = await worker.request('workbench.exportChunk', { runId, format: 'csv', offset: 4, length: 4 }, { panel: EDITOR })
  assert.deepEqual([Buffer.from(rest.base64, 'base64').toString(), rest.done], ['1,2\n', true])
  // A larger export is not handed over at all; the editor shows where it went.
  engine.exportBytes = 20 * 1024 * 1024
  assert.equal((await worker.request('workbench.export', { runId, format: 'csv' }, { panel: EDITOR })).tooLarge, true)
})

test('refuses an export of a run that is gone, or a type it cannot write', async () => {
  const { engine, worker } = await start()
  const { runId } = await worker.request('workbench.run', runInput('SELECT 1'), { panel: EDITOR })
  engine.finish(runId)
  await settle()
  await assert.rejects(worker.request('workbench.export', { runId, format: 'xlsx' as 'csv' }, { panel: EDITOR }))
  await assert.rejects(worker.request('workbench.export', { runId: 'never', format: 'csv' }, { panel: EDITOR }))
  await worker.request('workbench.release', { runId }, { panel: EDITOR })
  await assert.rejects(worker.request('workbench.export', { runId, format: 'csv' }, { panel: EDITOR }))
})

test('finds the workspace file a bytes document came from, and says why it cannot', async () => {
  const { root, worker } = await start()
  const print = await fingerprintFile(path.join(root, 'data.csv'))
  assert.deepEqual(await worker.request('workbench.locate', { workspaceId: 'w1', fingerprint: print, extension: '.csv' }, { panel: EDITOR }), {
    root,
    matches: ['data.csv'],
    truncated: false
  })
  // When workspaceId is null and exactly one local workspace contains the fingerprinted file,
  // locate resolves it automatically without forcing the user to pick a workspace.
  assert.deepEqual(await worker.request('workbench.locate', { workspaceId: null, fingerprint: print, extension: '.csv' }, { panel: EDITOR }), {
    root,
    workspaceId: 'w1',
    matches: ['data.csv'],
    truncated: false
  })
  // A SQL document opened with LF while on disk as CRLF matches via alternateFingerprint; an edited
  // SQL referencing a relative data file resolves via the SQL data-path fallback.
  await writeFile(path.join(root, 'query.duck.sql'), "SELECT *\r\nFROM 'data.csv';\r\n")
  const { fingerprintOf } = await import('./fingerprint')
  const lfPrint = await fingerprintOf(new TextEncoder().encode("SELECT *\nFROM 'data.csv';\n"))
  const crlfPrint = await fingerprintOf(new TextEncoder().encode("SELECT *\r\nFROM 'data.csv';\r\n"))
  const byAlt = await worker.request(
    'workbench.locate',
    { workspaceId: null, fingerprint: lfPrint, alternateFingerprint: crlfPrint, extension: '.sql' },
    { panel: EDITOR }
  )
  assert.deepEqual(byAlt, { root, workspaceId: 'w1', matches: ['query.duck.sql'], truncated: false })
  const editedPrint = await fingerprintOf(new TextEncoder().encode("SELECT count(*) FROM 'data.csv'"))
  const bySqlPath = await worker.request(
    'workbench.locate',
    { workspaceId: null, fingerprint: editedPrint, extension: '.sql', sql: "SELECT count(*) FROM 'data.csv'" },
    { panel: EDITOR }
  )
  assert.deepEqual(bySqlPath, { root, workspaceId: 'w1', matches: [], truncated: false })
  // Path normalization handles trailing slash, backslashes vs forward slashes, and drive casing.
  const normalized = await worker.request('workbench.files', { workspaceId: `path:${root.toUpperCase()}\\` }, { panel: EDITOR })
  assert.equal(normalized.root, root)
  assert.deepEqual(await worker.request('workbench.locate', { workspaceId: 'w1', fingerprint: print, extension: '.parquet' }, { panel: EDITOR }), {
    root,
    matches: [],
    truncated: false
  })
  // A file edited since it was opened no longer matches.
  await writeFile(path.join(root, 'data.csv'), 'a\n9\n')
  assert.deepEqual((await worker.request('workbench.locate', { workspaceId: 'w1', fingerprint: print }, { panel: EDITOR })).matches, [])
  assert.equal((await worker.request('workbench.locate', { workspaceId: null, fingerprint: print }, { panel: EDITOR })).note, 'no-workspace')
  const remote = await start({}, 'ssh:box')
  assert.equal((await remote.worker.request('workbench.locate', { workspaceId: 'w1', fingerprint: print }, { panel: EDITOR })).note, 'remote-workspace')
  await assert.rejects(worker.request('workbench.locate', { workspaceId: 'w1', fingerprint: { bytes: -1, head: '', tail: '' } }, { panel: EDITOR }))
})

test('an export folder in the settings is where the file is written, and chunks read it there', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'data-workbench-export-'))
  const target = path.join(folder, 'mine')
  const { engine, worker } = await start({ exportDirectory: target })
  try {
    const { runId } = await worker.request('workbench.run', runInput('SELECT 1'), { panel: EDITOR })
    engine.finish(runId)
    await settle()
    const plan = await worker.request('workbench.export', { runId, format: 'csv' }, { panel: EDITOR })
    assert.equal(path.dirname(plan.path), target, 'the export went to the folder in the settings')
    const chunk = await worker.request('workbench.exportChunk', { runId, format: 'csv', offset: 0, length: 4 }, { panel: EDITOR })
    assert.equal(Buffer.from(chunk.base64, 'base64').toString(), 'a,b\n')
    // A chunk in another format does not read a file that is not there.
    await assert.rejects(worker.request('workbench.exportChunk', { runId, format: 'json', offset: 0, length: 4 }, { panel: EDITOR }))
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

test('a new run releases the result it replaces, so one editor holds one result', async () => {
  const { engine, worker } = await start()
  const first = (await worker.request('workbench.run', runInput('SELECT 1'), { panel: EDITOR })).runId
  engine.finish(first)
  await settle()
  const second = (await worker.request('workbench.run', runInput('SELECT 2'), { panel: EDITOR })).runId
  engine.finish(second)
  await settle()
  assert.deepEqual(engine.released, [first])
  assert.equal(why(await worker.request('workbench.page', { runId: first, page: 1, pageSize: 100 }, { panel: EDITOR })), 'This result is no longer available. Run the query again.')
  const page = await worker.request('workbench.page', { runId: second, page: 1, pageSize: 100 }, { panel: EDITOR })
  assert.equal(page.unavailable, undefined, JSON.stringify(page))
})

test('startup ready barrier ensures early inspect and run wait for configured engine swap', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'data-workbench-ready-'))
  roots.push(root)
  await writeFile(path.join(root, 'data.csv'), 'a\n1\n')
  const defaultEngine = new FakeEngine('wasm')
  const cliEngine = new FakeEngine('cli')
  let resolveReady!: () => void
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve
  })
  const host = mockHost({
    results: {
      'workspace.list': { workspaces: [{ id: 'w1', kind: 'folder', name: 'demo', path: root, branch: null, hostId: null }], truncated: false }
    }
  })
  const bench = new Workbench({ engine: defaultEngine, ready, callerKey: (caller) => caller.contributionId })
  const worker = await mountWorker({ default: (orca: OrcaWorkerApi) => bench.register(orca) }, { host })
  // Fire inspect and run while startup settings are still resolving.
  const inspectPromise = worker.request('workbench.inspect', { workspaceId: 'w1', path: 'data.csv' }, { panel: EDITOR })
  const runPromise = worker.request('workbench.run', runInput('SELECT 1'), { panel: EDITOR })
  await settle()
  assert.equal(defaultEngine.specs.length, 0, 'default engine must not accept runs before ready resolves')
  assert.equal(defaultEngine.inspected.length, 0, 'default engine must not accept inspect before ready resolves')
  await bench.useEngine(cliEngine)
  resolveReady()
  const inspected = await inspectPromise
  const { runId } = await runPromise
  assert.equal(inspected.schema.title, 'Columns')
  assert.equal(cliEngine.inspected.length, 1, 'configured engine handles the queued inspect')
  assert.equal(cliEngine.specs.length, 1, 'configured engine handles the queued run')
  assert.equal(defaultEngine.specs.length, 0)
  cliEngine.finish(runId)
  await settle()
  await bench.dispose()
})

test('locate disambiguates identical files across worktrees via displayName/branch and omits choices when no local workspace matches', async () => {
  const dirA = await mkdtemp(path.join(tmpdir(), 'data-workbench-wt-a-'))
  const dirB = await mkdtemp(path.join(tmpdir(), 'data-workbench-wt-b-'))
  const dirC = await mkdtemp(path.join(tmpdir(), 'data-workbench-wt-c-'))
  roots.push(dirA, dirB, dirC)
  await writeFile(path.join(dirA, 'metrics.csv'), 'id,v\n1,10\n')
  await writeFile(path.join(dirB, 'metrics.csv'), 'id,v\n1,10\n')
  await writeFile(path.join(dirC, 'other.csv'), 'x\n99\n')
  const print = await fingerprintFile(path.join(dirA, 'metrics.csv'))

  const host = mockHost({
    results: {
      'workspace.list': {
        workspaces: [
          { id: 'wa', kind: 'worktree', name: 'repo', path: dirA, branch: 'main', hostId: 'local' },
          { id: 'wb', kind: 'worktree', name: 'repo', path: dirB, branch: 'feat', hostId: 'local' },
          { id: 'wc', kind: 'folder', name: 'unrelated', path: dirC, branch: null, hostId: 'local' }
        ],
        truncated: false
      }
    }
  })
  const bench = new Workbench({ engine: new FakeEngine('wasm'), callerKey: (caller) => caller.contributionId })
  const worker = await mountWorker({ default: (orca: OrcaWorkerApi) => bench.register(orca) }, { host })

  // With branch hint -> resolves uniquely to wb without prompting.
  const narrowed = await worker.request(
    'workbench.locate',
    { workspaceId: null, fingerprint: print, extension: '.csv', displayName: 'repo', branch: 'feat' },
    { panel: EDITOR }
  )
  assert.deepEqual(narrowed, { root: dirB, workspaceId: 'wb', matches: ['metrics.csv'], truncated: false })

  // Without hint -> offers ONLY the two matching worktrees, never unrelated dirC.
  const ambiguous = await worker.request('workbench.locate', { workspaceId: null, fingerprint: print, extension: '.csv' }, { panel: EDITOR })
  assert.equal(ambiguous.note, 'no-workspace')
  assert.deepEqual(
    ambiguous.choices?.map((c) => c.id),
    ['wa', 'wb']
  )

  // File not in any local workspace -> returns no choices so opener stages bytes directly instead of prompting.
  const { fingerprintOf } = await import('./fingerprint')
  const outsidePrint = await fingerprintOf(new TextEncoder().encode('k,v\nremote,42\n'))
  const missed = await worker.request('workbench.locate', { workspaceId: null, fingerprint: outsidePrint, extension: '.csv' }, { panel: EDITOR })
  assert.equal(missed.note, 'no-workspace')
  assert.equal(missed.choices, undefined)

  await bench.dispose()
})

test('workbench.close frees an editor session explicitly', async () => {
  const { engine, worker } = await start()
  const { runId } = await worker.request('workbench.run', runInput('SELECT 1'), { panel: EDITOR })
  engine.finish(runId)
  await settle()
  assert.deepEqual(await worker.request('workbench.close', {}, { panel: EDITOR }), { ok: true })
  assert.deepEqual(engine.closes, [EDITOR])
  assert.equal(why(await worker.request('workbench.page', { runId, page: 1, pageSize: 100 }, { panel: EDITOR })), 'This result is no longer available. Run the query again.')
})

test('an editor that stops asking for the idle time is freed automatically', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'data-workbench-service-'))
  roots.push(root)
  const engine = new FakeEngine()
  const host = mockHost({ results: { 'workspace.list': { workspaces: [{ id: 'w1', kind: 'folder', name: 'demo', path: root, branch: null, hostId: null }], truncated: false } } })
  const bench = new Workbench({ engine, ownerIdleMs: 60, callerKey: (caller) => caller.contributionId })
  const worker = await mountWorker({ default: (orca: OrcaWorkerApi) => bench.register(orca) }, { host })
  const { runId } = await worker.request('workbench.run', { client: 'c1', workspaceId: 'w1', sql: 'SELECT 1' }, { panel: EDITOR })
  engine.finish(runId)
  await settle()
  const deadline = Date.now() + 2000
  while (engine.closes.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(engine.closes, [EDITOR])
  await bench.dispose()
})

test('stageBytes rejects an unbounded chunk count and too many open uploads', async () => {
  const scratch = await mkdtemp(path.join(tmpdir(), 'data-workbench-stage-'))
  roots.push(scratch)
  const host = mockHost({ results: { 'workspace.list': { workspaces: [], truncated: false } } })
  const bench = new Workbench({ engine: new FakeEngine('wasm'), scratchDir: scratch, callerKey: (caller) => caller.contributionId })
  const worker = await mountWorker({ default: (orca: OrcaWorkerApi) => bench.register(orca) }, { host })
  const part = Buffer.from('a,b\n1,2\n', 'utf8').toString('base64')

  await assert.rejects(
    worker.request('workbench.stageBytes', { token: 'tok', extension: '.csv', chunkIndex: 0, totalChunks: 5000, base64: part }, { panel: EDITOR })
  )
  for (let at = 0; at < 4; at++) {
    await worker.request('workbench.stageBytes', { token: `open${at}`, extension: '.csv', chunkIndex: 0, totalChunks: 2, base64: part }, { panel: EDITOR })
  }
  await assert.rejects(
    worker.request('workbench.stageBytes', { token: 'fifth', extension: '.csv', chunkIndex: 0, totalChunks: 2, base64: part }, { panel: EDITOR })
  )
  await bench.dispose()
})

test('stageBytes creates a read-only scratch workspace for files outside local workspaces and cleans up on dispose', async () => {
  const scratch = await mkdtemp(path.join(tmpdir(), 'data-workbench-stage-'))
  roots.push(scratch)
  const engine = new FakeEngine('wasm')
  const host = mockHost({
    results: {
      'workspace.list': { workspaces: [], truncated: false }
    }
  })
  const bench = new Workbench({ engine, scratchDir: scratch, callerKey: (caller) => caller.contributionId })
  const worker = await mountWorker({ default: (orca: OrcaWorkerApi) => bench.register(orca) }, { host })

  const part1 = Buffer.from('id,name\n1,alice\n', 'utf8').toString('base64')
  const part2 = Buffer.from('2,bob\n', 'utf8').toString('base64')
  const r1 = await worker.request(
    'workbench.stageBytes',
    { token: 'tok1', extension: '.csv', chunkIndex: 0, totalChunks: 2, base64: part1 },
    { panel: EDITOR }
  )
  assert.equal(r1.done, false)
  const r2 = await worker.request(
    'workbench.stageBytes',
    { token: 'tok1', extension: '.csv', chunkIndex: 1, totalChunks: 2, base64: part2 },
    { panel: EDITOR }
  )
  assert.equal(r2.done, true)
  assert.ok(r2.workspaceId?.startsWith('staged://'))
  assert.equal(r2.filePath, 'data.csv')

  const files = await worker.request('workbench.files', { workspaceId: r2.workspaceId! }, { panel: EDITOR })
  assert.equal(files.files.length, 1)
  assert.equal(files.files[0].path, 'data.csv')
  assert.equal(files.files[0].size, Buffer.byteLength('id,name\n1,alice\n2,bob\n', 'utf8'))

  const inspected = await worker.request('workbench.inspect', { workspaceId: r2.workspaceId!, path: 'data.csv' }, { panel: EDITOR })
  assert.equal(inspected.schema.title, 'Columns')

  const { runId } = await worker.request(
    'workbench.run',
    { client: 'c1', workspaceId: r2.workspaceId!, sql: "SELECT * FROM read_csv_auto('data.csv')" },
    { panel: EDITOR }
  )
  engine.finish(runId)
  await settle()
  assert.equal(engine.specs[0].cwd, files.root)

  const stagedDir = files.root!
  await bench.dispose()
  const existsAfter = await stat(stagedDir).then(() => true, () => false)
  assert.equal(existsAfter, false, 'staged scratch directory is removed on dispose')
})
