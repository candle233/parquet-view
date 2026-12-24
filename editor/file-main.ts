// Entry two: a Parquet, CSV, NDJSON or Avro file opened as itself. The frame is handed the file's
// bytes and never its path, so it hashes the two ends and asks the worker which workspace file of
// that size has the same ends. The file's schema, Parquet metadata and first rows then show here,
// with a button that keeps the query that reads it as a document.
import type { DataFileController } from './file-controller'
import { createDataFileController, queryFor } from './file-controller'
import { createDataFileView } from './datafile-view'
import { installDataFileStyles } from './datafile-styles'
import { messages, resolveLocale, type Locale } from './i18n'
import { startBytes } from './sync'

export { queryFor }

const LANGUAGE_KEY = 'language'

/** The suffix the manifest matched, as a dotted one: the frame is told `parquet`, for example. */
const extensionOf = (fileType: string | undefined): string | undefined =>
  fileType === undefined || fileType === '' ? undefined : `.${fileType.replace(/^\./, '')}`

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const syncDocLang = (locale: Locale): void => {
  document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en'
}

async function boot(): Promise<void> {
  document.documentElement.classList.add('dw-frame')
  document.body.classList.add('dw-body', 'dw-file-body')
  installDataFileStyles(document)

  // Resolves once the theme and the first document are in; the bytes come with it.
  const doc = await startBytes()
  const syncColorScheme = (dark: boolean): void => {
    document.documentElement.classList.toggle('dark', dark)
    document.documentElement.style.colorScheme = dark ? 'dark' : 'light'
  }
  syncColorScheme(document.documentElement.classList.contains('dark'))
  orca.on('theme', ({ colorScheme }) => syncColorScheme(colorScheme === 'dark'))

  const settings = await orca.settings.get().catch((): Record<string, unknown> => ({}))
  const storedLang =
    settings.language === undefined || settings.language === 'auto'
      ? await orca.storage.get(LANGUAGE_KEY).catch(() => null)
      : null
  let locale: Locale = resolveLocale(
    settings.language === 'zh' || settings.language === 'en' ? settings.language : storedLang ?? settings.language,
    orca.locale
  )
  syncDocLang(locale)

  const initialWorkspaceId: string | null = await orca.host
    .call('workspace.readContext', undefined)
    .then((context) => context?.workspaceId ?? null)
    .catch(() => null)

  let controller: DataFileController | null = null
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

  const view = createDataFileView(
    {
      saveQuery: (file) => controller?.saveQuery(file),
      more: () => void controller?.nextPage(),
      prev: () => void controller?.prevPage(),
      selectTable: (tableName) => void controller?.selectTable(tableName),
      retryInspect: () => void controller?.retryInspect(),
      retryRows: () => void controller?.retryRows(),
      setLanguage: (next) => applyLanguage(next, true)
    },
    { locale }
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

  controller = createDataFileController(
    {
      locate: (input) => orca.plugin.request('workbench.locate', input),
      inspect: (input) => orca.plugin.request('workbench.inspect', input),
      run: (input) => orca.plugin.request('workbench.run', input),
      page: (input) => orca.plugin.request('workbench.page', input),
      cancel: (input) => orca.plugin.request('workbench.cancel', input),
      onRunState: (handler) => {
        const sub = orca.plugin.on('workbench.runState', handler)
        return () => sub.dispose()
      },
      saveQuery: (file, sql) => {
        if (!orca.files) return
        const name = (file.split('/').at(-1) ?? 'query').replace(/\.[^.]+$/, '')
        void orca.files.saveAs({ suggestedName: `${name}.duck.sql`, mimeType: 'text/plain', data: sql })
      }
    },
    view,
    {
      extension: extensionOf(doc.fileType),
      initialWorkspaceId
    }
  )

  // Support "Reload from Disk": Orca delivers fresh bytes through session.onReplace without
  // recreating the iframe, so re-run locate/inspect/preview cleanly in place.
  doc.onReplace?.((nextBytes) => {
    void controller?.reload(nextBytes)
  })

  await controller.start(doc.first)
}

boot().catch((error: unknown) => {
  const box = document.createElement('pre')
  box.style.cssText = 'margin:0;padding:12px;font:12px/1.5 monospace;color:var(--orca-destructive,#b00)'
  const fallbackLocale = resolveLocale('auto', typeof orca !== 'undefined' ? orca.locale : undefined)
  box.textContent = messages(fallbackLocale).bootErrorFile(messageOf(error))
  document.body.replaceChildren(box)
})
