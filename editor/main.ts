// The query editor's entry. Orca transpiles this module and loads it in an isolated frame for a
// .duck.sql (or .sql) file; it wires the document, the SQL editor, the worker and the view.
import { fingerprintOf } from '../src/fingerprint'
import { applyTheme, applyTypography, createSqlEditor } from './ace'
import { attachCompletions } from './completer'
import { QueryClient } from './controller'
import { cellDetail } from './detail'
import { formatBytes, insertSqlFor, pageToCsv, pageToJson, pageToTsv, previewSqlFor } from './format'
import { localizeSshLabel, messages, resolveLocale, type Locale } from './i18n'
import { installStyles } from './styles'
import { start } from './sync'
import { createView, type PageExportFormat } from './view'
import type { DataFile, ExportFormat, ExportPlan, InspectOutput, SaveSshProfileInput } from '../src/protocol'

/** Where the editor keeps the automatic-limit switch between documents. */
const AUTO_LIMIT_KEY = 'autoLimit'
/** Fallback storage key for UI language if settings.set is unavailable. */
const LANGUAGE_KEY = 'language'

/** True once Orca's frame shell has marked the document as dark. */
const isDark = (): boolean => document.documentElement.classList.contains('dark')

const syncColorScheme = (dark: boolean): void => {
  document.documentElement.classList.toggle('dark', dark)
  document.documentElement.style.colorScheme = dark ? 'dark' : 'light'
}

const syncDocLang = (locale: Locale): void => {
  document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en'
}

/** Puts text on the clipboard, and says how it went in the status line. */
async function copyText(text: string, view: { notice(message: string): void }, locale: Locale): Promise<void> {
  const m = messages(locale)
  try {
    await navigator.clipboard.writeText(text)
    view.notice(m.noticeCopied)
    return
  } catch {
    // A frame whose clipboard permission is refused; a hidden textarea and execCommand still work there.
    const area = document.createElement('textarea')
    area.value = text
    area.style.cssText = 'position:fixed;top:-1000px;left:-1000px;opacity:0'
    document.body.append(area)
    area.select()
    const copied = document.execCommand('copy')
    area.remove()
    view.notice(copied ? m.noticeCopied : m.noticeCopyUnavailable)
  }
}

