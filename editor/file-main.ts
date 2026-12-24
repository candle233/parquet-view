// Entry two: directly opening a Parquet, CSV/TSV, JSON/NDJSON, Avro, SQLite or DuckDB file.
// Boots straight into the full Query Workbench (without ever modifying the underlying data file),
// locates the file by byte fingerprint, pre-fills an auto-limited query, and runs it immediately.
import type { DataFile } from '../src/protocol'
import { createDataFileOpener, queryFor, type DataFileOpenerHost } from './file-opener'
import { messages, resolveLocale } from './i18n'
import { startBytes } from './sync'
import { mountWorkbench, prepareWorkbenchDocument } from './workbench-frame'

export { queryFor }

/** The suffix the manifest matched, as a dotted one: the frame is told `parquet`, for example. */
const extensionOf = (fileType: string | undefined): string | undefined =>
  fileType === undefined || fileType === '' ? undefined : `.${fileType.replace(/^\./, '')}`

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

async function boot(): Promise<void> {
  prepareWorkbenchDocument()

  // Resolves once the theme and the first bytes document are in; never writes back to the data file.
  const doc = await startBytes()

  const initialWorkspaceId: string | null = await orca.host
    .call('workspace.readContext', undefined)
    .then((context) => context?.workspaceId ?? null)
    .catch(() => null)

  let activeFile: DataFile | null = null

  const wb = await mountWorkbench({
    initialSql: '',
    readOnly: false,
    saveSql: async (sql) => {
      const m = messages(wb.getLocale())
      if (!orca.files) {
        wb.view.notice(m.noticeNoSaveDialog)
        return
      }
      const stem = (activeFile?.path.split('/').at(-1) ?? 'query').replace(/\.[^.]+$/, '') || 'query'
      const suggestedName = `${stem}.duck.sql`
      const saved = await orca.files
        .saveAs({ suggestedName, mimeType: 'text/plain', data: sql })
        .catch(() => ({ status: 'cancelled' as const }))
      wb.view.notice(saved.status === 'saved' ? m.noticeSavedFile(suggestedName) : m.noticeSaveCancelled)
    }
  })

  const host: DataFileOpenerHost = {
    locate: (input) => orca.plugin.request('workbench.locate', input),
    inspect: (input) => orca.plugin.request('workbench.inspect', input)
  }

  const opener = createDataFileOpener(
    host,
    {
      getLocale: () => wb.getLocale(),
      getSql: () => wb.getSql(),
      setSql: (sql) => wb.setSql(sql),
      setWorkspace: (id) => wb.setWorkspaceId(id),
      loadFiles: (id) => wb.loadFiles(id),
      setActiveFile: (file) => {
        activeFile = file
        wb.setActiveFile(file)
      },
      setBanner: (banner) => wb.view.setBanner(banner),
      notice: (msg) => wb.view.notice(msg),
      runSql: (sql, opts) => wb.runSql(sql, opts),
      seedColumns: (cols) => wb.seedColumns(cols)
    },
    {
      extension: extensionOf(doc.fileType),
      initialWorkspaceId
    }
  )

  doc.onReplace?.((nextBytes) => {
    void opener.reload(nextBytes)
  })

  await opener.start(doc.first)
  wb.editor.focus()
}

boot().catch((error: unknown) => {
  const box = document.createElement('pre')
  box.style.cssText = 'margin:0;padding:12px;font:12px/1.5 monospace;color:var(--orca-destructive,#b00)'
  const fallbackLocale = resolveLocale('auto', typeof orca !== 'undefined' ? orca.locale : undefined)
  box.textContent = messages(fallbackLocale).bootErrorFile(messageOf(error))
  document.body.replaceChildren(box)
})
