// The completion popup: what to offer, where it stands, and which key does what.
// It is drawn from the document's text and cursor alone, so it needs no Ace extension.
// Auto-completion opens only after the user types a letter (not on spaces, cursor moves, or pastes);
// Ctrl+Space explicitly invokes completions on demand.
import type { AceDelta, AceEditor } from './ace-global'
import { completionsAt, type CompletionItem, type Completions, type CompletionContext } from './complete'
import { messages } from './i18n'

export interface CompleterOptions {
  /** What can be completed at any moment: the files, the columns of the last result, and the UI locale. */
  context: () => CompletionContext
  /** How many items to show at once in the popup. */
  maxItems?: number
}

/** True when a document edit represents typing a letter (or continuing an open completion word). */
export function shouldAutoTrigger(delta: AceDelta | undefined, isOpen: boolean): boolean {
  if (!delta) return true
  if (delta.action === 'remove') return isOpen
  if (delta.action !== 'insert') return false
  if (delta.lines.length !== 1) return false
  const inserted = delta.lines[0] ?? ''
  if (inserted.length === 0 || inserted.length > 16) return false
  // When closed, open only when the user actually types a letter (or commits an IME word).
  if (!isOpen) return /^[\p{L}]+$/u.test(inserted)
  // While already open, keep refining as identifier/path characters are typed; close on space/symbols.
  return /^[\p{L}\p{N}_.\-/\\]+$/u.test(inserted)
}