async function boot(): Promise<void> {
  document.documentElement.classList.add('dw-frame')
  document.body.classList.add('dw-body')
  installStyles(document)

  // Resolves once the theme, the locale and the first document are in.
  const doc = await start()
  syncColorScheme(isDark())

  // Start resolving the document's workspace immediately in parallel with Ace/DOM boot so the
  // file tree is already bound and populated on the very first paint.
  const initialWorkspacePromise = (async (): Promise<{ focusedId: string | null; matchedId: string | null }> => {
    const initialCtx = await orca.host.call('workspace.readContext', undefined).catch(() => null)
    const focusedId = initialCtx?.workspaceId ?? null
    if (doc.value.trim() !== '') {
      try {
        const encoder = new TextEncoder()
        const lfText = doc.value.replace(/\r\n/g, '\n')
        const crlfText = lfText.replace(/\n/g, '\r\n')
        const [lfPrint, crlfPrint] = await Promise.all([
          fingerprintOf(encoder.encode(lfText)),
          crlfText !== lfText ? fingerprintOf(encoder.encode(crlfText)) : Promise.resolve(undefined)
        ])
        const located = await orca.plugin.request('workbench.locate', {
          workspaceId: focusedId,
          fingerprint: lfPrint,
          ...(crlfPrint ? { alternateFingerprint: crlfPrint } : {}),
          extension: '.sql',
          sql: doc.value
        })
        const matchedId = located.workspaceId ?? (located.matches.length > 0 ? focusedId : null)
        if (matchedId) return { focusedId, matchedId }
      } catch {
        // Fall through to focused workspace / workspace choices.
      }
    }
    return { focusedId, matchedId: focusedId }
  })()

  const settings = await orca.settings.get().catch((): Record<string, unknown> => ({}))
  const storedLang = settings.language === undefined || settings.language === 'auto'
    ? await orca.storage.get(LANGUAGE_KEY).catch(() => null)
    : null
  let locale: Locale = resolveLocale(
    settings.language === 'zh' || settings.language === 'en' ? settings.language : storedLang ?? settings.language,
    orca.locale
  )
  syncDocLang(locale)

  const wanted = Number(settings.pageSize)
  const pageSize = Number.isInteger(wanted) && wanted >= 1 && wanted <= 5000 ? wanted : 100

  // The frame has no file path. The focused workspace is the one relative SQL paths resolve from.
  let workspaceId: string | null = null
  let localWorkspaceId: string | null = null
  let lastRunSql = ''
  const client = new QueryClient({
    request: (name, input, options) => orca.plugin.request(name, input, options),
    listen: (handler) => {
      const subscription = orca.plugin.on('workbench.runState', handler)
      return () => subscription.dispose()
    }
  })
  // The automatic-limit switch is the person's choice, kept across documents and restarts.
  void orca.storage
    .get(AUTO_LIMIT_KEY)
    .then((kept) => {
      if (typeof kept === 'boolean') client.setAutoLimit(kept)
    })
    .catch(() => undefined)

  // Paths from the tree, columns of the last result, and columns seen via file Schema inspect.
  const columnsSeen = new Set<string>()

  const run = async (batch?: { limit?: number; offset?: number }): Promise<void> => {
    if (client.snapshot.phase === 'running') return
    // What Orca holds is what ran: send pending typing first.
    await doc.flush().catch(() => undefined)
    const selected = editor.getSelectedText().trim()
    const sql = batch ? lastRunSql || selected || editor.getValue() : selected || editor.getValue()
    lastRunSql = sql
    await client.run({
      workspaceId,
      sql,
      ...(batch?.limit !== undefined ? { limit: batch.limit } : {}),
      ...(batch?.offset !== undefined ? { offset: batch.offset } : {})
    })
  }

  /** Exports only the currently visible result page locally via Orca's save dialog. */
  const exportPage = async (format: PageExportFormat): Promise<void> => {
    const m = messages(locale)
    const page = client.snapshot.page.data
    if (!page) return
    if (!orca.files) {
      view.notice(m.noticeNoSaveDialog)
      return
    }
    const content = format === 'csv' ? pageToCsv(page) : format === 'json' ? pageToJson(page) : pageToTsv(page)
    const mimeType = format === 'csv' ? 'text/csv' : format === 'json' ? 'application/json' : 'text/tab-separated-values'
    const suggestedName = `page-${page.page}.${format}`
    const saved = await orca.files.saveAs({ suggestedName, mimeType, data: content }).catch(() => ({ status: 'cancelled' as const }))
    view.notice(saved.status === 'saved' ? m.noticeExportedPage(suggestedName) : m.noticeSaveCancelled)
  }

  /** Encodes a direct SSH target into the worker's virtual `ssh-direct://` workspaceId in the browser. */
  const encodeDirectSshId = (input: SaveSshProfileInput): string => {
    const payload = {
      host: input.host.trim(),
      path: input.path.trim() || '~',
      ...(input.user?.trim() ? { user: input.user.trim() } : {}),
      ...(input.port ? { port: input.port } : {}),
      ...(input.engine?.trim() ? { engine: input.engine.trim() } : {})
    }
    const bytes = new TextEncoder().encode(JSON.stringify(payload))
    let bin = ''
    for (const b of bytes) bin += String.fromCharCode(b)
    const b64url = btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    return `ssh-direct://${b64url}`
  }

  const refreshSshModal = async (): Promise<void> => {
    view.showSsh(null)
    try {
      const answer = await orca.plugin.request('workbench.sshSources', {})
      view.showSsh(answer.sources)
    } catch (error) {
      view.showSsh([], error instanceof Error ? error.message : String(error))
    }
  }

  const switchToSsh = (id: string, label: string): void => {
    if (workspaceId !== null && !workspaceId.startsWith('ssh-direct://')) localWorkspaceId = workspaceId
    workspaceId = id
    view.setSshBanner(label)
    view.notice(messages(locale).noticeSwitchedSsh(localizeSshLabel(label, locale)))
    void client.loadFiles(workspaceId)
  }

  /** Shows a file's schema and Parquet metadata in the result area. */
  const inspect = async (file: DataFile): Promise<void> => {
    view.showInspect(file, null)
    const answer: InspectOutput = await orca.plugin
      .request('workbench.inspect', { workspaceId, path: file.path })
      .catch((error: unknown) => ({
        path: file.path,
        schema: { title: '', columns: [], rows: [] },
        metadata: [],
        error: { message: error instanceof Error ? error.message : String(error) }
      }))
    // Feed inspected column names into SQL autocomplete so data fields are ready as soon as the user types.
    const nameCol = answer.schema.columns.findIndex((c) => c === 'column_name' || c === 'name')
    if (nameCol >= 0) {
      for (const row of answer.schema.rows) {
        const value = row[nameCol]
        if (typeof value === 'string' && value.trim() !== '') columnsSeen.add(value)
      }
    }
    view.showInspect(file, answer)
  }

  /** Writes the whole result to a file: in pieces for the save dialog, or where the worker put it. */
  const exportResult = async (format: ExportFormat): Promise<void> => {
    const m = messages(locale)
    const { runId } = client.snapshot
    if (runId === null) return
    let plan: ExportPlan
    try {
      plan = await orca.plugin.request('workbench.export', { runId, format })
    } catch (error) {
      view.notice(m.noticeExportFailed(error instanceof Error ? error.message : String(error)))
      return
    }
    if (plan.remote === true) {
      // The file is on the machine the workspace is on; this one cannot open it.
      view.notice(m.noticeExportRemote(plan.path))
      return
    }
    if (plan.tooLarge) {
      // Past what the save dialog takes; the worker's own file stays where it is.
      view.notice(m.noticeExportTooLarge(formatBytes(plan.bytes), plan.path))
      return
    }
    if (!orca.files) {
      view.notice(m.noticeNoSaveDialog)
      return
    }
    const pieces: Uint8Array[] = []
    let offset = 0
    try {
      for (;;) {
        const chunk = await orca.plugin.request('workbench.exportChunk', { runId, format, offset, length: plan.chunkBytes })
        const bytes = Uint8Array.from(atob(chunk.base64), (character) => character.charCodeAt(0))
        pieces.push(bytes)
        offset += bytes.length
        if (chunk.done) break
      }
    } catch (error) {
      view.notice(m.noticeExportReadBackFailed(error instanceof Error ? error.message : String(error)))
      return
    }
    const data = new Uint8Array(offset)
    let at = 0
    for (const piece of pieces) {
      data.set(piece, at)
      at += piece.length
    }
    const saved = await orca.files.saveAs({ suggestedName: plan.suggestedName, mimeType: plan.mimeType, data }).catch(() => ({ status: 'cancelled' as const }))
    view.notice(saved.status === 'saved' ? m.noticeSavedFile(plan.suggestedName) : m.noticeSaveCancelled)
  }

  const applyLanguage = (next: Locale, persist: boolean): void => {
    locale = next
    syncDocLang(locale)
    view.setLocale(locale)
    if (persist) {
      void orca.settings
        .set(LANGUAGE_KEY, next)
        .then(() => orca.storage.delete(LANGUAGE_KEY).catch(() => undefined))
        .catch(() => orca.storage.set(LANGUAGE_KEY, next).catch(() => undefined))
    }
  }

  const view = createView(
    {
      run: () => void run(),
      runBatch: (batch) => void run(batch),
      cancel: () => void client.cancel(),
      open: (page) => void client.loadPage(page),
      pageSize: (size) => void client.setPageSize(size),
      more: () => void client.more(),
      refresh: () => void client.loadFiles(workspaceId),
      pick: (file) => {
        editor.insert(insertSqlFor(file))
        editor.focus()
      },
      preview: (file) => {
        const sql = previewSqlFor(file, pageSize)
        lastRunSql = sql
        editor.setValue(sql, -1)
        void client.run({ workspaceId, sql })
      },
      sort: (column) => void client.sortBy(column),
      search: (text) => void client.search(text),
      setFilters: (filters) => void client.setFilters(filters),
      autoLimit: (on) => {
        client.setAutoLimit(on)
        // Remembered, so the next query document starts the way this one was left.
        void orca.storage.set(AUTO_LIMIT_KEY, on).catch(() => undefined)
      },
      copy: () => {
        const page = client.snapshot.page.data
        if (page) void copyText(pageToTsv(page), view, locale)
      },
      detail: (column, text) => view.showDetail(cellDetail(column, text, locale)),
      inspect: (file) => void inspect(file),
      closeInspect: () => view.closeInspect(),
      exportResult: (format) => void exportResult(format),
      exportPage: (format) => void exportPage(format),
      loadSchema: () => void client.loadSchema(),
      loadStats: () => void client.loadStats(),
      openEngine: () => {
        void orca.plugin
          .request('workbench.remoteEngine', { workspaceId })
          .then((state) => view.showEngine(state))
          .catch((error: unknown) => view.notice(messages(locale).noticeEngineReadFailed(error instanceof Error ? error.message : String(error))))
      },
      saveEngine: (engine) => {
        void orca.plugin
          .request('workbench.setRemoteEngine', { workspaceId, engine })
          .then((state) => {
            view.showEngine(state)
            const m = messages(locale)
            view.notice(state.from === 'machine' ? m.noticeEngineSaved(state.engine) : m.noticeEngineReset)
          })
          .catch((error: unknown) => view.notice(messages(locale).noticeEngineSaveFailed(error instanceof Error ? error.message : String(error))))
      },
      openSsh: () => void refreshSshModal(),
      connectSsh: (input) => {
        const id = encodeDirectSshId(input)
        const label = input.label || `${input.user ? `${input.user}@` : ''}${input.host}:${input.path}`
        switchToSsh(id, label)
      },
      saveSsh: (input) => {
        void orca.plugin
          .request('workbench.saveSshProfile', input)
          .then(({ profile, workspaceId: id }) => switchToSsh(id, profile.label))
          .catch((error: unknown) => view.notice(messages(locale).noticeSshSaveFailed(error instanceof Error ? error.message : String(error))))
      },
      deleteSsh: (id) => {
        void orca.plugin
          .request('workbench.deleteSshProfile', { id })
          .then(() => refreshSshModal())
          .catch((error: unknown) => view.notice(messages(locale).noticeSshDeleteFailed(error instanceof Error ? error.message : String(error))))
      },
      backToLocal: () => {
        view.setSshBanner(null)
        workspaceId = localWorkspaceId
        view.notice(messages(locale).noticeBackLocal)
        void client.loadFiles(workspaceId)
      },
      chooseWorkspace: (id) => {
        view.setSshBanner(null)
        localWorkspaceId = id
        workspaceId = id
        void client.loadFiles(id)
      },
      setLanguage: (next) => applyLanguage(next, true)
    },
    { pageSize, locale }
  )
  document.body.append(view.root)

  // Stay in sync when language changes in Orca Settings or in another open editor tab.
  orca.settings.onDidChange(({ key }) => {
    if (key !== LANGUAGE_KEY) return
    void orca.settings
      .get(LANGUAGE_KEY)
      .then((value) => {
        if (value === 'auto') void orca.storage.delete(LANGUAGE_KEY).catch(() => undefined)
        applyLanguage(resolveLocale(value, orca.locale), false)
      })
      .catch(() => undefined)
  })
  orca.storage.onDidChange(({ key }) => {
    if (key !== LANGUAGE_KEY) return
    void orca.storage
      .get(LANGUAGE_KEY)
      .then((value) => {
        if (value === 'zh' || value === 'en') applyLanguage(value, false)
      })
      .catch(() => undefined)
  })

  const editor = createSqlEditor(view.editorHost, { dark: isDark(), run: () => void run() })
  editor.setValue(doc.value, -1)
  editor.setReadOnly(doc.readOnly)
  editor.session.on('change', () => doc.change(editor.getValue()))

  attachCompletions(editor, view.editorHost, {
    context: () => {
      for (const name of client.snapshot.page.data?.columns ?? []) columnsSeen.add(name)
      for (const column of client.snapshot.schema?.columns ?? []) columnsSeen.add(column.name)
      return { files: client.snapshot.files.map((file) => file.path), columns: [...columnsSeen], locale }
    }
  })
  // The file changed outside the editor: show it, keeping the cursor where it still makes sense.
  doc.onReplace((value) => {
    if (value === editor.getValue()) return
    const cursor = editor.getCursorPosition()
    editor.setValue(value, -1)
    editor.moveCursorToPosition(cursor)
  })

  client.subscribe(() => view.render(client.snapshot))
  view.render(client.snapshot)

  orca.on('theme', ({ colorScheme }) => {
    const dark = colorScheme === 'dark'
    syncColorScheme(dark)
    applyTheme(editor, dark)
  })
  // Orca's own editor font, on the versions that report it.
  if (orca.host.has('editor.readTypography')) {
    const follow = (typography: Parameters<typeof applyTypography>[1]): void => applyTypography(editor, typography)
    void orca.host.call('editor.readTypography', undefined).then(follow).catch(() => undefined)
    orca.on('editor.typography.changed', follow)
  }

  new ResizeObserver(() => editor.resize(true)).observe(view.editorHost)

  let lastFocusedId: string | null = null
  /** Asks Orca which workspace is focused; a query resolves its paths against that folder. */
  const followWorkspace = async (onlyIfChanged = false): Promise<boolean> => {
    const context = await orca.host.call('workspace.readContext', undefined).catch(() => null)
    const next = context?.workspaceId ?? null
    if (onlyIfChanged && next === lastFocusedId) return true
    lastFocusedId = next
    if (next !== null) localWorkspaceId = next
    if (workspaceId?.startsWith('ssh-direct://')) return true
    if (next === null) return false
    if (next === workspaceId) return true
    workspaceId = next
    await client.loadFiles(workspaceId)
    return true
  }

  const initFiles = (async (): Promise<void> => {
    const { focusedId, matchedId } = await initialWorkspacePromise
    lastFocusedId = focusedId
    if (matchedId) {
      localWorkspaceId = matchedId
      workspaceId = matchedId
      await client.loadFiles(workspaceId)
    } else {
      await client.loadFiles(null)
      // If Orca lists exactly one local workspace, select it automatically instead of prompting.
      if (client.snapshot.root === null && client.snapshot.choices.length === 1) {
        const only = client.snapshot.choices[0]
        localWorkspaceId = only.id
        workspaceId = only.id
        await client.loadFiles(only.id)
      }
    }
  })()

  await initFiles
  // The focused workspace changes by switching workspaces, as a person does all day.
  // `workspace.changed` immediately replays the current context to each new subscriber; ignore that
  // initial replay so it does not clobber a workspace that was just auto-located for this document.
  orca.on('workspace.changed', () => void followWorkspace(true))

  editor.focus()
}

boot().catch((error: unknown) => {
  const box = document.createElement('pre')
  box.style.cssText = 'margin:0;padding:12px;font:12px/1.5 monospace;color:var(--orca-destructive,#b00)'
  const fallbackLocale = resolveLocale('auto', typeof orca !== 'undefined' ? orca.locale : undefined)
  box.textContent = messages(fallbackLocale).bootErrorQuery(error instanceof Error ? error.message : String(error))
  document.body.replaceChildren(box)
})
