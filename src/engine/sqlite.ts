// Read-only local SQLite engine backed by Node's built-in `node:sqlite` (Node 22.5+/24).
// Zero external dependencies, zero full-table loads into JS memory: every query is bounded by
// LIMIT/OFFSET, inspected via sqlite_master + PRAGMA table_info, and exported in streaming batches.
import { existsSync, statSync } from 'node:fs'
import { open as fsOpen } from 'node:fs/promises'
import path from 'node:path'
import type { Cell } from '../protocol'
import { buildFilterClause } from './filters'
import { applyLimitSql, parseSqliteDirective, planStatements } from './statements'
import {
  EngineError,
  type ColumnMeta,
  type ExportTarget,
  type InspectTable,
  type PageData,
  type PageQuery,
  type RunOutcome,
  type RunSpec,
  type SqlEngine
} from './types'
import { trimRowsToBudget } from './cli/engine'

interface NodeSqliteStatement {
  all(...params: unknown[]): Record<string, unknown>[]
  get(...params: unknown[]): Record<string, unknown> | undefined
  iterate?(...params: unknown[]): Iterable<Record<string, unknown>>
  columns?(): { name: string; type: string | null; column: string | null; table: string | null }[]
}

interface NodeSqliteDb {
  prepare(sql: string): NodeSqliteStatement
  close(): void
}

type DatabaseSyncCtor = new (location: string, options?: { readOnly?: boolean; open?: boolean }) => NodeSqliteDb

let sqliteCtorPromise: Promise<DatabaseSyncCtor> | null = null

async function loadSqlite(): Promise<DatabaseSyncCtor> {
  if (!sqliteCtorPromise) {
    sqliteCtorPromise = import('node:sqlite')
      .then((mod) => {
        const ctor = (mod as unknown as { DatabaseSync?: DatabaseSyncCtor }).DatabaseSync
        if (!ctor) throw new Error('DatabaseSync is unavailable in this Node.js build.')
        return ctor
      })
      .catch((error: unknown) => {
        sqliteCtorPromise = null
        throw new EngineError('engine', `SQLite engine requires Node.js with node:sqlite support: ${error instanceof Error ? error.message : String(error)}`)
      })
  }
  return sqliteCtorPromise
}

const quoteIdent = (name: string): string => `"${name.replace(/"/g, '""')}"`

const BLOB_PREVIEW_BYTES = 64
/** PRAGMA / EXPLAIN statements can return unbounded rows; cap them so one query cannot exhaust memory. */
const MAX_PRAGMA_ROWS = 5000

/** Reads at most `limit` rows from a statement without materialising the rest. */
function limitedRows(stmt: NodeSqliteStatement, limit: number): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = []
  if (typeof stmt.iterate === 'function') {
    for (const row of stmt.iterate()) {
      if (rows.length >= limit) break
      rows.push(row)
    }
    return rows
  }
  return stmt.all().slice(0, limit)
}

function sqliteCell(value: unknown): Cell {
  if (value === null || value === undefined) return null
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value)
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
    const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
    const slice = buf.subarray(0, BLOB_PREVIEW_BYTES).toString('hex').toUpperCase()
    const prefix = buf.length <= BLOB_PREVIEW_BYTES ? `0x${slice}` : `0x${slice}…`
    return `${prefix} (${buf.length} bytes)`
  }
  return JSON.stringify(value) ?? String(value)
}

function inferSqliteType(value: unknown): string {
  if (value === null || value === undefined) return 'ANY'
  if (typeof value === 'bigint') return 'INTEGER'
  if (typeof value === 'number') return Number.isInteger(value) ? 'INTEGER' : 'REAL'
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) return 'BLOB'
  return 'TEXT'
}

