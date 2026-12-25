import { assert, test } from 'orca/testing'
import type { DataFile, InspectOutput, LocateOutput } from '../src/protocol'
import { MAX_DIRECT_BYTES } from './datafile'
import {
  createDataFileOpener,
  extractTableNames,
  initialQueryFor,
  kindOfDataFile,
  queryFor,
  type DataFileBanner,
  type DataFileOpenerHost,
  type DataFileOpenerTarget
} from './file-opener'

function makeTarget(initialLocale: 'zh' | 'en' = 'zh') {
  let sql = ''
  let workspaceId: string | null = null
  let activeFile: DataFile | null = null
  let banner: DataFileBanner | null = null
  const loadedFiles: Array<string | null> = []
  const notices: string[] = []
  const runs: Array<{ sql: string; autoLimit?: boolean }> = []
  const seededCols: string[] = []

  const target: DataFileOpenerTarget = {
    getLocale: () => initialLocale,
    getSql: () => sql,
    setSql: (next) => {
      sql = next
    },
    setWorkspace: (id) => {
      workspaceId = id
    },
    loadFiles: async (id) => {
      loadedFiles.push(id)
    },
    setActiveFile: (file) => {
      activeFile = file
    },
    setBanner: (next) => {
      banner = next
    },
    notice: (msg) => {
      notices.push(msg)
    },
    runSql: async (nextSql, opts) => {
      runs.push({ sql: nextSql, autoLimit: opts?.autoLimit })
    },
    seedColumns: (cols) => {
      seededCols.push(...cols)
    }
  }

  return {
    target,
    get sql() {
      return sql
    },
    setSqlDirect(v: string) {
      sql = v
    },
    get workspaceId() {
      return workspaceId
    },
    get activeFile() {
      return activeFile
    },
    get banner() {
      return banner
    },
    loadedFiles,
    notices,
    runs,
    seededCols
  }
}

test('generates auto-limited initial SQL for Parquet, CSV, SQLite, and DuckDB files', () => {
  assert.equal(kindOfDataFile('data/orders.parquet'), 'parquet')
  assert.equal(kindOfDataFile('data/orders.csv'), 'csv')
  assert.equal(kindOfDataFile('data/orders.tsv'), 'csv')
  assert.equal(kindOfDataFile('data/app.sqlite'), 'sqlite')
  assert.equal(kindOfDataFile('data/lake.duckdb'), 'duckdb')

  assert.equal(initialQueryFor('data/sales.parquet'), "-- data/sales.parquet\nSELECT *\nFROM read_parquet('data/sales.parquet');\n")
  assert.equal(initialQueryFor('data/orders.csv'), "-- data/orders.csv\nSELECT *\nFROM read_csv_auto('data/orders.csv');\n")
  assert.equal(
    initialQueryFor('db/app.sqlite', { table: 'events', tables: ['events', 'users'] }),
    "-- @sqlite 'db/app.sqlite'\n-- Tables: events, users\nSELECT *\nFROM \"events\";\n"
  )
  assert.match(queryFor('data/orders.csv', 50), /read_csv_auto\('data\/orders\.csv'\)\nLIMIT 50;/)
})

test('directly opening a parquet or csv file locates it, populates SQL, loads sidebar files, and auto-runs with autoLimit', async () => {
  const state = makeTarget('zh')
  const host: DataFileOpenerHost = {
    locate: async (): Promise<LocateOutput> => ({
      root: 'C:\\Projects\\demo',
      workspaceId: 'ws-demo',
      matches: ['data/orders.csv'],
      truncated: false
    }),
    inspect: async (): Promise<InspectOutput> => ({ path: 'data/orders.csv', schema: { title: '', columns: [], rows: [] }, metadata: [] })
  }

  const opener = createDataFileOpener(host, state.target, {
    extension: '.csv',
    initialWorkspaceId: null,
    timeoutMs: 2000
  })

  await opener.start(new TextEncoder().encode('id,name\n1,Ada\n'))

  assert.equal(state.workspaceId, 'ws-demo')
  assert.deepEqual(state.activeFile, { path: 'data/orders.csv', kind: 'csv', size: 14 })
  assert.equal(state.banner, null)
  assert.deepEqual(state.loadedFiles, ['ws-demo'])
  assert.equal(state.sql, "-- data/orders.csv\nSELECT *\nFROM read_csv_auto('data/orders.csv');\n")
  assert.equal(state.runs.length, 1)
  assert.equal(state.runs[0].autoLimit, true)
  assert.match(state.notices[0] ?? '', /data\/orders\.csv/)
  opener.dispose()
})

