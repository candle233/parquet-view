export interface ColumnType {
  name: string
  /** The DuckDB type as `PRAGMA table_info` prints it, e.g. `DECIMAL(18,3)`. */
  type: string
}

export interface ProjectionOptions {
  /** `ISO8601` (the default) or a DuckDB `strftime` format for dates and timestamps. */
  dateTimeFormat?: string
  /**
   * How to name a column in SQL. The built-in engine quotes its name; a CLI answer is read by
   * position, `#1`, `#2`, …, because a result may name a column twice and a name cannot tell the
   * two apart.
   */
  reference?: (name: string, at: number) => string
  /** The alias each expression is given, or null for none: a reader that goes by position has no
   *  use for a name, and a repeated one would only rename itself. */
  alias?: (name: string, at: number) => string | null
}

/** Bytes of a blob shown in hex before the preview is cut off. */
const BLOB_PREVIEW_BYTES = 64

const literal = (text: string): string => `'${text.replace(/'/g, "''")}'`

/** `"name"`, safe for any column name DuckDB allows. */
export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}

/** DuckDB prints microseconds and trims trailing zeros; this turns its text into `T`-separated ISO 8601. */
const isoTimestamp = (column: string): string =>
  `rtrim(rtrim(strftime(${column}, '%Y-%m-%dT%H:%M:%S.%f'), '0'), '.')`

/** DuckDB prints a zone offset as `+08` or `+05:30`; ISO 8601 wants `+08:00`. */
const isoTimestampTz = (column: string): string => {
  const text = `(replace(substr(CAST(${column} AS VARCHAR), 1, 19), ' ', 'T') || substr(CAST(${column} AS VARCHAR), 20))`
  return `(CASE WHEN right(${text}, 3) SIMILAR TO '[+-][0-9]{2}' THEN substr(${text}, 1, length(${text}) - 3) || right(${text}, 3) || ':00' ELSE ${text} END)`
}

const blobPreview = (column: string): string =>
  `(CASE WHEN octet_length(${column}) <= ${BLOB_PREVIEW_BYTES} THEN '0x' || hex(${column}) ` +
  `ELSE '0x' || substr(hex(${column}), 1, ${BLOB_PREVIEW_BYTES * 2}) || '…' END) ` +
  `|| ' (' || octet_length(${column}) || ' bytes)'`

/** Cells a page sends as text, never as the lossy values Arrow would hand to JavaScript. */
function textExpression(column: string, type: string, format: string | null): string {
  const cast = `CAST(${column} AS VARCHAR)`
  if (
    /^(BIGINT|UBIGINT|HUGEINT|UHUGEINT)\b/.test(type) ||
    /^DECIMAL(\(|\b)/.test(type) ||
    /^(REAL|FLOAT)\b/.test(type) ||
    /^TIME\b/.test(type) ||
    /^(UUID|BIT|BIGNUM|INTERVAL|ENUM)\b/.test(type)
  ) {
    return cast
  }
  if (format) return `strftime(${column}, ${literal(format)})`
  if (/^TIMESTAMP WITH TIME ZONE\b/.test(type)) return isoTimestampTz(column)
  if (/^DATE\b/.test(type)) return cast
  if (/^TIMESTAMP(\b|_)/.test(type)) return isoTimestamp(column)
  return column
}

/** One SELECT expression per column: exact for wide numbers, readable for dates, JSON for nesting. */
export function pageProjection(columns: ColumnType[], options: ProjectionOptions = {}): string[] {
  const format = options.dateTimeFormat && options.dateTimeFormat !== 'ISO8601' ? options.dateTimeFormat : null
  const reference = options.reference ?? ((name: string) => quoteIdent(name))
  const aliasOf = options.alias ?? ((name: string) => quoteIdent(name))
  return columns.map(({ name, type }, at) => {
    const upper = type.toUpperCase()
    // The alias names the column as the editor shows it, even when the reference is `#n`.
    const column = reference(name, at)
    const alias = aliasOf(name, at)
    // A projection that is already the column itself needs no alias, and neither does one with none.
    const named = (expression: string): string => (expression === column || alias === null ? expression : `${expression} AS ${alias}`)
    const nested = /^(STRUCT|MAP|UNION|LIST|ARRAY)\b/.test(upper) || /\[\]$/.test(upper.trim())
    if (/^BLOB\b/.test(upper)) return named(blobPreview(column))
    if (nested) return named(`TO_JSON(${column})`)
    return named(textExpression(column, upper, format))
  })
}
