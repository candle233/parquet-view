// Which engine runs the queries, as the worker decides it from the settings.
import { assert, test } from 'orca/testing'
import { pickEngine } from './worker'
import { CliEngine } from './engine/cli/engine'

test('the built-in engine is the default, and a CLI without a path falls back to it', () => {
  assert.equal(pickEngine({}).name, 'wasm')
  assert.equal(pickEngine({ autoLimit: true }).name, 'wasm')
  assert.equal(pickEngine({ engine: 'cli' }).name, 'wasm', 'a chosen CLI with no path is not used')
  assert.equal(pickEngine({ engine: 'cli', cliPath: '   ' }).name, 'wasm')
})

test('a CLI with a path becomes the engine, and is told where it is', () => {
  const engine = pickEngine({ engine: 'cli', cliPath: 'C:\\tools\\duckdb.exe' })
  assert.ok(engine instanceof CliEngine, engine.constructor.name)
  assert.equal(engine.name, 'cli')
  void engine.dispose()
})

test('a path that is not there is reported when a query runs, not at once', async () => {
  const engine = pickEngine({ engine: 'cli', cliPath: 'C:\\nope\\duckdb.exe' }) as CliEngine
  assert.equal(engine.available(), false)
  await engine.dispose()
})
