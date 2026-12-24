import { assert, test } from 'orca/testing'
import type { InspectOutput, LocateOutput, PageOutput, RunInput, RunState } from '../src/protocol'
import { createDataFileController, type DataFileHost } from './file-controller'
import { createDataFileView } from './datafile-view'

class FakeElement {
  readonly children: FakeElement[] = []
  textContent = ''
  className = ''
  private readonly handlers: Array<() => void> = []
  constructor(readonly tagName: string) {}
  append(...nodes: Array<FakeElement | string>): void {
    for (const node of nodes) this.children.push(typeof node === 'string' ? Object.assign(new FakeElement('#text'), { textContent: node }) : node)
  }
  replaceChildren(...nodes: Array<FakeElement | string>): void {
    this.children.length = 0
    this.append(...nodes)
  }
  addEventListener(_event: string, handler: () => void): void {
    this.handlers.push(handler)
  }
  click(): void {
    for (const handler of this.handlers) handler()
  }
  set style(_value: string) {}
  all(): FakeElement[] {
    return [this, ...this.children.flatMap((child) => child.all())]
  }
  text(): string {
    return [this.textContent, ...this.children.map((child) => child.text())].filter(Boolean).join(' ')
  }
}

const sampleInspect = (): InspectOutput => ({
  path: 'data/sales.parquet',
  schema: {
    title: 'Columns',
    columns: ['column_name', 'column_type'],
    rows: [
      ['地区', 'VARCHAR'],
      ['金额', 'DECIMAL(10,2)']
    ]
  },
  metadata: [{ title: 'Parquet file', columns: ['num_rows'], rows: [[2400]] }]
})

const samplePage = (): PageOutput => ({
  columns: ['地区', '金额'],
  types: ['VARCHAR', 'DECIMAL(10,2)'],
  rows: [
    [1, '华东', '120.50'],
    [2, '华南', '88.00']
  ],
  rowCount: 2,
  page: 1,
  pageCount: 1,
  pageSize: 101,
  returned: 2,
  shortened: false
})

function setupDom(): void {
  ;(globalThis as unknown as { document: unknown }).document = { createElement: (tag: string) => new FakeElement(tag) }
}

test('auto-located sales.parquet renders schema, metadata, and rows with single-flight page fetch', async () => {
  setupDom()
  const listeners = new Set<(state: RunState) => void>()
  const inspectCalls: Array<{ workspaceId: string | null; path: string }> = []
  const runCalls: RunInput[] = []
  let pageCalls = 0

  const host: DataFileHost = {
    locate: async (): Promise<LocateOutput> => ({
      root: 'C:\\demo',
      workspaceId: 'ws-demo',
      matches: ['data/sales.parquet'],
      truncated: false
    }),
    inspect: async (input) => {
      inspectCalls.push(input)
      return sampleInspect()
    },
    run: async (input) => {
      runCalls.push(input)
      setTimeout(() => {
        for (const fn of listeners) fn({ runId: 'r1', client: 'data-file', state: 'done', rowCount: 2, columnCount: 2, elapsedMs: 12, truncated: false, engine: 'cli' })
      }, 5)
      return { runId: 'r1' }
    },
    page: async () => {
      pageCalls++
      return samplePage()
    },
    cancel: async () => ({ cancelled: true }),
    onRunState: (handler) => {
      listeners.add(handler)
      return () => listeners.delete(handler)
    }
  }

  let controller!: ReturnType<typeof createDataFileController>
  const view = createDataFileView({
    saveQuery: () => undefined,
    more: () => void controller.nextPage(),
    retryInspect: () => void controller.retryInspect(),
    retryRows: () => void controller.retryRows()
  })
  controller = createDataFileController(host, view, {
    extension: '.parquet',
    initialWorkspaceId: null,
    timeoutMs: 2000,
    pollIntervalMs: 50
  })

  await controller.start(new TextEncoder().encode('PAR1sales-bytesPAR1'))
  const text = (view.root as unknown as FakeElement).text()
  assert.deepEqual(inspectCalls, [{ workspaceId: 'ws-demo', path: 'data/sales.parquet' }])
  assert.equal(runCalls.length, 1)
  assert.equal(runCalls[0].workspaceId, 'ws-demo')
  assert.match(runCalls[0].sql, /LIMIT 101 OFFSET 0/)
  assert.equal(pageCalls, 1, 'should not fire duplicate concurrent page requests')
  assert.match(text, /Columns|列结构/)
  assert.match(text, /Parquet file|Parquet 文件信息/)
  assert.match(text, /华东/)
  assert.equal(/正在读取/.test(text), false, text)
  controller.dispose()
})

