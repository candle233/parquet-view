/** One token of a SQL script: `start` and `end` index into the source text. */
export interface Token {
  kind: 'word' | 'quoted' | 'string' | 'dollar' | 'number' | 'param' | 'punct'
  text: string
  /** Upper-cased `text`; only meaningful for `word` tokens. */
  upper: string
  start: number
  end: number
}

const isSpace = (c: string) => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f' || c === '\v'
const isIdentStart = (c: string) => (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c === '_'
const isIdentPart = (c: string) => isIdentStart(c) || (c >= '0' && c <= '9') || c === '$'
const isDigit = (c: string) => c >= '0' && c <= '9'
/** Characters a numeric literal may contain once it starts with a digit (`1.5e10`, `0x1F`, `1_000`). */
const isNumberPart = (c: string) => isIdentPart(c) || c === '.'
const DOLLAR_TAG = /\$([A-Za-z_][A-Za-z0-9_]*)?\$/

/** From the opening quote to just past the closing one; the end of input when it is never closed. */
function scanQuoted(sql: string, start: number, quote: string, backslashEscapes: boolean): number {
  let at = start + 1
  while (at < sql.length) {
    const c = sql[at]
    if (backslashEscapes && c === '\\') {
      at += 2
      continue
    }
    if (c === quote) {
      if (sql[at + 1] === quote) {
        at += 2
        continue
      }
      return at + 1
    }
    at++
  }
  return sql.length
}

/** Tokenizes SQL the way DuckDB reads it: comments, quoted names, plain, escape and dollar-quoted strings. */
export function lex(sql: string): Token[] {
  const tokens: Token[] = []
  const n = sql.length
  let at = 0
  const push = (kind: Token['kind'], start: number): void => {
    const text = sql.slice(start, at)
    tokens.push({ kind, text, upper: kind === 'word' ? text.toUpperCase() : text, start, end: at })
  }

  while (at < n) {
    const c = sql[at]
    const start = at
    if (isSpace(c)) {
      at++
      continue
    }
    if (c === '-' && sql[at + 1] === '-') {
      at += 2
      while (at < n && sql[at] !== '\n') at++
      continue
    }
    if (c === '/' && sql[at + 1] === '*') {
      let depth = 0
      do {
        if (sql[at] === '/' && sql[at + 1] === '*') {
          depth++
          at += 2
        } else if (sql[at] === '*' && sql[at + 1] === '/') {
          depth--
          at += 2
        } else {
          at++
        }
      } while (at < n && depth > 0)
      continue
    }
    if (c === "'") {
      at = scanQuoted(sql, at, "'", false)
      push('string', start)
      continue
    }
    if ((c === 'E' || c === 'e') && sql[at + 1] === "'") {
      at = scanQuoted(sql, at + 1, "'", true)
      push('string', start)
      continue
    }
    if (c === '"') {
      at = scanQuoted(sql, at, '"', false)
      push('quoted', start)
      continue
    }
    if (c === '$') {
      const tag = DOLLAR_TAG.exec(sql.slice(at, at + 257))
      if (tag) {
        const close = sql.indexOf(tag[0], at + tag[0].length)
        at = close < 0 ? n : close + tag[0].length
        push('dollar', start)
        continue
      }
      at++
      while (at < n && isIdentPart(sql[at])) at++
      push('param', start)
      continue
    }
    if (c === ':' && isIdentStart(sql[at + 1])) {
      at++
      while (at < n && isIdentPart(sql[at])) at++
      push('param', start)
      continue
    }
    if (isIdentStart(c)) {
      at++
      while (at < n && isIdentPart(sql[at])) at++
      push('word', start)
      continue
    }
    if (isDigit(c)) {
      at++
      while (at < n && isNumberPart(sql[at])) at++
      push('number', start)
      continue
    }
    at++
    push('punct', start)
  }
  return tokens
}
