import { assert, test } from 'orca/testing'
import type { AceDelta, AceEditor, AcePosition, AceRange } from './ace-global'
import { attachCompletions, shouldAutoTrigger } from './completer'
import type { Locale } from './i18n'

class FakeClassList {
  private readonly set = new Set<string>()
  constructor(initial = '') {
    for (const token of initial.split(/\s+/).filter(Boolean)) this.set.add(token)
  }
  add(...tokens: string[]): void {
    for (const token of tokens) this.set.add(token)
  }
  remove(...tokens: string[]): void {
    for (const token of tokens) this.set.delete(token)
  }
  toggle(token: string, force?: boolean): boolean {
    const next = force ?? !this.set.has(token)
    if (next) this.set.add(token)
    else this.set.delete(token)
    return next
  }
  contains(token: string): boolean {
    return this.set.has(token)
  }
}

class FakeNode {
  readonly children: FakeNode[] = []
  readonly attributes = new Map<string, string>()
  readonly listeners = new Map<string, Array<(event: unknown) => void>>()
  readonly style: Record<string, string> = {}
  classList = new FakeClassList()
  textContent = ''
  offsetHeight = 120
  private _className = ''
  constructor(readonly tagName: string) {}
  get className(): string {
    return this._className
  }
  set className(value: string) {
    this._className = value
    this.classList = new FakeClassList(value)
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value)
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }
  append(...nodes: FakeNode[]): void {
    this.children.push(...nodes)
  }
  replaceChildren(...nodes: FakeNode[]): void {
    this.children.length = 0
    this.children.push(...nodes)
  }
  addEventListener(type: string, handler: (event: unknown) => void): void {
    const list = this.listeners.get(type) ?? []
    list.push(handler)
    this.listeners.set(type, list)
  }
  removeEventListener(type: string, handler: (event: unknown) => void): void {
    const list = this.listeners.get(type)
    if (!list) return
    this.listeners.set(
      type,
      list.filter((fn) => fn !== handler)
    )
  }
  dispatch(type: string, event: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) fn(event)
  }
  getBoundingClientRect(): { left: number; top: number; width: number; height: number } {
    return { left: 0, top: 0, width: 600, height: 300 }
  }
  querySelector(selector: string): FakeNode | null {
    if (selector === '.dw-chosen') return this.children.find((child) => child.classList.contains('dw-chosen')) ?? null
    return null
  }
  scrollIntoView(): void {}
  remove(): void {}
}

