// The Ace editor. Its files are imported here, in the order they need each other, so at run time
// Ace never fetches a mode or a theme: the frame allows no network, and no eval either.
import type { AceEditor } from './ace-global'
import '../vendor/web/ace/ace.js'
import '../vendor/web/ace/mode-sql.js'
import '../vendor/web/ace/theme-tomorrow.js'
import '../vendor/web/ace/theme-tomorrow_night.js'

export type { AceEditor, AcePosition } from './ace-global'

/** What Orca's own file editor uses, as `editor.readTypography` reports it. */
export interface SqlTypography {
  cssFontFamily: string
  fontSize: number
  lineHeight: number
}

/** Ace's palettes, one per appearance; their syntax colours are their own. */
export const THEME = { light: 'ace/theme/tomorrow', dark: 'ace/theme/tomorrow_night' } as const

export function createSqlEditor(host: HTMLElement, options: { dark: boolean; run: () => void }): AceEditor {
  if (!window.ace) throw new Error('The Ace editor did not load from vendor/web/ace.')
  // Never a worker, and never a script built at run time: neither passes the frame's CSP.
  window.ace.config.set('loadWorkerFromBlob', false)
  const editor = window.ace.edit(host)
  const session = editor.getSession()
  session.setMode('ace/mode/sql')
  session.setUseWorker(false)
  editor.setTheme(options.dark ? THEME.dark : THEME.light)
  editor.setOptions({
    showPrintMargin: false,
    tabSize: 2,
    useSoftTabs: true,
    wrap: true,
    indentedSoftWrap: true,
    scrollPastEnd: false,
    highlightSelectedWord: true,
    behavioursEnabled: true
  })
  // Ace types a new line on these keys; here they run the query instead.
  editor.commands.removeCommand('addLineAfter')
  editor.commands.removeCommand('addLineBefore')
  editor.commands.addCommand({ name: 'dwRunQuery', bindKey: { win: 'Ctrl-Enter', mac: 'Cmd-Enter' }, exec: () => options.run() })
  return editor
}

export function applyTheme(editor: AceEditor, dark: boolean): void {
  editor.setTheme(dark ? THEME.dark : THEME.light)
}

/** Follows the editor font Orca's own file editor uses. */
export function applyTypography(editor: AceEditor, typography: SqlTypography): void {
  editor.setOptions({ fontFamily: typography.cssFontFamily, fontSize: `${typography.fontSize}px` })
  editor.resize(true)
}
