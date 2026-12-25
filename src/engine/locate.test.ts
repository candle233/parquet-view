import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import { fingerprintBytes, fingerprintFile, locateFile } from './locate'
import type { FileFingerprint } from '../protocol'

const folder = mkdtempSync(path.join(tmpdir(), 'data-workbench-locate-'))
const make = (name: string, content: Buffer | string): string => {
  const file = path.join(folder, name)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, content)
  return file
}

test('a file is named by its size and the hash of its first and last 64 KiB', async () => {
  const big = Buffer.alloc(200 * 1024, 7)
  big.write('start', 0)
  big.write('end', big.length - 3)
  const file = make('big.parquet', big)
  const print = await fingerprintFile(file)
  assert.equal(print.bytes, big.length)
  assert.deepEqual(print, fingerprintBytes(big))
  // Two files of the same size but different ends differ.
  const other = Buffer.from(big)
  other.write('END', other.length - 3)
  assert.notDeepEqual(fingerprintBytes(other), print)
  // A small file hashes all of itself on both sides.
  const small = make('small.csv', 'a,b\n1,2\n')
  const short = await fingerprintFile(small)
  assert.equal(short.bytes, 8)
  assert.equal(short.head, short.tail)
})

test('finds the files under the root that match, by suffix, skipping what the listing skips', async () => {
  const root = path.join(folder, 'workspace')
  const content = Buffer.alloc(70 * 1024, 3)
  const wanted = make('workspace/data/sales.parquet', content)
  // The same bytes somewhere else, and a file of the same size that differs.
  make('workspace/backup/sales.parquet', content)
  const different = Buffer.from(content)
  different[0] = 9
  make('workspace/data/other.parquet', different)
  make('workspace/data/notes.csv', content)
  make('workspace/build/output.parquet', content)
  make('workspace/node_modules/inside.parquet', content)
  make('workspace/.git/hidden.parquet', content)
  const print = await fingerprintFile(wanted)
  const found = await locateFile(root, print, '.parquet')
  assert.deepEqual(found.matches, ['backup/sales.parquet', 'build/output.parquet', 'data/sales.parquet'])
  assert.equal(found.truncated, false)
  // Without the suffix, files of every listed kind are asked.
  assert.deepEqual((await locateFile(root, print)).matches, ['backup/sales.parquet', 'build/output.parquet', 'data/notes.csv', 'data/sales.parquet'])
  assert.deepEqual((await locateFile(root, print, '.tsv')).matches, [])
})

test('says when nothing matches, and when the scan was cut short', async () => {
  const root = path.join(folder, 'empty')
  mkdirSync(root, { recursive: true })
  const print: FileFingerprint = { bytes: 3, head: 'aa', tail: 'aa' }
  assert.deepEqual(await locateFile(root, print, '.parquet'), { matches: [], truncated: false })
  const many = path.join(folder, 'many')
  for (let at = 0; at < 5; at++) make(`many/f${at}.parquet`, Buffer.alloc(print.bytes, at))
  // A budget of one file cuts the walk short, and the answer says so.
  const cut = await locateFile(many, print, '.parquet', { maxFiles: 1 })
  assert.deepEqual([cut.matches, cut.truncated], [[], true])
})

test('a file that changed since it was opened no longer matches', async () => {
  const root = path.join(folder, 'changed')
  const file = make('changed/x.parquet', Buffer.alloc(100, 1))
  const print = await fingerprintFile(file)
  writeFileSync(file, Buffer.alloc(100, 2))
  assert.deepEqual((await locateFile(root, print, '.parquet')).matches, [])
})

// Nothing here is in the plugin folder; the temp folder goes when the tests end.
process.on('exit', () => rmSync(folder, { recursive: true, force: true }))
