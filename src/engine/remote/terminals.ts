// Orca's own terminal, used as the wire to another machine.
//
// `terminal.create` opens a shell in a workspace, in the background, and answers a handle;
// `terminal.sendText` types into it and presses Enter; `terminal.read` answers the newest rows the
// screen holds. That is the whole channel: it is how Orca reaches an SSH or runtime workspace, and
// a plugin has no other way there.
//
// One terminal per editor tab. Two tabs share nothing, so a long query in one cannot make another
// tab's page wait behind it, and each tab's history of answers stays its own.
import type { OrcaWorkerApi } from 'orca/worker'
import type { RemoteTerminal, RemoteTerminals } from './engine'

export interface OrcaTerminalsOptions {
  /** How long `terminal.create` may take: Orca has to reach the machine first. */
  openTimeoutMs?: number
  log?: (message: string) => void
}

interface Session {
  terminalId: string
  workspaceId: string
}

export class OrcaTerminals implements RemoteTerminals {
  private readonly orca: OrcaWorkerApi
  private readonly options: OrcaTerminalsOptions
  /** One terminal per owner, with the workspace it was opened for: a new workspace opens a new one. */
  private readonly sessions = new Map<string, Session>()
  /** Opening the same owner's terminal twice at once must not open two. */
  private readonly opening = new Map<string, Promise<RemoteTerminal>>()

  constructor(orca: OrcaWorkerApi, options: OrcaTerminalsOptions = {}) {
    this.orca = orca
    this.options = options
  }

  async open(owner: string, workspaceId: string): Promise<RemoteTerminal> {
    const held = this.sessions.get(owner)
    if (held !== undefined) {
      if (held.workspaceId === workspaceId) return this.channel(held)
      // The editor moved to another workspace: its old terminal is of no further use.
      await this.close(owner)
    }
    const pending = this.opening.get(owner)
    if (pending !== undefined) return pending
    const started = this.create(owner, workspaceId)
    this.opening.set(owner, started)
    try {
      return await started
    } finally {
      this.opening.delete(owner)
    }
  }

  private async create(owner: string, workspaceId: string): Promise<RemoteTerminal> {
    const timeout = this.options.openTimeoutMs ?? 30_000
    const timer = new Promise<never>((_, reject) => {
      const handle = setTimeout(() => reject(new Error(`Orca did not open a terminal within ${String(Math.round(timeout / 1000))} s.`)), timeout)
      handle.unref?.()
    })
    const { terminalId } = await Promise.race([
      this.orca.host.call('terminal.create', { workspaceId, title: 'Data Workbench' }),
      timer
    ])
    this.options.log?.(`opened terminal ${terminalId} for the workspace on the other machine`)
    const session: Session = { terminalId, workspaceId }
    this.sessions.set(owner, session)
    return this.channel(session)
  }

  /** The channel over one terminal: type a line, read the screen. */
  private channel(session: Session): RemoteTerminal {
    return {
      send: (line) => this.orca.host.call('terminal.sendText', { terminalId: session.terminalId, text: line, enter: true }).then(() => undefined),
      read: async (maxRows) => {
        const request = maxRows === undefined ? { terminalId: session.terminalId } : { terminalId: session.terminalId, maxLines: maxRows }
        const answer = await this.orca.host.call('terminal.read', request)
        return answer.lines
      }
    }
  }

  /** Closes the owner's terminal, if this plugin opened one for it. */
  async close(owner: string): Promise<void> {
    const session = this.sessions.get(owner)
    if (session === undefined) return
    this.sessions.delete(owner)
    // `terminal.close` arrived in Orca 1.4.259; on an older one the terminal stays, which costs a
    // pane and nothing else, and the channel is dropped either way.
    if (!this.orca.host.has('terminal.close')) return
    await this.orca.host.call('terminal.close', { terminalId: session.terminalId }).catch((error: unknown) => {
      // An already-closed terminal is not an error worth carrying up: the channel is gone either way.
      this.options.log?.(`could not close terminal ${session.terminalId}: ${error instanceof Error ? error.message : String(error)}`)
      return { closed: true as const }
    })
  }

  /** Closes every terminal this plugin opened: the worker is stopping. */
  async closeAll(): Promise<void> {
    for (const owner of [...this.sessions.keys()]) await this.close(owner)
  }
}