function csvEscape(value: Cell): string {
  if (value === null) return ''
  const text = String(value)
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

interface StoredSqliteRun {
  dbPath: string
  query: string
  columns: string[]
  types: string[]
  meta: ColumnMeta[]
  rowCount: number
}

/** Local read-only SQLite engine with mandatory LIMIT/OFFSET batching and lightweight schema inspect. */
export class SqliteEngine implements SqlEngine {
  readonly name = 'sqlite'
  private readonly runs = new Map<string, StoredSqliteRun>()
  private readonly owners = new Map<string, Set<string>>()

  warm(): Promise<void> {
    return Promise.resolve()
  }

  private async openReadOnly(dbPath: string): Promise<NodeSqliteDb> {
    if (!existsSync(dbPath)) {
      throw new EngineError('sql', `SQLite database file not found: '${dbPath}'.`)
    }
    const DatabaseSync = await loadSqlite()
    try {
      return new DatabaseSync(dbPath, { readOnly: true })
    } catch (error) {
      throw new EngineError('sql', `Could not open SQLite database '${dbPath}': ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private resolveDbPath(cwd: string, file: string): string {
    if (path.isAbsolute(file) || path.win32.isAbsolute(file)) return file
    return path.resolve(cwd, file)
  }

  /** Inspects a SQLite file using sqlite_master + PRAGMA table_info without scanning table data. */
  async inspect(_owner: string, cwd: string, file: string): Promise<{ schema: InspectTable; metadata: InspectTable[] }> {
    const dbPath = this.resolveDbPath(cwd, file)
    const db = await this.openReadOnly(dbPath)
    try {
      const objects = db
        .prepare("SELECT name, type, tbl_name, sql FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name LIMIT 500")
        .all()
      const tableRows: Cell[][] = objects.map((obj) => [
        sqliteCell(obj.name),
        sqliteCell(obj.type),
        sqliteCell(obj.tbl_name),
        sqliteCell(obj.sql)
      ])
      const schemaRows: Cell[][] = []
      const maxTables = Math.min(objects.length, 200)
      for (let i = 0; i < maxTables; i++) {
        const tableName = String(objects[i].name ?? '')
        if (!tableName) continue
        try {
          const cols = db.prepare(`PRAGMA table_info(${quoteIdent(tableName)})`).all()
          for (const col of cols) {
            const notnull = Number(col.notnull ?? 0) === 1
            const pk = Number(col.pk ?? 0) > 0
            schemaRows.push([
              tableName,
              sqliteCell(col.name),
              sqliteCell(col.type || 'ANY'),
              notnull ? 'NO' : 'YES',
              pk ? 'PK' : null,
              sqliteCell(col.dflt_value)
            ])
          }
        } catch {
          // Skip broken views gracefully so the remaining tables still inspect cleanly.
        }
      }
      const pragmaValue = (sql: string): Cell => {
        try {
          const row = db.prepare(sql).get()
          if (!row) return null
          const first = Object.values(row)[0]
          return sqliteCell(first)
        } catch {
          return null
        }
      }
      const pageCount = Number(pragmaValue('PRAGMA page_count') ?? 0)
      const pageSize = Number(pragmaValue('PRAGMA page_size') ?? 0)
      const infoRows: Cell[][] = [
        ['page_count', pageCount],
        ['page_size', pageSize],
        ['database_bytes', pageCount * pageSize],
        ['encoding', pragmaValue('PRAGMA encoding')],
        ['journal_mode', pragmaValue('PRAGMA journal_mode')],
        ['user_version', pragmaValue('PRAGMA user_version')]
      ]
      return {
        schema: {
          title: 'Columns',
          columns: ['table_name', 'column_name', 'data_type', 'nullable', 'key', 'default_value'],
          rows: schemaRows,
          ...(objects.length > maxTables ? { more: objects.length - maxTables } : {})
        },
        metadata: [
          { title: 'Tables & Views', columns: ['name', 'type', 'tbl_name', 'sql'], rows: tableRows },
          { title: 'SQLite Info', columns: ['property', 'value'], rows: infoRows }
        ]
      }
    } finally {
      db.close()
    }
  }

  async run(spec: RunSpec): Promise<RunOutcome> {
    const started = Date.now()
    const directive = parseSqliteDirective(spec.sql)
    if (!directive) {
      throw new EngineError('bad-request', "SQLite queries must begin with a `-- @sqlite 'path/to/file.sqlite'` directive.")
    }
    const dbPath = this.resolveDbPath(spec.cwd, directive.file)
    const plan = planStatements(directive.sql, { autoLimit: spec.autoLimit, safetyLimit: spec.safetyLimit, offset: spec.offset })
    if (plan.empty) throw new EngineError('bad-request', 'Nothing to run: type a SQLite SELECT statement after -- @sqlite.')
    if (plan.finalKind !== 'query') {
      throw new EngineError('bad-request', 'SQLite databases are opened read-only. Only SELECT / PRAGMA / EXPLAIN queries are allowed.')
    }

    // Wrap non-LIMIT queries safely in a subquery so LIMIT/OFFSET applies even to complex queries.
    const querySql = plan.limited
      ? applyLimitSql(plan.final, plan.appliedLimit!, { offset: plan.appliedOffset, wrapSubquery: true })
      : plan.final
    const probeSql = plan.limited
      ? applyLimitSql(plan.final, plan.appliedLimit! + 1, { offset: plan.appliedOffset, wrapSubquery: true })
      : plan.final

    const db = await this.openReadOnly(dbPath)
    try {
      let columns: string[] = []
      let types: string[] = []
      let meta: ColumnMeta[] = []
      const isPragma = /^(PRAGMA|EXPLAIN)\b/i.test(plan.final.trim())
      const sampleSql = isPragma ? plan.final : `SELECT * FROM (${querySql}) AS "__dw_sample" LIMIT 1`
      const sampleStmt = db.prepare(sampleSql)
      const firstRow = sampleStmt.get()
      const stmtCols = typeof sampleStmt.columns === 'function' ? sampleStmt.columns() : []

      if (stmtCols.length > 0) {
        // Enrich nullability/key/default from PRAGMA table_info when columns originate from base tables.
        const tableCache = new Map<string, Map<string, { type: string; nullable: string; key?: string; defaultValue?: string }>>()
        for (const col of stmtCols) {
          let type = col.type ? String(col.type) : ''
          let nullable: string | undefined
          let key: string | undefined
          let defaultValue: string | undefined
          if (col.table && col.column) {
            let map = tableCache.get(col.table)
            if (!map) {
              map = new Map()
              try {
                for (const info of db.prepare(`PRAGMA table_info(${quoteIdent(col.table)})`).all()) {
                  map.set(String(info.name), {
                    type: String(info.type || 'ANY'),
                    nullable: Number(info.notnull ?? 0) === 1 ? 'NO' : 'YES',
                    ...(Number(info.pk ?? 0) > 0 ? { key: 'PK' } : {}),
                    ...(info.dflt_value !== null && info.dflt_value !== undefined ? { defaultValue: String(info.dflt_value) } : {})
                  })
                }
              } catch {
                // ignore if table_info fails on virtual table
              }
              tableCache.set(col.table, map)
            }
            const found = map.get(col.column)
            if (found) {
              if (!type) type = found.type
              nullable = found.nullable
              key = found.key
              defaultValue = found.defaultValue
            }
          }
          if (!type && firstRow && col.name in firstRow) type = inferSqliteType(firstRow[col.name])
          if (!type) type = 'ANY'
          columns.push(col.name)
          types.push(type)
          meta.push({
            name: col.name,
            type,
            ...(nullable ? { nullable } : {}),
            ...(key ? { key } : {}),
            ...(defaultValue !== undefined ? { defaultValue } : {})
          })
        }
      } else if (firstRow) {
        for (const [name, value] of Object.entries(firstRow)) {
          const type = inferSqliteType(value)
          columns.push(name)
          types.push(type)
          meta.push({ name, type })
        }
      } else {
        throw new EngineError('sql', 'The SQLite query returned no columns.')
      }

      let rawCount = 0
      if (isPragma) {
        rawCount = limitedRows(db.prepare(plan.final), MAX_PRAGMA_ROWS).length
      } else {
        const countRow = db.prepare(`SELECT COUNT(*) AS n FROM (${probeSql}) AS "__dw_cnt"`).get()
        rawCount = Number(countRow?.n ?? 0)
      }
      const truncated = plan.limited && plan.appliedLimit !== undefined && rawCount > plan.appliedLimit
      const rowCount = truncated && plan.appliedLimit !== undefined ? plan.appliedLimit : rawCount

      const stored: StoredSqliteRun = { dbPath, query: isPragma ? plan.final : querySql, columns, types, meta, rowCount }
      this.runs.set(spec.runId, stored)
      let owned = this.owners.get(spec.owner)
      if (!owned) this.owners.set(spec.owner, (owned = new Set()))
      owned.add(spec.runId)

      return {
        rowCount,
        columnCount: columns.length,
        columns,
        types,
        statements: 'captured',
        truncated,
        ...(plan.appliedLimit !== undefined ? { appliedLimit: plan.appliedLimit } : {}),
        ...(plan.appliedOffset !== undefined ? { appliedOffset: plan.appliedOffset } : {}),
        limitKind: plan.limitKind,
        elapsedMs: Date.now() - started
      }
    } catch (error) {
      if (error instanceof EngineError) throw error
      throw new EngineError('sql', error instanceof Error ? error.message : String(error))
    } finally {
      db.close()
    }
  }

  async page(query: PageQuery): Promise<PageData> {
    const stored = this.runs.get(query.runId)
    if (!stored) throw new EngineError('unknown-run', 'This result is no longer available. Run the query again.')
    const db = await this.openReadOnly(stored.dbPath)
    try {
      const isPragma = /^(PRAGMA|EXPLAIN)\b/i.test(stored.query.trim())
      if (isPragma) {
        const all = limitedRows(db.prepare(stored.query), MAX_PRAGMA_ROWS)
        const slice = all.slice(query.offset, query.offset + query.limit)
        const mapped = slice.map((row, at) => [query.offset + at + 1, ...stored.columns.map((c) => sqliteCell(row[c]))])
        const trimmed = trimRowsToBudget(mapped, query.budgetBytes)
        return {
          columns: stored.columns,
          types: stored.types,
          rows: trimmed.rows,
          rowCount: all.length,
          returned: trimmed.rows.length,
          shortened: trimmed.cut || all.length === MAX_PRAGMA_ROWS
        }
      }

      const where = buildFilterClause({
        columns: stored.columns,
        types: stored.types,
        search: query.search,
        filters: query.filters,
        dialect: 'sqlite',
        reference: (name) => quoteIdent(name)
      })
      const order = query.sort?.length
        ? `ORDER BY ${query.sort
            .map((spec) => {
              if (!stored.columns.includes(spec.column)) {
                throw new EngineError('bad-request', `Cannot sort by unknown column ${spec.column}.`)
              }
              return `${quoteIdent(spec.column)} ${spec.direction === 'desc' ? 'DESC' : 'ASC'}`
            })
            .join(', ')}`
        : ''

      const rowCount =
        where !== ''
          ? Number(db.prepare(`SELECT COUNT(*) AS n FROM (${stored.query}) AS "__dw_src" ${where}`).get()?.n ?? 0)
          : stored.rowCount
      const rawRows = db
        .prepare(`SELECT * FROM (${stored.query}) AS "__dw_src" ${where} ${order} LIMIT ${query.limit} OFFSET ${query.offset}`)
        .all()
      const mapped: Cell[][] = rawRows.map((row, at) => [query.offset + at + 1, ...stored.columns.map((col) => sqliteCell(row[col]))])
      const trimmed = trimRowsToBudget(mapped, query.budgetBytes)
      return {
        columns: stored.columns,
        types: stored.types,
        rows: trimmed.rows,
        rowCount,
        returned: trimmed.rows.length,
        shortened: trimmed.cut || (trimmed.rows.length < query.limit && query.offset + trimmed.rows.length < rowCount)
      }
    } catch (error) {
      if (error instanceof EngineError) throw error
      throw new EngineError('sql', error instanceof Error ? error.message : String(error))
    } finally {
      db.close()
    }
  }

  describe(_owner: string, runId: string): Promise<ColumnMeta[]> {
    const stored = this.runs.get(runId)
    if (!stored) return Promise.reject(new EngineError('unknown-run', 'This result is no longer available. Run the query again.'))
    return Promise.resolve(stored.meta)
  }

  async summarize(_owner: string, runId: string): Promise<InspectTable> {
    const stored = this.runs.get(runId)
    if (!stored) throw new EngineError('unknown-run', 'This result is no longer available. Run the query again.')
    if (/^(PRAGMA|EXPLAIN)\b/i.test(stored.query.trim())) {
      return { title: 'Summary Statistics', columns: ['column_name', 'column_type', 'count'], rows: stored.columns.map((c, i) => [c, stored.types[i], stored.rowCount]) }
    }
    const db = await this.openReadOnly(stored.dbPath)
    try {
      const rows: Cell[][] = []
      for (let i = 0; i < stored.columns.length; i++) {
        const col = stored.columns[i]
        const q = quoteIdent(col)
        const agg = db
          .prepare(
            `SELECT COUNT(*) AS total, COUNT(${q}) AS non_null, COUNT(DISTINCT ${q}) AS distinct_cnt, MIN(${q}) AS min_val, MAX(${q}) AS max_val, AVG(CASE WHEN typeof(${q}) IN ('integer','real') THEN ${q} END) AS avg_val FROM (${stored.query}) AS "__dw_sum"`
          )
          .get()
        const total = Number(agg?.total ?? 0)
        const nonNull = Number(agg?.non_null ?? 0)
        const nullPct = total > 0 ? `${(((total - nonNull) / total) * 100).toFixed(2)}%` : '0.00%'
        rows.push([
          col,
          stored.types[i],
          sqliteCell(agg?.min_val),
          sqliteCell(agg?.max_val),
          sqliteCell(agg?.distinct_cnt),
          agg?.avg_val === null || agg?.avg_val === undefined ? null : Number(Number(agg.avg_val).toFixed(4)),
          total,
          nullPct
        ])
      }
      return {
        title: 'Summary Statistics',
        columns: ['column_name', 'column_type', 'min', 'max', 'approx_unique', 'avg', 'count', 'null_percentage'],
        rows
      }
    } finally {
      db.close()
    }
  }

  async exportRun(_owner: string, runId: string, target: ExportTarget): Promise<{ bytes: number }> {
    const stored = this.runs.get(runId)
    if (!stored) throw new EngineError('unknown-run', 'This result is no longer available. Run the query again.')
    if (target.format === 'parquet') {
      throw new EngineError('bad-request', 'Direct SQLite export supports CSV and NDJSON; export CSV/NDJSON or use DuckDB for Parquet.')
    }
    const db = await this.openReadOnly(stored.dbPath)
    const handle = await fsOpen(target.path, 'w')
    try {
      if (target.format === 'csv') {
        await handle.writeFile(`${stored.columns.map(csvEscape).join(',')}\n`, 'utf8')
      }
      const batchSize = 500
      let offset = 0
      const isPragma = /^(PRAGMA|EXPLAIN)\b/i.test(stored.query.trim())
      if (isPragma) {
        const all = limitedRows(db.prepare(stored.query), MAX_PRAGMA_ROWS)
        for (const row of all) {
          if (target.format === 'csv') {
            await handle.writeFile(`${stored.columns.map((c) => csvEscape(sqliteCell(row[c]))).join(',')}\n`, 'utf8')
          } else {
            const obj: Record<string, Cell> = {}
            for (const c of stored.columns) obj[c] = sqliteCell(row[c])
            await handle.writeFile(`${JSON.stringify(obj)}\n`, 'utf8')
          }
        }
      } else {
        for (;;) {
          const batch = db.prepare(`SELECT * FROM (${stored.query}) AS "__dw_exp" LIMIT ${batchSize} OFFSET ${offset}`).all()
          if (batch.length === 0) break
          const lines: string[] = []
          for (const row of batch) {
            if (target.format === 'csv') {
              lines.push(stored.columns.map((c) => csvEscape(sqliteCell(row[c]))).join(','))
            } else {
              const obj: Record<string, Cell> = {}
              for (const c of stored.columns) obj[c] = sqliteCell(row[c])
              lines.push(JSON.stringify(obj))
            }
          }
          await handle.writeFile(`${lines.join('\n')}\n`, 'utf8')
          offset += batch.length
          if (batch.length < batchSize) break
        }
      }
      await handle.close()
      return { bytes: statSync(target.path).size }
    } catch (error) {
      await handle.close().catch(() => undefined)
      throw error instanceof EngineError ? error : new EngineError('engine', error instanceof Error ? error.message : String(error))
    } finally {
      db.close()
    }
  }

  release(owner: string, runId: string): Promise<void> {
    this.runs.delete(runId)
    this.owners.get(owner)?.delete(runId)
    return Promise.resolve()
  }

  cancel(): Promise<void> {
    return Promise.resolve()
  }

  close(owner: string): Promise<void> {
    const owned = this.owners.get(owner)
    if (owned) {
      for (const id of owned) this.runs.delete(id)
      this.owners.delete(owner)
    }
    return Promise.resolve()
  }

  dispose(): Promise<void> {
    this.runs.clear()
    this.owners.clear()
    return Promise.resolve()
  }
}