function createFakeEditor(initial = '') {
  let text = initial
  let cursor = initial.length
  const changeHandlers = new Set<(delta?: AceDelta) => void>()
  const cursorHandlers = new Set<() => void>()
  const container = new FakeNode('div')

  const indexToPosition = (index: number): AcePosition => ({ row: 0, column: Math.max(0, Math.min(index, text.length)) })
  const positionToIndex = (pos: AcePosition): number => Math.max(0, Math.min(pos.column, text.length))

  const editor = {
    container,
    renderer: { lineHeight: 16 },
    session: {
      doc: { positionToIndex, indexToPosition },
      on: (_event: 'change', handler: (delta?: AceDelta) => void) => {
        changeHandlers.add(handler)
      },
      off: (_event: 'change', handler: (delta?: AceDelta) => void) => {
        changeHandlers.delete(handler)
      },
      replace: (range: AceRange, inserted: string) => {
        const start = positionToIndex(range.start)
        const end = positionToIndex(range.end)
        text = `${text.slice(0, start)}${inserted}${text.slice(end)}`
        cursor = start + inserted.length
        const delta: AceDelta = { action: 'insert', start: range.start, end: indexToPosition(cursor), lines: inserted.split('\n') }
        for (const fn of changeHandlers) fn(delta)
      }
    },
    selection: {
      on: (_event: 'changeCursor', handler: () => void) => {
        cursorHandlers.add(handler)
      },
      off: (_event: 'changeCursor', handler: () => void) => {
        cursorHandlers.delete(handler)
      }
    },
    getValue: () => text,
    getCursorPosition: () => indexToPosition(cursor),
    moveCursorToPosition: (pos: AcePosition) => {
      cursor = positionToIndex(pos)
      for (const fn of cursorHandlers) fn()
    },
    focus: () => undefined
  }

  const type = (chars: string): void => {
    const startPos = indexToPosition(cursor)
    text = `${text.slice(0, cursor)}${chars}${text.slice(cursor)}`
    cursor += chars.length
    const endPos = indexToPosition(cursor)
    const delta: AceDelta = { action: 'insert', start: startPos, end: endPos, lines: chars.split('\n') }
    for (const fn of changeHandlers) fn(delta)
    for (const fn of cursorHandlers) fn()
  }

  const backspace = (): void => {
    if (cursor === 0) return
    const removed = text[cursor - 1]
    const endPos = indexToPosition(cursor)
    text = `${text.slice(0, cursor - 1)}${text.slice(cursor)}`
    cursor -= 1
    const startPos = indexToPosition(cursor)
    const delta: AceDelta = { action: 'remove', start: startPos, end: endPos, lines: [removed] }
    for (const fn of changeHandlers) fn(delta)
    for (const fn of cursorHandlers) fn()
  }

  const moveCursor = (index: number): void => {
    cursor = index
    for (const fn of cursorHandlers) fn()
  }

  return { editor: editor as unknown as AceEditor, container, type, backspace, moveCursor, value: () => text }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

test('shouldAutoTrigger opens only on single-line letter input when closed', () => {
  const pos = { row: 0, column: 0 }
  assert.equal(shouldAutoTrigger({ action: 'insert', start: pos, end: pos, lines: ['a'] }, false), true)
  assert.equal(shouldAutoTrigger({ action: 'insert', start: pos, end: pos, lines: ['地'] }, false), true)
  assert.equal(shouldAutoTrigger({ action: 'insert', start: pos, end: pos, lines: [' '] }, false), false)
  assert.equal(shouldAutoTrigger({ action: 'insert', start: pos, end: pos, lines: ['1'] }, false), false)
  assert.equal(shouldAutoTrigger({ action: 'insert', start: pos, end: pos, lines: ['.'] }, false), false)
  assert.equal(shouldAutoTrigger({ action: 'insert', start: pos, end: pos, lines: ['', ''] }, false), false)
  assert.equal(shouldAutoTrigger({ action: 'insert', start: pos, end: pos, lines: ["read_parquet('a.parquet')"] }, false), false)
  assert.equal(shouldAutoTrigger({ action: 'remove', start: pos, end: pos, lines: ['a'] }, false), false)
  assert.equal(shouldAutoTrigger({ action: 'remove', start: pos, end: pos, lines: ['a'] }, true), true)
  assert.equal(shouldAutoTrigger({ action: 'insert', start: pos, end: pos, lines: ['_'] }, true), true)
  assert.equal(shouldAutoTrigger({ action: 'insert', start: pos, end: pos, lines: [' '] }, true), false)
})

test('completer popup stays closed on spaces, digits, and cursor moves, and opens only when typing letters or pressing Ctrl+Space', async () => {
  ;(globalThis as unknown as { document: unknown }).document = { createElement: (tag: string) => new FakeNode(tag) }
  const host = new FakeNode('div')
  const fake = createFakeEditor('SELECT * FROM t WHERE')
  let locale: Locale = 'zh'
  const dispose = attachCompletions(fake.editor, host as unknown as HTMLElement, {
    context: () => ({ files: ['data/sales.parquet'], columns: ['amount', 'name', '地区'], locale })
  })
  const box = host.children[0]
  assert.equal(box.classList.contains('dw-hidden'), true)

  // Space does NOT open completions.
  fake.type(' ')
  await flush()
  assert.equal(box.classList.contains('dw-hidden'), true)

  // Moving the cursor around NEVER opens completions.
  fake.moveCursor(6)
  await flush()
  assert.equal(box.classList.contains('dw-hidden'), true)

  // Typing a digit does NOT open completions.
  fake.moveCursor(fake.value().length)
  fake.type('1')
  await flush()
  assert.equal(box.classList.contains('dw-hidden'), true)
  fake.backspace()
  await flush()
  assert.equal(box.classList.contains('dw-hidden'), true)

  // Typing a letter opens completions matching columns & SQL commands.
  fake.type('a')
  await flush()
  assert.equal(box.classList.contains('dw-hidden'), false)
  assert.equal(box.children[0].children[0].textContent, 'amount')
  assert.equal(box.children[0].children[1].textContent, '列')

  // Moving the cursor away closes the open popup.
  fake.moveCursor(0)
  assert.equal(box.classList.contains('dw-hidden'), true)

  // Switch locale to English, type `n` -> localized detail badge `Column` and Enter applies it cleanly.
  locale = 'en'
  fake.moveCursor(fake.value().length)
  fake.backspace()
  fake.type('n')
  await flush()
  assert.equal(box.classList.contains('dw-hidden'), false)
  assert.equal(box.getAttribute('aria-label'), 'Completions')
  assert.equal(box.children[0].children[0].textContent, 'name')
  assert.equal(box.children[0].children[1].textContent, 'Column')

  let prevented = false
  fake.container.dispatch('keydown', {
    key: 'Enter',
    preventDefault: () => {
      prevented = true
    },
    stopPropagation: () => undefined
  })
  assert.equal(prevented, true)
  assert.equal(fake.value(), 'SELECT * FROM t WHERE name')
  assert.equal(box.classList.contains('dw-hidden'), true)

  // Ctrl+Space explicitly invokes completions even after a space.
  fake.type(' ')
  await flush()
  assert.equal(box.classList.contains('dw-hidden'), true)
  fake.container.dispatch('keydown', {
    ctrlKey: true,
    code: 'Space',
    key: ' ',
    preventDefault: () => undefined,
    stopPropagation: () => undefined
  })
  assert.equal(box.classList.contains('dw-hidden'), false)
  dispose()
})