test('directly opening a SQLite file discovers tables, seeds columns, and runs the first table', async () => {
  const state = makeTarget('en')
  const inspectAnswer: InspectOutput = {
    path: 'db/app.sqlite',
    schema: {
      title: 'Columns',
      columns: ['table_name', 'column_name', 'data_type'],
      rows: [
        ['events', 'id', 'INTEGER'],
        ['events', 'title', 'TEXT']
      ]
    },
    metadata: [
      {
        title: 'Tables & Views',
        columns: ['name', 'type'],
        rows: [
          ['events', 'table'],
          ['users', 'table']
        ]
      }
    ]
  }
  assert.deepEqual(extractTableNames('sqlite', inspectAnswer), ['events', 'users'])

  const host: DataFileOpenerHost = {
    locate: async () => ({ root: '/demo', workspaceId: 'ws-1', matches: ['db/app.sqlite'], truncated: false }),
    inspect: async () => inspectAnswer
  }

  const opener = createDataFileOpener(host, state.target, { extension: '.sqlite', initialWorkspaceId: 'ws-1' })
  await opener.start(new TextEncoder().encode('SQLite format 3'))

  assert.match(state.sql, /-- @sqlite 'db\/app\.sqlite'/)
  assert.match(state.sql, /-- Tables: events, users/)
  assert.match(state.sql, /FROM "events";/)
  assert.deepEqual(state.seededCols, ['id', 'title'])
  assert.equal(state.runs.length, 1)
  assert.match(state.notices[0] ?? '', /Opened db\/app\.sqlite/)
  opener.dispose()
})

test('handles fingerprint conflicts, workspace choices, >64MiB fallback, and locate timeout with Retry', async () => {
  // 1. Conflict picker -> selecting a file runs its query immediately.
  const s1 = makeTarget('zh')
  const opener1 = createDataFileOpener(
    {
      locate: async () => ({ root: '/demo', workspaceId: 'ws-1', matches: ['a/sales.parquet', 'b/sales.parquet'], truncated: false }),
      inspect: async () => ({ path: '', schema: { title: '', columns: [], rows: [] }, metadata: [] })
    },
    s1.target,
    { extension: '.parquet', initialWorkspaceId: 'ws-1' }
  )
  await opener1.start(new TextEncoder().encode('PAR1dupPAR1'))
  assert.equal(s1.banner?.kind, 'conflict')
  assert.equal(s1.runs.length, 0)
  if (s1.banner?.kind === 'conflict') {
    s1.banner.pick('b/sales.parquet')
    await new Promise((r) => setTimeout(r, 10))
  }
  assert.equal(s1.banner, null)
  assert.equal(s1.activeFile?.path, 'b/sales.parquet')
  assert.equal(s1.runs.length, 1)
  opener1.dispose()

  // 2. Workspace choices -> picking a workspace re-locates and opens the file.
  const s2 = makeTarget('zh')
  const opener2 = createDataFileOpener(
    {
      locate: async (input) =>
        input.workspaceId === null
          ? { root: null, matches: [], truncated: false, note: 'no-workspace', choices: [{ id: 'w2', name: 'demo', path: '/demo' }] }
          : { root: '/demo', workspaceId: 'w2', matches: ['data/sales.parquet'], truncated: false },
      inspect: async () => ({ path: '', schema: { title: '', columns: [], rows: [] }, metadata: [] })
    },
    s2.target,
    { extension: '.parquet', initialWorkspaceId: null }
  )
  await opener2.start(new TextEncoder().encode('PAR1wsPAR1'))
  assert.equal(s2.banner?.kind, 'choose-workspace')
  if (s2.banner?.kind === 'choose-workspace') {
    s2.banner.pick('w2')
    await new Promise((r) => setTimeout(r, 10))
  }
  assert.equal(s2.workspaceId, 'w2')
  assert.equal(s2.activeFile?.path, 'data/sales.parquet')
  assert.equal(s2.runs.length, 1)
  opener2.dispose()

  // 3. Oversized file (>64 MiB) still loads sidebar files and shows too-large banner without crashing.
  const s3 = makeTarget('zh')
  const opener3 = createDataFileOpener(
    {
      locate: async () => ({ root: '/demo', matches: [], truncated: false }),
      inspect: async () => ({ path: '', schema: { title: '', columns: [], rows: [] }, metadata: [] })
    },
    s3.target,
    { extension: '.parquet', initialWorkspaceId: 'ws-big' }
  )
  const fakeHuge = { length: MAX_DIRECT_BYTES + 1 } as unknown as Uint8Array
  await opener3.start(fakeHuge)
  assert.equal(s3.banner?.kind, 'too-large')
  assert.deepEqual(s3.loadedFiles, ['ws-big'])
  opener3.dispose()

  // 4. Locate timeout renders error banner with working Retry.
  const s4 = makeTarget('zh')
  let attempts = 0
  const opener4 = createDataFileOpener(
    {
      locate: async () => {
        attempts++
        if (attempts === 1) return new Promise<LocateOutput>(() => undefined)
        return { root: '/demo', workspaceId: 'ws-1', matches: ['data/sales.parquet'], truncated: false }
      },
      inspect: async () => ({ path: '', schema: { title: '', columns: [], rows: [] }, metadata: [] })
    },
    s4.target,
    { extension: '.parquet', initialWorkspaceId: 'ws-1', timeoutMs: 40 }
  )
  await opener4.start(new TextEncoder().encode('PAR1slowPAR1'))
  assert.equal(s4.banner?.kind, 'error')
  if (s4.banner?.kind === 'error') {
    s4.banner.retry()
    await new Promise((r) => setTimeout(r, 25))
  }
  assert.equal(s4.banner, null)
  assert.equal(s4.activeFile?.path, 'data/sales.parquet')
  assert.equal(s4.runs.length, 1)
  opener4.dispose()
})

