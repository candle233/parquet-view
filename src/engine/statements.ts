import { lex, type Token } from './lexer'

export interface PlanOptions {
  /** Appended to a final query without its own LIMIT; `null` leaves autoLimit off. */
  autoLimit: number | null
  /** Optional hard safety row cap when autoLimit is null, preventing OOM on unbounded SELECTs. */
  safetyLimit?: number | null
  /** Optional row offset when paging past an applied limit batch. */
  offset?: number
}

export type StatementPlan =
  | { empty: true }
  | {
      empty: false
      /** Statements to run plainly, in order, before the final one. */
      pre: string[]
      /** The last statement, without its trailing semicolon. */
      final: string
      /** `query`: captured into a result table. `exec`: run for its effect only. */
      finalKind: 'query' | 'exec'
      /** True when an auto or safety limit was added. */
      limited: boolean
      /** How the row limit was applied. */
      limitKind: 'auto' | 'safety' | 'none'
      /** Effective row cap when `limited` is true. */
      appliedLimit?: number
      /** Effective row offset when `limited` is true and an offset was requested. */
      appliedOffset?: number
      /** The text to capture or run: `final`, with limit/offset when `limited`. */
      sql: string
      /** Query that fetches one extra row (`appliedLimit + 1`) to detect truncation accurately. */
      probeSql: string
    }

/** First keywords of statements that answer rows. Anything else runs for its effect only. */
const ROW_FIRST = new Set([
  'SELECT',
  'WITH',
  'FROM',
  'VALUES',
  'TABLE',
  'PIVOT',
  'UNPIVOT',
  'SHOW',
  'DESCRIBE',
  'DESC',
  'SUMMARIZE',
  'SUMMARISE',
  'PRAGMA',
  'EXPLAIN',
  'CALL'
])

/** Of those, the ones DuckDB / SQLite let a LIMIT follow directly (or via subquery wrapper). */
const LIMITABLE = new Set(['SELECT', 'WITH', 'FROM', 'VALUES', 'TABLE', 'PIVOT', 'UNPIVOT'])

/** Set operators at top level where wrapping as a subquery avoids precedence surprises. */
const SET_OPS = new Set(['UNION', 'INTERSECT', 'EXCEPT'])

function hasTopLevelLimit(tokens: Token[]): boolean {
  let depth = 0
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (token.kind === 'punct' && token.text === '(') depth++
    else if (token.kind === 'punct' && token.text === ')') depth = Math.max(0, depth - 1)
    else if (depth === 0 && token.kind === 'word') {
      if (token.upper === 'LIMIT') return true
      if (token.upper === 'FETCH' && tokens[i + 1]?.kind === 'word' && (tokens[i + 1].upper === 'FIRST' || tokens[i + 1].upper === 'NEXT')) {
        return true
      }
    }
  }
  return false
}

function hasTopLevelSetOp(tokens: Token[]): boolean {
  let depth = 0
  for (const token of tokens) {
    if (token.kind === 'punct' && token.text === '(') depth++
    else if (token.kind === 'punct' && token.text === ')') depth = Math.max(0, depth - 1)
    else if (depth === 0 && token.kind === 'word' && SET_OPS.has(token.upper)) return true
  }
  return false
}

/** Wraps or appends LIMIT/OFFSET cleanly while keeping top-level ORDER BY intact when possible. */
export function applyLimitSql(final: string, limit: number, options: { offset?: number; wrapSubquery?: boolean } = {}): string {
  const offset = options.offset && options.offset > 0 ? Math.floor(options.offset) : 0
  const suffix = offset > 0 ? `LIMIT ${limit} OFFSET ${offset}` : `LIMIT ${limit}`
  if (options.wrapSubquery) {
    return `SELECT * FROM (${final}) AS "__dw_lim" ${suffix}`
  }
  return `${final} ${suffix}`
}

/** Detects a leading `-- @sqlite 'path/to/file.db'` directive so SQLite queries route cleanly. */
export function parseSqliteDirective(sql: string): { file: string; sql: string } | null {
  const lines = sql.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    if (trimmed === '') continue
    const match = /^--\s*@sqlite\s+(?:'((?:''|[^'])+)'|"((?:""|[^"])+)"|(\S+))\s*$/i.exec(trimmed)
    if (match) {
      const file = (match[1]?.replace(/''/g, "'") ?? match[2]?.replace(/""/g, '"') ?? match[3] ?? '').trim()
      if (file === '') return null
      const rest = [...lines.slice(0, i), ...lines.slice(i + 1)].join('\n')
      return { file, sql: rest }
    }
    if (!trimmed.startsWith('--')) break
  }
  return null
}

/** Splits a script on top-level semicolons and decides how its last statement runs. */
export function planStatements(sql: string, options: PlanOptions): StatementPlan {
  const tokens = lex(sql)
  const statements: Token[][] = []
  let current: Token[] = []
  let depth = 0
  for (const token of tokens) {
    if (token.kind === 'punct' && token.text === '(') depth++
    else if (token.kind === 'punct' && token.text === ')') depth = Math.max(0, depth - 1)
    else if (token.kind === 'punct' && token.text === ';' && depth === 0) {
      if (current.length > 0) statements.push(current)
      current = []
      continue
    }
    current.push(token)
  }
  if (current.length > 0) statements.push(current)
  if (statements.length === 0) return { empty: true }

  const text = (parts: Token[]): string => sql.slice(parts[0].start, parts[parts.length - 1].end).trim()
  const last = statements[statements.length - 1]
  const first = last[0]
  const isQuery =
    (first.kind === 'punct' && first.text === '(') || (first.kind === 'word' && ROW_FIRST.has(first.upper))
  const final = text(last)
  const limitable = first.kind === 'punct' || (first.kind === 'word' && LIMITABLE.has(first.upper))

  let effectiveLimit: number | null = null
  let limitKind: 'auto' | 'safety' | 'none' = 'none'
  if (options.autoLimit !== null && options.autoLimit >= 0) {
    effectiveLimit = Math.floor(options.autoLimit)
    limitKind = 'auto'
  } else if (options.safetyLimit !== undefined && options.safetyLimit !== null && options.safetyLimit >= 0) {
    effectiveLimit = Math.floor(options.safetyLimit)
    limitKind = 'safety'
  }

  const limited = isQuery && limitable && effectiveLimit !== null && !hasTopLevelLimit(last)
  const offset = limited && options.offset && options.offset > 0 ? Math.floor(options.offset) : 0
  const wrapSubquery = limited && hasTopLevelSetOp(last)

  const limitedSql = limited ? applyLimitSql(final, effectiveLimit!, { offset, wrapSubquery }) : final
  const probeSql = limited ? applyLimitSql(final, effectiveLimit! + 1, { offset, wrapSubquery }) : final

  return {
    empty: false,
    pre: statements.slice(0, -1).map(text),
    final,
    finalKind: isQuery ? 'query' : 'exec',
    limited,
    limitKind: limited ? limitKind : 'none',
    ...(limited ? { appliedLimit: effectiveLimit! } : {}),
    ...(limited && offset > 0 ? { appliedOffset: offset } : {}),
    sql: limitedSql,
    probeSql
  }
}
