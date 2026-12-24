// The plugin's settings: the keys Orca shows in Settings, and how code reads them.

export type LanguageSetting = 'auto' | 'zh' | 'en'

export interface WorkbenchSettings {
  language: LanguageSetting
  autoLimit: boolean
  defaultLimit: number
  pageSize: number
  dateTimeFormat: string
  /** `outputDateTimeFormatInUTC`. */
  utc: boolean
  engine: 'wasm' | 'cli'
  cliPath: string
  /** The DuckDB CLI on the machine of a remote (SSH or runtime) workspace. */
  remoteCliPath: string
  exportDirectory: string
}

/** What the editor sends for one page at most: the host drops answers past 1 MiB. */
export const MAX_PAGE_SIZE = 5000
export const MAX_AUTO_LIMIT = 1_000_000

const DEFAULTS: WorkbenchSettings = {
  language: 'auto',
  autoLimit: true,
  defaultLimit: 1000,
  pageSize: 100,
  dateTimeFormat: 'ISO8601',
  utc: true,
  engine: 'wasm',
  cliPath: '',
  remoteCliPath: '',
  exportDirectory: ''
}

export interface SettingContribution {
  key: string
  title: string
  description: string
  type: 'boolean' | 'integer' | 'string'
  default: boolean | number | string
  minimum?: number
  maximum?: number
  maxLength?: number
  enum?: string[]
  enumLabels?: string[]
}

/** Mirrors `contributes.settings` in orca-plugin.json; settings.test.ts keeps the two in step. */
export const SETTINGS: SettingContribution[] = [
  {
    key: 'language',
    title: 'Interface language / 界面语言',
    description: 'UI language for Data Workbench. Auto follows Orca. / 数据工作台界面语言，自动时跟随 Orca。',
    type: 'string',
    default: DEFAULTS.language,
    enum: ['auto', 'zh', 'en'],
    enumLabels: ['Auto / 自动', '中文', 'English']
  },
  {
    key: 'autoLimit',
    title: 'Add a LIMIT automatically / 自动添加 LIMIT',
    description: 'Cap a query that has no LIMIT of its own at "Default row limit", so a wide-open SELECT cannot flood the editor. / 为没有 LIMIT 的查询自动添加上限，防止全表查询撑爆内存。',
    type: 'boolean',
    default: DEFAULTS.autoLimit
  },
  {
    key: 'defaultLimit',
    title: 'Default row limit / 默认行数上限',
    description: 'Rows kept when a limit is added automatically. / 自动添加 LIMIT 时保留的行数。',
    type: 'integer',
    default: DEFAULTS.defaultLimit,
    minimum: 1,
    maximum: MAX_AUTO_LIMIT
  },
  {
    key: 'pageSize',
    title: 'Rows per page / 每页行数',
    description: 'Rows fetched for one page of a result. A page is cut shorter when its text passes the transport limit. / 每页拉取的结果行数；超出传输上限时会自动缩短本页。',
    type: 'integer',
    default: DEFAULTS.pageSize,
    minimum: 1,
    maximum: MAX_PAGE_SIZE
  },
  {
    key: 'dateTimeFormat',
    title: 'Date and time format / 日期时间格式',
    description: 'ISO8601, or a DuckDB strftime format such as %Y-%m-%d %H:%M:%S, for DATE, TIME and TIMESTAMP columns. / DATE、TIME、TIMESTAMP 列的显示格式（ISO8601 或 DuckDB strftime）。',
    type: 'string',
    default: DEFAULTS.dateTimeFormat,
    maxLength: 128
  },
  {
    key: 'outputDateTimeFormatInUTC',
    title: 'Show timestamps with a time zone in UTC / 以 UTC 显示带时区时间戳',
    description: 'Off: show them in this computer\u2019s local zone. / 关闭时按本机时区显示。',
    type: 'boolean',
    default: DEFAULTS.utc
  },
  {
    key: 'engine',
    title: 'Engine / 查询引擎',
    description: 'Built-in: ships with the plugin, single-threaded, ~3 GiB memory. DuckDB CLI: multi-threaded with full system memory. / 内置引擎随插件自带（约 3 GiB 内存）；DuckDB CLI 支持多线程与更大内存。',
    type: 'string',
    default: DEFAULTS.engine,
    enum: ['wasm', 'cli'],
    enumLabels: ['Built-in / 内置', 'DuckDB CLI']
  },
  {
    key: 'cliPath',
    title: 'DuckDB CLI path / DuckDB CLI 路径',
    description: 'The duckdb executable the CLI engine runs. Nothing is downloaded for you. / CLI 引擎使用的 duckdb 可执行文件路径；插件不会自动下载。',
    type: 'string',
    default: DEFAULTS.cliPath,
    maxLength: 1024
  },
  {
    key: 'remoteCliPath',
    title: 'DuckDB CLI on the remote machine / 远端主机 DuckDB CLI 路径',
    description: 'Empty: auto-detect duckdb on that machine (~/.duckdb/cli/latest, ~/.local/bin, /usr/local/bin, /usr/bin, PATH). / 留空时在远端主机自动查找 duckdb。',
    type: 'string',
    default: DEFAULTS.remoteCliPath,
    maxLength: 1024
  },
  {
    key: 'exportDirectory',
    title: 'Export folder / 导出目录',
    description: 'Where exports too large for the save dialog are written. Empty: use the plugin folder. / 超过保存对话框上限的导出文件存放目录；留空则保存到插件目录。',
    type: 'string',
    default: DEFAULTS.exportDirectory,
    maxLength: 1024
  }
]

const clamp = (value: number, minimum: number, maximum: number): number => Math.min(maximum, Math.max(minimum, value))

/** Reads every setting, falling back to its default for a value of the wrong type. */
export function readSettings(values: Record<string, unknown>): WorkbenchSettings {
  const boolean = (key: string, fallback: boolean): boolean => (typeof values[key] === 'boolean' ? (values[key] as boolean) : fallback)
  const integer = (key: string, fallback: number, minimum: number, maximum: number): number =>
    typeof values[key] === 'number' && Number.isInteger(values[key]) ? clamp(values[key] as number, minimum, maximum) : fallback
  const text = (key: string, fallback: string): string => (typeof values[key] === 'string' && values[key] !== '' ? (values[key] as string) : fallback)

  const language: LanguageSetting = values.language === 'zh' || values.language === 'en' || values.language === 'auto' ? values.language : DEFAULTS.language

  return {
    language,
    autoLimit: boolean('autoLimit', DEFAULTS.autoLimit),
    defaultLimit: integer('defaultLimit', DEFAULTS.defaultLimit, 1, MAX_AUTO_LIMIT),
    pageSize: integer('pageSize', DEFAULTS.pageSize, 1, MAX_PAGE_SIZE),
    dateTimeFormat: text('dateTimeFormat', DEFAULTS.dateTimeFormat),
    utc: boolean('outputDateTimeFormatInUTC', DEFAULTS.utc),
    engine: values.engine === 'cli' ? 'cli' : 'wasm',
    cliPath: text('cliPath', DEFAULTS.cliPath),
    remoteCliPath: text('remoteCliPath', DEFAULTS.remoteCliPath),
    exportDirectory: text('exportDirectory', DEFAULTS.exportDirectory)
  }
}

/** This computer's zone as ICU names it, the naming DuckDB's own zone table uses. */
export function localZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

export function timeZoneFor(utc: boolean): string {
  return utc ? 'UTC' : localZone()
}