test('disk reload re-runs query cleanly while preserving user-customized SQL', async () => {
  const state = makeTarget('zh')
  const opener = createDataFileOpener(
    {
      locate: async () => ({ root: '/demo', workspaceId: 'ws-1', matches: ['data/sales.parquet'], truncated: false }),
      inspect: async () => ({ path: '', schema: { title: '', columns: [], rows: [] }, metadata: [] })
    },
    state.target,
    { extension: '.parquet', initialWorkspaceId: 'ws-1' }
  )
  const bytes = new TextEncoder().encode('PAR1reloadPAR1')
  await opener.start(bytes)
  assert.equal(state.runs.length, 1)

  // User customizes the SQL in the editor; disk reload must NOT overwrite their SQL.
  const custom = "SELECT count(*) FROM read_parquet('data/sales.parquet') WHERE amount > 10;"
  state.setSqlDirect(custom)
  await opener.reload(bytes)
  assert.equal(state.sql, custom)
  assert.equal(state.runs.length, 2)
  assert.equal(state.runs[1].sql, custom)
  opener.dispose()
})

test('automatically stages file bytes and runs immediately when file is outside local workspaces or on a remote host', async () => {
  const state = makeTarget('zh')
  const stagedCalls: { size: number; ext?: string }[] = []
  const opener = createDataFileOpener(
    {
      locate: async () => ({ root: null, matches: [], truncated: false, note: 'no-workspace' }),
      inspect: async () => ({ path: 'data.parquet', schema: { title: 'Columns', columns: [], rows: [] }, metadata: [] }),
      stageBytes: async (bytes, ext) => {
        stagedCalls.push({ size: bytes.length, ext })
        return { workspaceId: 'staged://tab/tok', filePath: 'data.parquet' }
      }
    },
    state.target,
    { extension: '.parquet', initialWorkspaceId: null, displayName: 'remote-repo', branch: 'main' }
  )

  const bytes = new TextEncoder().encode('PAR1remote-bytesPAR1')
  await opener.start(bytes)

  assert.equal(stagedCalls.length, 1)
  assert.deepEqual(stagedCalls[0], { size: bytes.length, ext: '.parquet' })
  assert.equal(state.banner, null, 'must never block on choose-workspace or unlocated banner when bytes can be staged')
  assert.equal(state.workspaceId, 'staged://tab/tok')
  assert.equal(state.activeFile?.path, 'data.parquet')
  assert.match(state.sql, /read_parquet\('data\.parquet'\)/)
  assert.equal(state.runs.length, 1)
  assert.match(state.notices[0] ?? '', /已直接加载当前文件内容/)
  opener.dispose()
})
