import { lex, type Token } from './lexer'

/** Functions whose first argument names file(s): one path or a list of paths. */
const READERS = new Set([
  'READ_PARQUET',
  'READ_CSV',
  'READ_CSV_AUTO',
  'READ_JSON',
  'READ_JSON_AUTO',
  'READ_NDJSON',
  'READ_NDJSON_AUTO',
  'READ_JSON_OBJECTS',
  'READ_JSON_ARRAYS',
  'READ_AVRO',
  'SQLITE_SCAN',
  'READ_PARQUET_METADATA',
  'PARQUET_SCHEMA',
  'PARQUET_METADATA',
  'PARQUET_KV_METADATA',
  'PARQUET_FILE_METADATA',
  'SNIFF_CSV',
  'GLOB',
  'READ_TEXT',
  'READ_BLOB'
])

/** Keywords after which a string literal names a file (`FROM 'a.parquet'`, `COPY ... TO 'out.csv'`). */
const FILE_AFTER = new Set(['FROM', 'JOIN', 'TO', 'ATTACH'])

const unquote = (text: string): string => text.replace(/^E?'/i, '').replace(/'$/, '').replace(/''/g, "'")

/** A path has a separator, a glob character or a file extension; `'b'` and `'2020-01-01'` do not. */
const looksLikePath = (text: string): boolean => /[/\\*?]/.test(text) || /\.[A-Za-z0-9]{1,8}$/.test(text)

/** The tokens of a call's first argument: from after `(` up to the comma that starts the second. */
function firstArgument(tokens: Token[], open: number): Token[] {
  const argument: Token[] = []
  let parens = 1
  let brackets = 0
  for (let at = open + 1; at < tokens.length; at++) {
    const token = tokens[at]
    if (token.kind === 'punct' && token.text === '(') parens++
    else if (token.kind === 'punct' && token.text === ')') {
      parens--
      if (parens === 0) break
    } else if (token.kind === 'punct' && token.text === '[') brackets++
    else if (token.kind === 'punct' && token.text === ']') brackets--
    else if (token.kind === 'punct' && token.text === ',' && brackets === 0) break
    argument.push(token)
  }
  return argument
}

/**
 * The file names a script names with string literals, for a clear "file not found" before DuckDB
 * runs. `dynamic` is true when a reader's file argument is built from something else (a
 * concatenation, a parameter), which only DuckDB can resolve.
 */
export function findDataPaths(sql: string): { paths: string[]; dynamic: boolean } {
  const tokens = lex(sql)
  const paths = new Set<string>()
  let dynamic = false

  for (let at = 0; at < tokens.length; at++) {
    const token = tokens[at]
    if (token.kind !== 'word') continue

    if (READERS.has(token.upper) && tokens[at + 1]?.kind === 'punct' && tokens[at + 1].text === '(') {
      const argument = firstArgument(tokens, at + 1)
      const literals = argument.filter((t) => t.kind === 'string')
      const rest = argument.filter((t) => !(t.kind === 'punct' && (t.text === '[' || t.text === ']' || t.text === ',')))
      if (literals.length === 0 || rest.length !== literals.length) dynamic = true
      else for (const literal of literals) if (looksLikePath(unquote(literal.text))) paths.add(unquote(literal.text))
      continue
    }

    if (FILE_AFTER.has(token.upper)) {
      const next = tokens[at + 1]
      if (next?.kind === 'string') {
        const value = unquote(next.text)
        if (looksLikePath(value)) paths.add(value)
      }
    }
  }
  return { paths: [...paths], dynamic }
}
