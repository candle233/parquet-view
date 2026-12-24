// Runs src/engine/files.ts in Node with `orca plugin test`. Fixtures live in the system temp folder,
// never inside the plugin.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, assert, test } from 'orca/testing'
import { dataFileKind, listDataFiles } from './files'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function fixture(layout: Record<string, string | null>): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'data-workbench-files-'))
  roots.push(root)
  for (const [relative, content] of Object.entries(layout)) {
    const target = path.join(root, ...relative.split('/'))
    await mkdir(path.dirname(target), { recursive: true })
    if (content !== null) await writeFile(target, content)
  }
  return root
}

test('classifies data files by extension, ignoring case', () => {
  assert.equal(dataFileKind('a.parquet'), 'parquet')
  assert.equal(dataFileKind('a.PARQ'), 'parquet')
  assert.equal(dataFileKind('a.pq'), 'parquet')
  assert.equal(dataFileKind('a.csv'), 'csv')
  assert.equal(dataFileKind('a.tsv'), 'csv')
  assert.equal(dataFileKind('a.ndjson'), 'json')
  assert.equal(dataFileKind('a.jsonl'), 'json')
  assert.equal(dataFileKind('a.json'), 'json')
  assert.equal(dataFileKind('a.avro'), 'avro')
  assert.equal(dataFileKind('a.sqlite'), 'sqlite')
  assert.equal(dataFileKind('a.sqlite3'), 'sqlite')
  assert.equal(dataFileKind('a.db'), 'sqlite')
  assert.equal(dataFileKind('a.duckdb'), 'duckdb')
  assert.equal(dataFileKind('a.ddb'), 'duckdb')
  assert.equal(dataFileKind('a.txt'), null)
  assert.equal(dataFileKind('parquet'), null)
})

test('lists data files below the root as forward-slash relative paths, sorted, with sizes', async () => {
  const root = await fixture({ 'z.csv': 'a\n1\n', 'data/b.parquet': 'P', 'data/a.parq': 'Q', 'README.md': 'x' })
  const listing = await listDataFiles(root)
  assert.equal(listing.root, root)
  assert.equal(listing.truncated, false)
  assert.deepEqual(
    listing.files.map((f) => [f.path, f.kind]),
    [
      ['data/a.parq', 'parquet'],
      ['data/b.parquet', 'parquet'],
      ['z.csv', 'csv']
    ]
  )
  assert.equal(listing.files[2].size, 4)
})

test('skips VCS, dependency and build directories and dot-folders', async () => {
  const root = await fixture({
    'keep.parquet': 'K',
    '.git/objects/ab/c.parquet': 'g',
    '.hidden/h.parquet': 'h',
    'node_modules/pkg/x.parquet': 'n',
    'dist/out.parquet': 'd',
    'build/b.parquet': 'b',
    'target/t.parquet': 't',
    'src/main.ts': 'm',
    'src/data/ok.parquet': 'o'
  })
  const listing = await listDataFiles(root)
  assert.deepEqual(listing.files.map((f) => f.path), ['keep.parquet', 'src/data/ok.parquet'])
})

test('reports truncation at the file limit', async () => {
  const root = await fixture({ 'a.csv': '1', 'b.csv': '1', 'c.csv': '1' })
  const listing = await listDataFiles(root, { maxFiles: 2 })
  assert.equal(listing.truncated, true)
  assert.equal(listing.files.length, 2)
})

test('answers an empty listing for a missing root instead of throwing', async () => {
  const root = path.join(tmpdir(), 'data-workbench-missing-root')
  const listing = await listDataFiles(root)
  assert.equal(listing.files.length, 0)
  assert.equal(listing.error, 'workspace-folder-not-found')
})
