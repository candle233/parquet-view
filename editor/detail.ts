// What the popup shows for one cell of the result.

import { messages, type Locale } from './i18n'

/** A column whose values are compound: structs, maps, lists, and anything typed JSON. */
const NESTED = /STRUCT|MAP|UNION|LIST|ARRAY|JSON|\[\]/

export interface CellDetail {
  title: string
  body: string
  /** True when the body was re-laid-out for reading; false when it is the text as it came. */
  formatted: boolean
}

/** A nested value that arrived as JSON text is pretty-printed; anything else is shown in full. */
export function cellDetail(column: { name: string; type: string }, text: string, locale: Locale = 'en'): CellDetail {
  const title = messages(locale).detailTitle(column.name, column.type, text.length)
  const plain = { title, body: text, formatted: false }
  // Only an object or a list reads better re-laid-out; a bare number or string does not.
  if (!NESTED.test(column.type) || !/^[[{]/.test(text)) return plain
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object') return plain
    return { title, body: JSON.stringify(parsed, null, 2), formatted: true }
  } catch {
    return plain
  }
}
