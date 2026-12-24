// Runs src/settings.ts in Node with `orca plugin test`.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'
import { readSettings, timeZoneFor, SETTINGS, type WorkbenchSettings } from './settings'

const MANIFEST = fileURLToPath(new URL('../orca-plugin.json', import.meta.url))

test('reads the defaults when nothing is set', () => {
  assert.deepEqual(readSettings({}), {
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
  })
})

test('keeps only values of the right type, and clamps numbers into range', () => {
  assert.deepEqual(
    readSettings({
      language: 'en',
      autoLimit: 'no',
      defaultLimit: 'lots',
      pageSize: -5,
      dateTimeFormat: 5,
      outputDateTimeFormatInUTC: false,
      engine: 'cli',
      cliPath: '/usr/local/bin/duckdb',
      exportDirectory: 'C:\\out',
      unrelated: true
    }),
    {
      language: 'en',
      autoLimit: true,
      defaultLimit: 1000,
      pageSize: 1,
      dateTimeFormat: 'ISO8601',
      utc: false,
      engine: 'cli',
      cliPath: '/usr/local/bin/duckdb',
      remoteCliPath: '',
      exportDirectory: 'C:\\out'
    }
  )
  assert.equal(readSettings({ language: 'zh' }).language, 'zh')
  assert.equal(readSettings({ language: 'fr' }).language, 'auto')
})

test('clamps the limit and the page size to what a result can hold', () => {
  assert.deepEqual(
    [readSettings({ defaultLimit: 0 }).defaultLimit, readSettings({ defaultLimit: 99_999_999 }).defaultLimit, readSettings({ pageSize: 1 }).pageSize, readSettings({ pageSize: 99_999 }).pageSize],
    [1, 1_000_000, 1, 5000]
  )
})

test('an empty date format means ISO 8601', () => {
  assert.equal(readSettings({ dateTimeFormat: '' }).dateTimeFormat, 'ISO8601')
  assert.equal(readSettings({ dateTimeFormat: '%Y/%m/%d' }).dateTimeFormat, '%Y/%m/%d')
})

test('the zone is UTC in UTC mode and a named local zone otherwise', () => {
  assert.equal(timeZoneFor(true), 'UTC')
  const local = timeZoneFor(false)
  assert.ok(typeof local === 'string' && local.length > 0, 'no local zone')
})

test('declares the settings Orca shows with their defaults', () => {
  const keys = SETTINGS.map((setting) => setting.key)
  assert.deepEqual(keys, ['language', 'autoLimit', 'defaultLimit', 'pageSize', 'dateTimeFormat', 'outputDateTimeFormatInUTC', 'engine', 'cliPath', 'remoteCliPath', 'exportDirectory'])
  for (const setting of SETTINGS) {
    const read = readSettings({ [setting.key]: setting.default })
    const field = (setting.key === 'outputDateTimeFormatInUTC' ? 'utc' : setting.key) as keyof WorkbenchSettings
    assert.deepEqual(read[field], setting.default, setting.key)
    assert.ok(setting.title.length > 0 && setting.description.length > 0, setting.key)
  }
})

test('declares in the manifest exactly what the code reads', () => {
  const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8')) as { contributes: { settings: unknown[] } }
  assert.deepEqual(manifest.contributes.settings, SETTINGS)
})
