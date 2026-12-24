// How values read in the editor: a result cell, a file size, how long a query took.

import type { Cell, DataFile, DataFileKind } from '../src/protocol'

/** A cell as the grid prints it. Numbers stay exactly as the engine sent them: grouping them
 *  would round the ones JavaScript cannot print digit for digit. */
export function cellText(value: Cell): string {
  if (value === null) return 'NULL'
  return String(value)
}

/** A page as tab-separated text: the first cell of each row is the row number, which is left out,
 *  and null becomes an empty cell, so a spreadsheet reads the rest as it is. A cell with a tab, a
 *  line break or a quote in it is quoted, with its quotes doubled. */
export function pageToTsv(data: { columns: string[]; rows: Cell[][] }): string {
  const field = (value: Cell | undefined): string => {
    const text = value === null || value === undefined ? '' : String(value)
    return /[\t"\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
  }
  const lines = [data.columns.map(field).join('\t')]
  for (const row of data.rows) lines.push(row.slice(1).map(field).join('\t'))
  return lines.join('\n')
}

/** A page as CSV text: header + rows without the leading row number column. */
export function pageToCsv(data: { columns: string[]; rows: Cell[][] }): string {
  const field = (value: Cell | undefined): string => {
    const text = value === null || value === undefined ? '' : String(value)
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
  }
  const lines = [data.columns.map(field).join(',')]
  for (const row of data.rows) lines.push(row.slice(1).map(field).join(','))
  return lines.join('\n')
}

/** A page as pretty-printed JSON array of objects (without the leading row number column). */
export function pageToJson(data: { columns: string[]; rows: Cell[][] }): string {
  const objects = data.rows.map((row) => {
    const entry: Record<string, Cell> = {}
    data.columns.forEach((col, i) => {
      entry[col] = row[i + 1] ?? null
    })
    return entry
  })
  return JSON.stringify(objects, null, 2)
}

export function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size <= 0) return '0 B'
  const units = ['B', 'KiB', 'MiB', 'GiB']
  let value = size
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return unit === 0 ? `${Math.round(value)} B` : `${value.toFixed(1)} ${units[unit]}`
}

/** A duration with one decimal below a minute, and whole units above it; zero units are left out. */
export function formatMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0 ms'
  if (ms < 1000) return `${Math.round(ms)} ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`
  const total = Math.round(ms / 1000)
  const seconds = total % 60
  const minutes = Math.floor(total / 60) % 60
  const hours = Math.floor(total / 3600)
  return [
    hours ? `${hours} h` : '',
    minutes ? `${minutes} min` : '',
    seconds ? `${seconds} s` : ''
  ]
    .filter(Boolean)
    .join(' ')
}

export function formatCount(count: number): string {
  return Number.isFinite(count) ? count.toLocaleString('en-US') : String(count)
}

const KIND_LABELS: Record<DataFileKind, string> = {
  parquet: 'Parquet',
  csv: 'CSV / TSV',
  json: 'JSON / NDJSON',
  avro: 'Avro',
  sqlite: 'SQLite',
  duckdb: 'DuckDB'
}

export function kindLabel(kind: DataFileKind): string {
  return KIND_LABELS[kind]
}

/**
 * The reader a data file needs, so a path can be written into SQL as something that runs.
 */
export function readerFor(kind: DataFileKind): string {
  return kind === 'parquet'
    ? 'read_parquet'
    : kind === 'json'
      ? 'read_json_auto'
      : kind === 'avro'
        ? 'read_avro'
        : kind === 'sqlite'
          ? 'sqlite_scan'
          : 'read_csv_auto'
}

/** A path in SQL as one string literal, with its quotes doubled. */
export function sqlText(path: string): string {
  return `'${path.replace(/'/g, "''")}'`
}

/** SQL snippet inserted when clicking a data file in the sidebar tree. */
export function insertSqlFor(file: Pick<DataFile, 'path' | 'kind'>): string {
  if (file.kind === 'sqlite') {
    return `-- @sqlite ${sqlText(file.path)}\nSELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name LIMIT 100;\n`
  }
  if (file.kind === 'duckdb') {
    return `ATTACH ${sqlText(file.path)} AS db (READ_ONLY);\nSELECT schema_name, table_name, estimated_size, column_count FROM duckdb_tables() WHERE database_name = 'db' LIMIT 100;\n`
  }
  return `${readerFor(file.kind)}(${sqlText(file.path)})`
}

/** Safe, LIMIT-bounded preview query for a data file (local or remote SSH). */
export function previewSqlFor(file: Pick<DataFile, 'path' | 'kind'>, limit = 100): string {
  if (file.kind === 'sqlite') {
    return `-- @sqlite ${sqlText(file.path)}\nSELECT name, type, tbl_name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name LIMIT ${limit};`
  }
  if (file.kind === 'duckdb') {
    return `ATTACH ${sqlText(file.path)} AS db (READ_ONLY);\nSELECT schema_name, table_name, estimated_size, column_count FROM duckdb_tables() WHERE database_name = 'db' ORDER BY schema_name, table_name LIMIT ${limit};`
  }
  return `SELECT * FROM ${readerFor(file.kind)}(${sqlText(file.path)}) LIMIT ${limit};`
}

/** Disambiguated workspace button label: avoids duplicate bare branch names like `main`. */
export function workspaceChoiceLabel(name: string, folderPath: string): string {
  const cleanName = name.trim()
  const folder = folderPath.replace(/\\/g, '/').replace(/\/+$/, '').split('/').at(-1)?.trim() ?? ''
  if (!folder) return cleanName || folderPath
  if (!cleanName || cleanName.toLowerCase() === folder.toLowerCase()) return folder
  return `${folder} · ${cleanName}`
}

/** True for a column whose every value is a plain number, so its cells can stand on the right. */
export function isNumericType(type: string): boolean {
  return /^(U?(TINY|SMALL|HUGE|BIG)?INT(EGER|\d*)|DECIMAL(\(\d+(,\d+)?\))?|NUMERIC(\(\d+(,\d+)?\))?|DOUBLE|FLOAT|FLOAT8|FLOAT4|REAL)(\s+NOT\s+NULL)?$/i.test(
    type.trim()
  )
}
