// What to offer under the cursor in the SQL editor: the workspace's data files where a path goes,
// and the columns of the result plus SQL commands everywhere else. Matching starts only after the
// user types a letter (unless explicitly invoked with Ctrl+Space), so spaces, newlines, numbers
// and punctuation never trigger an unwanted popup.

import { messages, type Locale } from './i18n'

export interface CompletionItem {
  /** What the popup shows. */
  label: string
  /** What replaces the word at the cursor. */
  insert: string
  /** What the item is, shown beside it. */
  detail: string
}

export interface Completions {
  items: CompletionItem[]
  /** The text the items replace: from `start` up to `end` in the document. */
  start: number
  end: number
}

export interface CompletionContext {
  /** Forward-slash paths relative to the workspace root. */
  files: string[]
  /** Columns of the result on show, when there is one. */
  columns: string[]
  /** Active UI locale for item detail badges; defaults to `'zh'`. */
  locale?: Locale
}

export interface CompletionOptions {
  /** True when explicitly invoked (e.g. Ctrl+Space): allows completing with an empty prefix. */
  explicit?: boolean
}

const SQL_WORDS = [
  'SELECT', 'FROM', 'WHERE', 'GROUP BY', 'ORDER BY', 'LIMIT', 'OFFSET', 'HAVING', 'JOIN',
  'LEFT JOIN', 'INNER JOIN', 'RIGHT JOIN', 'FULL JOIN', 'CROSS JOIN', 'ON', 'AS', 'ASC', 'DESC',
  'DISTINCT', 'UNION', 'UNION ALL', 'WITH', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'AND', 'OR',
  'NOT', 'NULL', 'IS NULL', 'IS NOT NULL', 'IN', 'BETWEEN', 'LIKE', 'ILIKE', 'DESCRIBE',
  'SUMMARIZE', 'SHOW TABLES', 'ATTACH', 'CREATE TABLE', 'CREATE VIEW', 'INSERT INTO', 'COPY',
  'read_parquet', 'read_csv', 'read_csv_auto', 'read_json', 'read_json_auto', 'read_ndjson',
  'read_ndjson_auto', 'read_avro', 'sqlite_scan', 'parquet_schema', 'parquet_metadata',
  'parquet_file_metadata', 'count', 'sum', 'avg', 'min', 'max', 'coalesce', 'strftime', 'cast'
]

