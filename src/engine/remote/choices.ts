// Per-machine choices for the DuckDB on the other end.
//
// A plugin's settings are one set for the whole plugin: `settings.get()` has no workspace or host
// in it, so there is exactly one "DuckDB CLI on the remote machine" and no way to give three
// servers three answers there. What is needed is one value per machine, and the plugin's own
// storage has keys to spare, so the value that varies travels there instead: `remote/<hostId>`
// holds the engine path a person chose for that machine, and the setting holds the fallback.
//
// The path is also right to keep per machine: it is a fact about that machine (this one has
// DuckDB at /opt/duckdb, that one at ~/.local/bin), not about the plugin.
import type { OrcaWorkerApi } from 'orca/worker'

/** Where one machine's choice lives in the plugin's own store. */
const keyFor = (hostId: string): string => `remote/${hostId}`

export interface RemoteChoices {
  /** The engine path chosen for that machine; null when it has none and the setting decides. */
  engineFor(hostId: string): Promise<string | null>
  /** Remembers a choice for that machine; an empty string forgets it. */
  remember(hostId: string, engine: string): Promise<void>
  /** The machines that have a choice of their own: what the editor lists. */
  known(): Promise<{ hostId: string; engine: string }[]>
}

/** Choices kept in the plugin's storage, readable while Orca runs and after it restarts. */
export class StoredChoices implements RemoteChoices {
  private readonly orca: OrcaWorkerApi
  private readonly log?: (message: string) => void
  /** Answers already read, so a page does not read the same key again. */
  private readonly read = new Map<string, string | null>()

  constructor(orca: OrcaWorkerApi, log?: (message: string) => void) {
    this.orca = orca
    this.log = log
  }

  async engineFor(hostId: string): Promise<string | null> {
    const held = this.read.get(hostId)
    if (held !== undefined) return held
    const answer = await this.orca.storage.get(keyFor(hostId)).catch((error: unknown) => {
      // A store that cannot be read is not a reason to fail a query: the setting decides instead.
      this.log?.(`could not read the engine for ${hostId}: ${error instanceof Error ? error.message : String(error)}`)
      return null
    })
    const engine = typeof answer === 'string' && answer.trim() !== '' ? answer.trim() : null
    this.read.set(hostId, engine)
    return engine
  }

  async remember(hostId: string, engine: string): Promise<void> {
    const trimmed = engine.trim()
    this.read.set(hostId, trimmed === '' ? null : trimmed)
    try {
      if (trimmed === '') await this.orca.storage.delete(keyFor(hostId))
      else await this.orca.storage.set(keyFor(hostId), trimmed)
    } catch (error) {
      this.log?.(`could not remember the engine for ${hostId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async known(): Promise<{ hostId: string; engine: string }[]> {
    const keys = await this.orca.storage.keys().catch((error: unknown) => {
      this.log?.(`could not list the stored choices: ${error instanceof Error ? error.message : String(error)}`)
      return [] as string[]
    })
    const found: { hostId: string; engine: string }[] = []
    for (const key of keys) {
      if (!key.startsWith('remote/')) continue
      const hostId = key.slice('remote/'.length)
      const engine = await this.engineFor(hostId)
      if (engine !== null) found.push({ hostId, engine })
    }
    return found
  }
}