/** The popup and the keys around it. `dispose` removes both. */
export function attachCompletions(editor: AceEditor, host: HTMLElement, options: CompleterOptions): () => void {
  const box = document.createElement('div')
  box.className = 'dw-complete dw-hidden'
  box.setAttribute('role', 'listbox')
  box.setAttribute('aria-label', messages(options.context().locale ?? 'zh').completionsAria)
  host.append(box)

  let open: Completions | null = null
  let chosen = 0
  /** Suppresses change/cursor events emitted while applying a picked completion. */
  let applyingPick = false
  /** Distinguishes cursor moves caused by typing from manual navigation (arrows / mouse click). */
  let pendingEditRefresh = false
  let disposed = false

  const close = (): void => {
    open = null
    box.classList.add('dw-hidden')
    box.replaceChildren()
  }

  const pick = (item: CompletionItem): void => {
    const current = open
    close()
    if (!current) return
    const doc = editor.session.doc
    // One edit for the word the cursor is in, so a single undo puts it back as it was.
    const start = doc.indexToPosition(current.start)
    const end = doc.indexToPosition(current.end)
    applyingPick = true
    try {
      editor.session.replace({ start, end }, item.insert)
      editor.moveCursorToPosition(doc.indexToPosition(current.start + item.insert.length))
    } finally {
      applyingPick = false
    }
    editor.focus()
  }

  const show = (completions: Completions, ariaLabel: string): void => {
    open = completions
    chosen = 0
    box.setAttribute('aria-label', ariaLabel)
    const items = completions.items.slice(0, options.maxItems ?? 12)
    box.replaceChildren(
      ...items.map((item, at) => {
        const row = document.createElement('div')
        row.className = at === chosen ? 'dw-complete-item dw-chosen' : 'dw-complete-item'
        row.setAttribute('role', 'option')
        row.setAttribute('aria-selected', String(at === chosen))
        row.append(
          Object.assign(document.createElement('span'), { textContent: item.label }),
          Object.assign(document.createElement('span'), { className: 'dw-complete-detail', textContent: item.detail })
        )
        row.addEventListener('mousedown', (event) => {
          event.preventDefault()
          pick(item)
        })
        return row
      })
    )
    box.classList.remove('dw-hidden')
    const cursor = editor.getCursorPosition()
    const where = editor.container.getBoundingClientRect()
    const hostBox = host.getBoundingClientRect()
    const lineHeight = editor.renderer?.lineHeight ?? 16
    let left: number
    let cursorTop: number
    if (editor.renderer?.textToScreenCoordinates) {
      const coords = editor.renderer.textToScreenCoordinates(cursor.row, cursor.column)
      left = coords.pageX - hostBox.left
      cursorTop = coords.pageY - hostBox.top
    } else {
      left = cursor.column * 7
      cursorTop = cursor.row * lineHeight + 6
    }
    const maxWidth = Math.max(hostBox.width, where.width)
    const popupHeight = box.offsetHeight || Math.min(items.length * 22 + 8, 260)
    const belowTop = cursorTop + lineHeight + 2
    const top =
      hostBox.height > 0 && belowTop + popupHeight > hostBox.height - 4 && cursorTop - popupHeight - 2 >= 4
        ? cursorTop - popupHeight - 2
        : Math.max(4, Math.min(belowTop, Math.max(4, hostBox.height - 40)))
    box.style.left = `${Math.max(4, Math.min(left, Math.max(4, maxWidth - 240)))}px`
    box.style.top = `${top}px`
  }

  const refresh = (explicit = false): void => {
    if (disposed || applyingPick) return
    const text = editor.getValue()
    const position = editor.getCursorPosition()
    const cursor = editor.session.doc.positionToIndex(position)
    const ctx = options.context()
    const found = completionsAt(text, cursor, ctx, { explicit })
    if (found === null) {
      close()
      return
    }
    show(found, messages(ctx.locale ?? 'zh').completionsAria)
  }

  const move = (step: number): void => {
    const count = Math.min(open?.items.length ?? 0, options.maxItems ?? 12)
    if (count === 0) return
    chosen = (chosen + step + count) % count
    const rows = Array.from(box.children) as HTMLElement[]
    rows.forEach((row, at) => {
      row.classList.toggle('dw-chosen', at === chosen)
      row.setAttribute('aria-selected', String(at === chosen))
    })
    box.querySelector('.dw-chosen')?.scrollIntoView({ block: 'nearest' })
  }

  const onKey = (event: KeyboardEvent): boolean => {
    // Ctrl+Space explicitly invokes completions even on an empty prefix.
    if (event.ctrlKey && !event.altKey && !event.metaKey && (event.code === 'Space' || event.key === ' ')) {
      event.preventDefault()
      event.stopPropagation()
      refresh(true)
      return true
    }
    if (open === null) return false
    if (event.key === 'ArrowDown') {
      move(1)
      event.preventDefault()
      event.stopPropagation()
      return true
    }
    if (event.key === 'ArrowUp') {
      move(-1)
      event.preventDefault()
      event.stopPropagation()
      return true
    }
    if (event.key === 'Enter' || event.key === 'Tab') {
      const item = open.items[chosen]
      if (!item) return false
      event.preventDefault()
      event.stopPropagation()
      pick(item)
      return true
    }
    if (event.key === 'Escape') {
      close()
      event.preventDefault()
      event.stopPropagation()
      return true
    }
    return false
  }

  // Only typing letters opens/updates the popup; moving the cursor or clicking elsewhere closes it.
  const onDocumentChange = (delta?: AceDelta): void => {
    if (applyingPick) return
    if (!shouldAutoTrigger(delta, open !== null)) {
      close()
      return
    }
    pendingEditRefresh = true
    queueMicrotask(() => {
      pendingEditRefresh = false
      refresh(false)
    })
  }
  const onCursorChange = (): void => {
    if (applyingPick || pendingEditRefresh) return
    if (open !== null) close()
  }
  const onBlur = (): void => close()

  editor.session.on('change', onDocumentChange)
  editor.selection.on('changeCursor', onCursorChange)
  editor.container.addEventListener('keydown', onKey, true)
  editor.container.addEventListener('blur', onBlur, true)

  return () => {
    disposed = true
    editor.session.off?.('change', onDocumentChange)
    editor.selection.off?.('changeCursor', onCursorChange)
    editor.container.removeEventListener('keydown', onKey, true)
    editor.container.removeEventListener('blur', onBlur, true)
    box.remove()
  }
}
