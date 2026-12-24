// Choices kept per machine: the plugin's own store is the only place a per-host value can live,
// since settings are one set for the whole plugin.
import { assert, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { StoredChoices } from './choices'

/** A storage that answers from a map, the way Orca's own does. */
function store(held: Record<string, string> = {}): { anApi: OrcaWorkerApi; held: Record<string, string>; deletes: string[] } {
  const data = { ...held }
  const deletes: string[] = []
  const anApi = {
    storage: {
      get: (key: string) => Promise.resolve(key in data ? data[key] : null),
      set: (key: string, value: unknown) => {
        data[key] = String(value)
        return Promise.resolve()
      },
      delete: (key: string) => {
        deletes.push(key)
        delete data[key]
        return Promise.resolve()
      },
      keys: () => Promise.resolve(Object.keys(data)),
      onDidChange: () => ({ dispose: () => undefined })
    }
  } as unknown as OrcaWorkerApi
  return { anApi, held: data, deletes }
}

test('each machine keeps a DuckDB path of its own', async () => {
  const { anApi } = store()
  const choices = new StoredChoices(anApi)
  assert.equal(await choices.engineFor('ssh:one'), null)
  await choices.remember('ssh:one', '/opt/duckdb/duckdb')
  await choices.remember('ssh:two', '/home/me/.local/bin/duckdb')
  // Two machines, two answers: the whole point of keeping this per host.
  assert.equal(await choices.engineFor('ssh:one'), '/opt/duckdb/duckdb')
  assert.equal(await choices.engineFor('ssh:two'), '/home/me/.local/bin/duckdb')
  // A machine with no choice of its own falls back to the setting.
  assert.equal(await choices.engineFor('ssh:three'), null)
})

test('a choice is trimmed, and an empty one forgets the machine', async () => {
  const { anApi, deletes } = store()
  const choices = new StoredChoices(anApi)
  await choices.remember('ssh:one', '  /usr/local/bin/duckdb  ')
  assert.equal(await choices.engineFor('ssh:one'), '/usr/local/bin/duckdb')
  await choices.remember('ssh:one', '   ')
  assert.equal(await choices.engineFor('ssh:one'), null)
  assert.deepEqual(deletes, ['remote/ssh:one'])
})

test('the machines that have a choice are listed, and no other key is read as one', async () => {
  const { anApi } = store({ 'remote/ssh:one': '/opt/duckdb', autoLimit: 'true', 'remote/ssh:two': '/usr/bin/duckdb' })
  const choices = new StoredChoices(anApi)
  const known = await choices.known()
  // Only the keys this feature wrote, with the host and the path each carries.
  assert.deepEqual(known.sort((a, b) => (a.hostId < b.hostId ? -1 : 1)), [
    { hostId: 'ssh:one', engine: '/opt/duckdb' },
    { hostId: 'ssh:two', engine: '/usr/bin/duckdb' }
  ])
})

test('a store that cannot be read leaves the choice to the setting', async () => {
  const anApi = {
    storage: {
      get: () => Promise.reject(new Error('no store')),
      keys: () => Promise.reject(new Error('no store')),
      set: () => Promise.reject(new Error('no store')),
      delete: () => Promise.reject(new Error('no store'))
    }
  } as unknown as OrcaWorkerApi
  const choices = new StoredChoices(anApi, () => undefined)
  // A broken store is not a reason to fail a query: the answer is "no choice", not an error.
  assert.equal(await choices.engineFor('ssh:one'), null)
  assert.deepEqual(await choices.known(), [])
  // A write that fails is not thrown at the person either: the query still runs.
  await choices.remember('ssh:one', '/opt/duckdb')
})

test('an answer is read once, so a page does not read the same key again', async () => {
  let reads = 0
  const anApi = {
    storage: {
      get: () => {
        reads++
        return Promise.resolve('/opt/duckdb')
      },
      set: () => Promise.resolve(),
      delete: () => Promise.resolve(),
      keys: () => Promise.resolve([])
    }
  } as unknown as OrcaWorkerApi
  const choices = new StoredChoices(anApi)
  await choices.engineFor('ssh:one')
  await choices.engineFor('ssh:one')
  await choices.engineFor('ssh:one')
  assert.equal(reads, 1)
})
