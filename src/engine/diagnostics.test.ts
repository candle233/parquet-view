// Runs src/engine/diagnostics.ts in Node with `orca plugin test`. Fixtures live in the system
// temp folder, never inside the plugin.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, assert, test } from 'orca/testing'
import { checkPaths } from './diagnostics'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function fixture(layout: Record<string, string>): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'data-workbench-paths-'))
  roots.push(root)
  for (const [relative, content] of Object.entries(layout)) {
    const target = path.join(root, ...relative.split('/'))
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, content)
  }
  return root
}

test('passes when every file the SQL names exists under the root', async () => {
  const root = await fixture({ 'data/a.parquet': 'P', 'b.csv': 'x' })
  assert.equal(await checkPaths(root, "SELECT * FROM read_parquet('data/a.parquet'), read_csv('b.csv')"), null)
})

test('names the first missing file and the folder relative paths resolve from', async () => {
  const root = await fixture({ 'data/a.parquet': 'P' })
  const problem = await checkPaths(root, "SELECT * FROM read_parquet('data/missing.parquet')")
  assert.ok(problem, 'expected a problem')
  assert.equal(problem.message, `File not found: 'data/missing.parquet'.`)
  assert.equal(problem.hint, `Relative paths resolve from the workspace root: ${root}`)
})

test('suggests a data file with the same name elsewhere under the root', async () => {
  const root = await fixture({ 'queries/q.duck.sql': '', 'data/old/sales.parquet': 'P' })
  const problem = await checkPaths(root, "SELECT * FROM read_parquet('sales.parquet')")
  assert.ok(problem, 'expected a problem')
  assert.equal(problem.hint, `Relative paths resolve from the workspace root: ${root}. A file with that name is at 'data/old/sales.parquet'.`)
})

test('checks a glob pattern against the folder', async () => {
  const root = await fixture({ 'data/2024/a.parquet': 'P' })
  assert.equal(await checkPaths(root, "SELECT * FROM read_parquet('data/**/*.parquet')"), null)
  const problem = await checkPaths(root, "SELECT * FROM read_parquet('data/1999/*.parquet')")
  assert.ok(problem, 'expected a problem')
  assert.equal(problem.message, `No file matches: 'data/1999/*.parquet'.`)
})

test('leaves absolute paths and URLs to the engine', async () => {
  const root = await fixture({})
  assert.equal(await checkPaths(root, "SELECT * FROM read_csv('C:/elsewhere/x.csv')"), null)
  assert.equal(await checkPaths(root, "SELECT * FROM read_csv('https://example.invalid/x.csv')"), null)
})

test('has nothing to check when the SQL builds its paths dynamically', async () => {
  const root = await fixture({})
  assert.equal(await checkPaths(root, "SELECT * FROM read_parquet('data/' || name || '.parquet')"), null)
})
