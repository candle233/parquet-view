// The parts of Ace (vendor/web/ace, ace-builds 1.45) the query editor uses. The scripts in that
// folder load themselves as `window.ace`; this file says what they leave behind.
export interface AcePosition {
  row: number
  column: number
}

export interface AceRange {
  start: AcePosition
  end: AcePosition
}

export interface AceDelta {
  action: 'insert' | 'remove'
  start: AcePosition
  end: AcePosition
  lines: string[]
}

export interface AceCommand {
  name: string
  bindKey: { win?: string; mac?: string }
  exec: (editor: AceEditor) => void
}

export interface AceSession {
  setMode(mode: string | object): void
  /** False keeps the mode from starting a syntax-checking worker. */
  setUseWorker(use: boolean): void
  on(event: 'change', handler: (delta?: AceDelta) => void): void
  off?(event: 'change', handler: (delta?: AceDelta) => void): void
  /** Turns a position into a character offset and back, for work around the cursor. */
  readonly doc: {
    positionToIndex(position: AcePosition): number
    indexToPosition(index: number, start?: number): AcePosition
  }
}

export interface AceSelection {
  getRange(): AceRange
  setRange(range: AceRange, reverse?: boolean): void
  clearSelection(): void
  /** The cursor moved, by a key, a click or `moveCursorToPosition`. */
  on(event: 'changeCursor', handler: () => void): void
  off?(event: 'changeCursor', handler: () => void): void
}

export interface AceEditor {
  readonly session: AceSession & {
    /** Replaces a character range, as one undoable edit. */
    replace(range: AceRange, text: string): void
  }
  readonly container: HTMLElement
  readonly selection: AceSelection
  readonly commands: {
    addCommand(command: AceCommand): void
    removeCommand(name: string, commands?: boolean): void
  }
  getSession(): AceSession
  setTheme(theme: string | object): void
  setOptions(options: Record<string, unknown>): void
  getValue(): string
  /** `cursor` is where the cursor lands: -1 for the start, 1 for the end. */
  setValue(text: string, cursor: number): void
  setReadOnly(readOnly: boolean): void
  getSelectedText(): string
  getCursorPosition(): AcePosition
  moveCursorToPosition(position: AcePosition): void
  focus(): void
  resize(force?: boolean): void
  /** Puts text where the cursor is, replacing what is selected. */
  insert(text: string): void
  /** The line height Ace draws with, for placing a popup under the cursor. */
  readonly renderer?: {
    lineHeight: number
    textToScreenCoordinates?(row: number, column: number): { pageX: number; pageY: number }
  }
}

export interface AceApi {
  edit(element: string | HTMLElement): AceEditor
  config: { set(key: string, value: unknown): void }
}

declare global {
  interface Window {
    ace?: AceApi
  }
}

export {}