test('recovers rows via fallback poll when runState event is dropped, and handles early runState before run resolves', async () => {
  setupDom()
  // Case 1: dropped runState event
  let pageAttempts = 0
  const hostDropped: DataFileHost = {
    locate: async () => ({ root: '/demo', workspaceId: 'ws-demo', matches: ['data/sales.parquet'], truncated: false }),
    inspect: async () => sampleInspect(),
    run: async () => ({ runId: 'r-drop' }),
    page: async () => {
      pageAttempts++
      if (pageAttempts === 1) {
        return { columns: [], types: [], rows: [], rowCount: 0, page: 1, pageCount: 1, pageSize: 101, returned: 0, shortened: false, unavailable: 'The query is still running.' }
      }
      return samplePage()
    },
    cancel: async () => ({ cancelled: true }),
    onRunState: () => () => undefined
  }
  const view1 = createDataFileView({ saveQuery: () => undefined, more: () => undefined })
  const ctrl1 = createDataFileController(hostDropped, view1, {
    extension: '.parquet',
    initialWorkspaceId: 'ws-demo',
    timeoutMs: 1000,
    pollIntervalMs: 15
  })
  await ctrl1.start(new TextEncoder().encode('PAR1dropPAR1'))
  assert.match((view1.root as unknown as FakeElement).text(), /华东/)
  assert.equal(pageAttempts, 2)
  ctrl1.dispose()

  // Case 2: early runState arrives synchronously before workbench.run resolves
  const listeners = new Set<(state: RunState) => void>()
  const hostEarly: DataFileHost = {
    locate: async () => ({ root: '/demo', workspaceId: 'ws-demo', matches: ['data/sales.parquet'], truncated: false }),
    inspect: async () => sampleInspect(),
    run: async () => {
      for (const fn of listeners) fn({ runId: 'r-early', client: 'data-file', state: 'done', rowCount: 2, columnCount: 2, elapsedMs: 2, truncated: false, engine: 'cli' })
      await new Promise((r) => setTimeout(r, 10))
      return { runId: 'r-early' }
    },
    page: async () => samplePage(),
    cancel: async () => ({ cancelled: true }),
    onRunState: (handler) => {
      listeners.add(handler)
      return () => listeners.delete(handler)
    }
  }
  const view2 = createDataFileView({ saveQuery: () => undefined, more: () => undefined })
  const ctrl2 = createDataFileController(hostEarly, view2, {
    extension: '.parquet',
    initialWorkspaceId: 'ws-demo',
    timeoutMs: 1000,
    pollIntervalMs: 50
  })
  await ctrl2.start(new TextEncoder().encode('PAR1earlyPAR1'))
  assert.match((view2.root as unknown as FakeElement).text(), /华南/)
  ctrl2.dispose()
})

test('timeout on inspect and rows never leaves loading stuck, cancels stalled run, and recovers on Retry and Reload from Disk', async () => {
  setupDom()
  let inspectAttempts = 0
  let runAttempts = 0
  const cancelled: string[] = []
  const listeners = new Set<(state: RunState) => void>()

  const host: DataFileHost = {
    locate: async () => ({ root: '/demo', workspaceId: 'ws-demo', matches: ['data/sales.parquet'], truncated: false }),
    inspect: async () => {
      inspectAttempts++
      if (inspectAttempts === 1) return new Promise<InspectOutput>(() => undefined)
      return sampleInspect()
    },
    run: async () => {
      runAttempts++
      const id = `r-${runAttempts}`
      if (runAttempts >= 2) {
        setTimeout(() => {
          for (const fn of listeners) fn({ runId: id, client: 'data-file', state: 'done', rowCount: 2, columnCount: 2, elapsedMs: 4, truncated: false, engine: 'cli' })
        }, 5)
      }
      return { runId: id }
    },
    page: async (input) => {
      if (input.runId === 'r-1') {
        return { columns: [], types: [], rows: [], rowCount: 0, page: 1, pageCount: 1, pageSize: 101, returned: 0, shortened: false, unavailable: 'The query is still running.' }
      }
      return samplePage()
    },
    cancel: async (input) => {
      cancelled.push(input.runId)
      return { cancelled: true }
    },
    onRunState: (handler) => {
      listeners.add(handler)
      return () => listeners.delete(handler)
    }
  }

  let controller!: ReturnType<typeof createDataFileController>
  const view = createDataFileView({
    saveQuery: () => undefined,
    more: () => void controller.nextPage(),
    retryInspect: () => void controller.retryInspect(),
    retryRows: () => void controller.retryRows()
  })
  controller = createDataFileController(host, view, {
    extension: '.parquet',
    initialWorkspaceId: 'ws-demo',
    timeoutMs: 90,
    pollIntervalMs: 20
  })

  const bytes = new TextEncoder().encode('PAR1timeout-testPAR1')
  await controller.start(bytes)

  const afterTimeout = (view.root as unknown as FakeElement).text()
  assert.equal(/正在读取结构与元数据/.test(afterTimeout), false, afterTimeout)
  assert.equal(/正在读取…/.test(afterTimeout), false, afterTimeout)
  assert.match(afterTimeout, /读取结构与元数据超时/)
  assert.match(afterTimeout, /读取数据预览超时/)
  assert.deepEqual(cancelled, ['r-1'])

  // Retry inspect and rows independently; both succeed cleanly.
  await controller.retryInspect()
  await controller.retryRows()
  const afterRetry = (view.root as unknown as FakeElement).text()
  assert.match(afterRetry, /Columns|列结构/)
  assert.match(afterRetry, /Parquet file|Parquet 文件信息/)
  assert.match(afterRetry, /华东/)

  // Reload from Disk re-runs inspect and preview cleanly in place.
  const inspectBeforeReload = inspectAttempts
  const runBeforeReload = runAttempts
  await controller.reload(bytes)
  assert.equal(inspectAttempts, inspectBeforeReload + 1)
  assert.equal(runAttempts, runBeforeReload + 1)
  assert.match((view.root as unknown as FakeElement).text(), /华东/)
  controller.dispose()
})
