// The plugin's own worker. Orca starts it on the editor's first plugin.request, and stops it
// after a save or an idle period, so nothing here is kept between runs that a result needs.
// Queries never run in this process: every editor tab gets a DuckDB process of its own
// (src/service.ts hands them out), which goes with this one when it stops.
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import { CliEngine } from './engine/cli/engine'
import { BlockingEngine } from './engine/blocking/pool'
import { RemoteEngine } from './engine/remote/engine'
import { StoredChoices } from './engine/remote/choices'
import { StoredSshProfiles } from './engine/remote/ssh-discovery'
import { RemoteTransportRunner, SshEngine } from './engine/remote/ssh-engine'
import { OrcaTerminals } from './engine/remote/terminals'
import { SqliteEngine } from './engine/sqlite'
import type { SqlEngine } from './engine/types'
import { Workbench } from './service'
import { readSettings } from './settings'

/** The DuckDB process bundle, built by `node tools/build-vendor.mjs`. */
export const CHILD_PATH = fileURLToPath(new URL('../vendor/duckdb-child.cjs', import.meta.url))

/** The built-in engine: DuckDB in a child process, shipped with the plugin. */
export function createEngine(log?: (message: string) => void): SqlEngine {
  return new BlockingEngine({ childPath: CHILD_PATH, log })
}

/** The engine the settings name: the person's own duckdb executable, or the built-in one. The CLI
 *  is only used when a path is set for it; nothing is downloaded or looked up. */
export function pickEngine(settings: Record<string, unknown>, log?: (message: string) => void): SqlEngine {
  const chosen = readSettings(settings)
  if (chosen.engine === 'cli' && chosen.cliPath.trim() !== '') {
    log?.(`using the DuckDB CLI at ${chosen.cliPath}`)
    return new CliEngine({ cliPath: chosen.cliPath, log })
  }
  if (chosen.engine === 'cli') log?.('the DuckDB CLI engine was chosen but no path is set; using the built-in engine')
  return createEngine(log)
}

/**
 * The engine for a workspace whose files are on another machine: the DuckDB CLI that machine
 * already has, reached through an Orca terminal. Nothing is installed for it, and nothing is
 * downloaded: a machine without the CLI says so when the first query runs.
 *
 * The path is per machine, because it is a fact about that machine: the plugin knows DuckDB by
 * host, `remote/<hostId>` in its own store, and the setting is only what a machine with no choice
 * of its own uses. Empty means "look for it there", which is what most machines need.
 */
export async function remoteEngineFor(
  orca: OrcaWorkerApi,
  terminals: OrcaTerminals,
  choices: StoredChoices,
  settings: Record<string, unknown>,
  hostId: string,
  workspaceId: string,
  log?: (message: string) => void
): Promise<SqlEngine> {
  const own = await choices.engineFor(hostId)
  const chosen = readSettings(settings)
  // The machine's own choice first; then the setting; empty means the plugin looks for it there.
  const engine = own ?? chosen.remoteCliPath.trim()
  log?.(
    engine === ''
      ? `looking for DuckDB on the machine of workspace ${workspaceId} (${hostId})`
      : `using ${engine} on the machine of workspace ${workspaceId} (${hostId})${own === null ? ', from the setting' : ''}`
  )
  return new RemoteEngine({ workspaceId, hostId, engine, log }, terminals)
}

let current: Workbench | null = null

/** The settings as last read, for the choices made while a query runs. */
let settingsNow: Record<string, unknown> = {}

/** Binds a workbench to the `orca` object Orca passed, and notes where this worker runs. */export function activateWith(orca: OrcaWorkerApi, bench: Workbench): void {
  current = bench
  orca.log(`data-workbench worker node ${process.version} from ${import.meta.url}`)
  bench.register(orca)
}

export default function activate(orca: OrcaWorkerApi): void {
  const say = (message: string): void => orca.log(message)
  const terminals = new OrcaTerminals(orca, { log: say })
  const choices = new StoredChoices(orca, say)
  const sshProfiles = new StoredSshProfiles(orca, say)
  const remoteRunner = new RemoteTransportRunner({ log: say })
  let resolveReady!: () => void
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve
  })
  const bench = new Workbench({
    engine: pickEngine({}, say),
    ready,
    sqliteEngine: new SqliteEngine(),
    log: say,
    // A remote workspace's queries run where its files are: in the DuckDB the machine has, over
    // the terminal Orca opened there. Each machine can have a path of its own, kept by host.
    remoteEngine: (hostId, _folder, workspaceId) => remoteEngineFor(orca, terminals, choices, settingsNow, hostId, workspaceId, say),
    sshEngine: async (target, hostId) => {
      const own = await choices.engineFor(hostId)
      const chosen = readSettings(settingsNow)
      const engine = own ?? target.engine ?? chosen.remoteCliPath.trim()
      return new SshEngine({ target, engine, runner: remoteRunner, log: say })
    },
    sshProfiles,
    remoteChoices: choices,
    closeRemotes: async () => {
      await terminals.closeAll()
      remoteRunner.dispose()
    }
  })
  activateWith(orca, bench)
  // The engine is chosen from the settings before the first query or inspect runs, preventing a
  // cold-start race where an early request binds to the default engine and is disposed mid-flight.
  void orca.settings
    .get()
    .then(async (settings) => {
      settingsNow = settings as Record<string, unknown>
      await bench.useEngine(pickEngine(settings, say))
    })
    .catch((error: unknown) => say(`could not read the settings: ${error instanceof Error ? error.message : String(error)}`))
    .finally(() => resolveReady())
}

export async function deactivate(): Promise<void> {
  const bench = current
  current = null
  await bench?.dispose()
}