/** The readers whose first argument is a file: a path belongs right after their parenthesis. */
const READERS = /(read_parquet|read_csv|read_csv_auto|read_json|read_json_auto|read_avro|read_ndjson|read_ndjson_auto|sqlite_scan)\s*\(\s*$/i
/** Where a bare or quoted file name may stand: `FROM 'x.parquet'`, `FROM x.parquet`, `ATTACH 'a.duckdb'`. */
const FROM = /\b(from|join|attach)\s*$/i

const isPathCharacter = (character: string): boolean => /[\p{L}\p{N}_.\-/\\]/u.test(character)
const isIdentCharacter = (character: string): boolean => /[\p{L}\p{N}_]/u.test(character)
const hasLetter = (text: string): boolean => /\p{L}/u.test(text)
const isIdentStart = (text: string): boolean => /^[\p{L}_]/u.test(text)

/** Scans backwards across path characters before `cursor`. */
function pathWordBefore(text: string, cursor: number): { word: string; start: number } {
  let start = cursor
  while (start > 0 && isPathCharacter(text[start - 1])) start--
  return { word: text.slice(start, cursor), start }
}

/** Scans backwards across SQL identifier characters (stops at `.`, `/`, spaces, etc.). */
function identWordBefore(text: string, cursor: number): { word: string; start: number } {
  let start = cursor
  while (start > 0 && isIdentCharacter(text[start - 1])) start--
  return { word: text.slice(start, cursor), start }
}

/** A file matches when the typed text starts its path, its filename, or a path segment after `/`. */
function matchesPath(file: string, needle: string): boolean {
  if (needle === '') return true
  const clean = needle.replace(/^\.\//, '')
  if (clean === '') return true
  const lower = file.toLowerCase()
  const name = lower.split('/').at(-1) ?? lower
  return lower.startsWith(clean) || name.startsWith(clean) || lower.includes(`/${clean}`)
}

/**
 * If `cursor` sits inside an unclosed single-quoted SQL string literal, returns the index of its
 * opening `'`; otherwise returns `-1`. Respects SQL escaped quotes `''` and comments.
 */
function openQuoteIndex(text: string, cursor: number): number {
  let quoteStart = -1
  let block = false
  for (let at = 0; at < cursor; at++) {
    if (quoteStart >= 0) {
      if (text[at] === "'") {
        if (at + 1 < cursor && text[at + 1] === "'") {
          at++
        } else {
          quoteStart = -1
        }
      }
      continue
    }
    const pair = text.slice(at, at + 2)
    if (block) {
      if (pair === '*/') {
        block = false
        at++
      }
      continue
    }
    if (pair === '--') {
      const end = text.indexOf('\n', at)
      if (end < 0 || end >= cursor) return -1
      at = end
      continue
    }
    if (pair === '/*') {
      block = true
      at++
      continue
    }
    if (text[at] === "'") quoteStart = at
  }
  return quoteStart
}

/** True when the cursor sits in a line comment or a block comment (ignoring comment tokens inside strings). */
function inComment(text: string, cursor: number): boolean {
  let block = false
  let inString = false
  for (let at = 0; at < cursor; at++) {
    if (inString) {
      if (text[at] === "'") {
        if (at + 1 < cursor && text[at + 1] === "'") at++
        else inString = false
      }
      continue
    }
    const pair = text.slice(at, at + 2)
    if (block) {
      if (pair === '*/') {
        block = false
        at++
      }
      continue
    }
    if (pair === '--') {
      const end = text.indexOf('\n', at)
      if (end < 0 || end >= cursor) return true
      at = end
      continue
    }
    if (pair === '/*') {
      block = true
      at++
      continue
    }
    if (text[at] === "'") inString = true
  }
  return block
}

/** What to offer at `cursor`; null when the popup should stay shut. */
export function completionsAt(
  text: string,
  cursor: number,
  context: CompletionContext,
  options: CompletionOptions = {}
): Completions | null {
  if (cursor < 0 || cursor > text.length) return null
  if (inComment(text, cursor)) return null

  const explicit = options.explicit === true
  const m = messages(context.locale ?? 'zh')

  // Avoid auto-popping in the middle of an existing identifier word while editing.
  if (!explicit && cursor < text.length && isIdentCharacter(text[cursor])) return null

  // 1. Inside a single-quoted SQL string literal: complete data files only when after a reader/FROM/ATTACH
  //    or when the string already looks like a path, and only after a letter is typed (unless explicit).
  const quoteAt = openQuoteIndex(text, cursor)
  if (quoteAt >= 0) {
    const start = quoteAt + 1
    const word = text.slice(start, cursor)
    const beforeQuote = text.slice(0, quoteAt)
    const looksLikePath = /[\\/]/.test(word) || /\.(parquet|parq|pq|csv|tsv|json|ndjson|jsonl|avro|sqlite|sqlite3|db|duckdb|ddb)$/i.test(word)
    if (!READERS.test(beforeQuote) && !FROM.test(beforeQuote) && !looksLikePath) return null
    if (!explicit && !hasLetter(word)) return null
    const needle = word.toLowerCase()
    const items = context.files
      .filter((file) => matchesPath(file, needle))
      .slice(0, 50)
      .map((file) => ({ label: file, insert: file, detail: m.completionDataFile }))
    if (items.length === 0) return null
    if (!explicit && items.length === 1 && items[0].insert.toLowerCase() === needle) return null
    return { items, start, end: cursor }
  }

  // 2. Unquoted path contexts: inside a reader call, a path containing slashes/suffixes, or after FROM/JOIN/ATTACH.
  const { word: pathWord, start: pathStart } = pathWordBefore(text, cursor)
  const beforePath = text.slice(0, pathStart)
  const afterReader = READERS.test(beforePath)
  const afterFrom = FROM.test(beforePath)
  const looksLikePath =
    /[\\/]/.test(pathWord) || /\.(parquet|parq|pq|csv|tsv|json|ndjson|jsonl|avro|sqlite|sqlite3|db|duckdb|ddb)$/i.test(pathWord)

  if (afterReader || looksLikePath) {
    if (!explicit && !hasLetter(pathWord)) return null
    const needle = pathWord.toLowerCase()
    const items = context.files
      .filter((file) => matchesPath(file, needle))
      .slice(0, 50)
      .map((file) => ({ label: file, insert: file, detail: m.completionDataFile }))
    if (items.length === 0) return null
    if (!explicit && items.length === 1 && items[0].insert.toLowerCase() === needle) return null
    return { items, start: pathStart, end: cursor }
  }

  if (afterFrom) {
    if (!explicit && !hasLetter(pathWord)) return null
    const needle = pathWord.toLowerCase()
    const files = context.files
      .filter((file) => matchesPath(file, needle))
      .slice(0, 40)
      .map((file) => ({ label: file, insert: file, detail: m.completionDataFile }))
    const words = SQL_WORDS.filter((word_) => word_.toLowerCase().startsWith(needle) && (explicit || word_.toLowerCase() !== needle)).map((word_) => ({
      label: word_,
      insert: word_,
      detail: m.completionSql
    }))
    const items = [...files, ...words].slice(0, 50)
    if (items.length === 0) return null
    if (!explicit && items.length === 1 && items[0].insert.toLowerCase() === needle) return null
    return { items, start: pathStart, end: cursor }
  }

  // 3. General SQL / data field completion: only match after the user has typed a letter (unless explicit).
  const { word, start } = identWordBefore(text, cursor)
  const afterDot = start > 0 && text[start - 1] === '.'
  if (!explicit) {
    if (word === '' || !isIdentStart(word) || !hasLetter(word)) return null
  }

  const needle = word.toLowerCase()
  const columns = context.columns
    .filter((column) => column.toLowerCase().startsWith(needle) && (explicit || column.toLowerCase() !== needle))
    .map((column) => ({ label: column, insert: column, detail: m.completionColumn }))

  // After a qualifier dot (e.g. `t.am`), only offer data fields/columns, never SQL commands or files.
  if (afterDot) {
    const items = columns.slice(0, 50)
    return items.length > 0 ? { items, start, end: cursor } : null
  }

  const words = SQL_WORDS.filter((word_) => word_.toLowerCase().startsWith(needle) && (explicit || word_.toLowerCase() !== needle)).map((word_) => ({
    label: word_,
    insert: word_,
    detail: m.completionSql
  }))
  const files =
    needle === ''
      ? []
      : context.files
          .filter((file) => matchesPath(file, needle) && (explicit || file.toLowerCase() !== needle))
          .slice(0, 10)
          .map((file) => ({ label: file, insert: file, detail: m.completionDataFile }))
  const items = [...columns, ...words, ...files].slice(0, 50)
  return items.length > 0 ? { items, start, end: cursor } : null
}

/** The document with the picked item put in place of the word the cursor was in. */
export function applyCompletion(text: string, completions: Completions, item: CompletionItem): string {
  return `${text.slice(0, completions.start)}${item.insert}${text.slice(completions.end)}`
}
