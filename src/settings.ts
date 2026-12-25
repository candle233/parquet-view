// The plugin's settings: the keys Orca shows in Settings, and how code reads them.

export interface WorkbenchSettings {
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
    key: 'autoLimit',
    title: 'Add a LIMIT automatically',
    description: 'Cap a query that has no LIMIT of its own at "Default row limit", so a wide-open SELECT cannot flood the editor.',
    type: 'boolean',
    default: true
  },
  {
    key: 'defaultLimit',
    title: 'Default row limit',
    description: 'Rows kept when a limit is added automatically.',
    type: 'integer',
    default: 1000,
    minimum: 1,
    maximum: 1000000
  },
  {
    key: 'pageSize',
    title: 'Rows per page',
    description: 'Rows fetched for one page of a result. A page is cut shorter when its text passes the transport limit.',
    type: 'integer',
    default: 100,
    minimum: 1,
    maximum: 5000
  },
  {
    key: 'dateTimeFormat',
    title: 'Date and time format',
    description: 'ISO8601, or a DuckDB strftime format such as %Y-%m-%d %H:%M:%S, for DATE, TIME and TIMESTAMP columns.',
    type: 'string',
    default: 'ISO8601',
    maxLength: 128
  },
  {
    key: 'outputDateTimeFormatInUTC',
    title: 'Show timestamps with a time zone in UTC',
    description: 'Off: show them in this computer’s local zone.',
    type: 'boolean',
    default: true
  },
  {
    key: 'engine',
    title: 'Engine',
    description: 'Built-in: ships with the plugin, single-threaded, ~3 GiB memory. DuckDB CLI: multi-threaded with full system memory.',
    type: 'string',
    default: 'wasm',
    enum: ['wasm',"cli"],
    enumLabels: ['Built-in',"DuckDB CLI"]
  },
  {
    key: 'cliPath',
    title: 'DuckDB CLI path',
    description: 'The duckdb executable the CLI engine runs. Nothing is downloaded for you.',
    type: 'string',
    default: '',
    maxLength: 1024
  },
  {
    key: 'remoteCliPath',
    title: 'DuckDB CLI on the remote machine',
    description: 'Empty: auto-detect duckdb on that machine (~/.duckdb/cli/latest, ~/.local/bin, /usr/local/bin, /usr/bin, PATH).',
    type: 'string',
    default: '',
    maxLength: 1024
  },
  {
    key: 'exportDirectory',
    title: 'Export folder',
    description: 'Where exports too large for the save dialog are written. Empty: use the plugin folder.',
    type: 'string',
    default: '',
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


  return {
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
