// Entry one: a `.duck.sql` (or `.sql`) query document. Wires Orca's editable text document
// session to the shared Query Workbench frame.
import { fingerprintOf } from '../src/fingerprint'
import { messages, resolveLocale } from './i18n'
import { start } from './sync'
import { mountWorkbench, prepareWorkbenchDocument } from './workbench-frame'

async function boot(): Promise<void> {
  prepareWorkbenchDocument()

  // Resolves once the theme, the locale and the first document are in.
  const doc = await start()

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

  const wb = await mountWorkbench({
    initialSql: doc.value,
    readOnly: doc.readOnly,
    beforeRun: () => doc.flush(),
    onEditorChange: (value) => doc.change(value)
  })

  // The file changed outside the editor: show it, keeping the cursor where it still makes sense.
  doc.onReplace((value) => {
    if (value === wb.editor.getValue()) return
    const cursor = wb.editor.getCursorPosition()
    wb.editor.setValue(value, -1)
    wb.editor.moveCursorToPosition(cursor)
  })

  const { focusedId, matchedId } = await initialWorkspacePromise
  wb.setLastFocusedId(focusedId)
  if (matchedId) {
    wb.setWorkspaceId(matchedId)
    await wb.loadFiles(matchedId)
  } else {
    await wb.loadFiles(null)
    // If Orca lists exactly one local workspace, select it automatically instead of prompting.
    if (wb.client.snapshot.root === null && wb.client.snapshot.choices.length === 1) {
      const only = wb.client.snapshot.choices[0]
      wb.setWorkspaceId(only.id)
      await wb.loadFiles(only.id)
    }
  }

  // `workspace.changed` immediately replays the current context to each new subscriber; ignore that
  // initial replay so it does not clobber a workspace that was just auto-located for this document.
  orca.on('workspace.changed', () => void wb.followWorkspace(true))

  wb.editor.focus()
}

boot().catch((error: unknown) => {
  const box = document.createElement('pre')
  box.style.cssText = 'margin:0;padding:12px;font:12px/1.5 monospace;color:var(--orca-destructive,#b00)'
  const fallbackLocale = resolveLocale('auto', typeof orca !== 'undefined' ? orca.locale : undefined)
  box.textContent = messages(fallbackLocale).bootErrorQuery(error instanceof Error ? error.message : String(error))
  document.body.replaceChildren(box)
})
