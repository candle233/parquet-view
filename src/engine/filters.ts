// Safe SQL WHERE clause builder for global search and column-level filters.
// Shared across DuckDB (WASM, CLI, Remote, SSH) and SQLite engines so every
// engine filters consistently before LIMIT/OFFSET pagination.
import type { ColumnFilter } from '../protocol'
import { EngineError } from './types'

const NUMERIC_TYPE = /^(U?(TINY|SMALL|HUGE|BIG)?INT(EGER|\d*)|DECIMAL(\(\d+(,\d+)?\))?|NUMERIC(\(\d+(,\d+)?\))?|DOUBLE|FLOAT|FLOAT8|FLOAT4|REAL|NUMBER)(\s+NOT\s+NULL)?$/i
const NUMERIC_LITERAL = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/

const OP_SQL: Record<Exclude<ColumnFilter['op'], 'contains' | 'is_null' | 'is_not_null'>, string> = {
  eq: '=',
  neq: '!=',
  gt: '>',
  gte: '>=',
  lt: '<',
  lte: '<='
}

export interface FilterClauseOptions {
  columns: string[]
  types: string[]
  search?: string
  filters?: ColumnFilter[]
  dialect: 'duckdb' | 'sqlite'
  reference: (name: string, index: number) => string
}

/** Escapes a SQL string literal for the target dialect. */
export function sqlLiteral(text: string, dialect: 'duckdb' | 'sqlite'): string {
  if (dialect === 'duckdb') return `'${text.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`
  return `'${text.replace(/'/g, "''")}'`
}

/** Builds a `WHERE ...` clause (or empty string) from optional global search + column filters. */
export function buildFilterClause(options: FilterClauseOptions): string {
  const { columns, types, search, filters, dialect, reference } = options
  const parts: string[] = []
  const castType = dialect === 'duckdb' ? 'VARCHAR' : 'TEXT'
  const substrFn = dialect === 'duckdb' ? 'strpos' : 'instr'

  if (search && search.trim() !== '') {
    const lit = sqlLiteral(search, dialect)
    const terms = columns.map((name, at) => `${substrFn}(lower(CAST(${reference(name, at)} AS ${castType})), lower(${lit})) > 0`)
    if (terms.length > 0) {
      const joined = terms.join(' OR ')
      parts.push((filters?.length ?? 0) > 0 ? `(${joined})` : joined)
    }
  }

  for (const filter of filters ?? []) {
    const at = columns.indexOf(filter.column)
    if (at < 0) throw new EngineError('bad-request', `Cannot filter by unknown column ${filter.column}.`)
    const ref = reference(columns[at], at)
    if (filter.op === 'is_null') {
      parts.push(`${ref} IS NULL`)
      continue
    }
    if (filter.op === 'is_not_null') {
      parts.push(`${ref} IS NOT NULL`)
      continue
    }
    const rawValue = filter.value ?? ''
    if (filter.op === 'contains') {
      const lit = sqlLiteral(rawValue, dialect)
      parts.push(`${substrFn}(lower(CAST(${ref} AS ${castType})), lower(${lit})) > 0`)
      continue
    }
    const sqlOp = OP_SQL[filter.op]
    if (!sqlOp) throw new EngineError('bad-request', `Unsupported filter operator: ${String(filter.op)}.`)
    const colType = (types[at] ?? '').trim()
    const trimmed = rawValue.trim()
    if (NUMERIC_TYPE.test(colType) && NUMERIC_LITERAL.test(trimmed)) {
      parts.push(`${ref} ${sqlOp} ${trimmed}`)
    } else {
      parts.push(`CAST(${ref} AS ${castType}) ${sqlOp} ${sqlLiteral(rawValue, dialect)}`)
    }
  }

  return parts.length > 0 ? `WHERE ${parts.join(' AND ')}` : ''
}
