import { assert, test } from 'orca/testing'
import { MAX_DIRECT_BYTES, notFound, unlocated, type Unlocated } from './datafile'

test('a file outside a workspace, or in a remote one, is explained with what to do', () => {
  const outside = unlocated('no-workspace', 1024) as Unlocated
  assert.match(outside.body, /工作区之外/)
  assert.match(outside.hint, /工作区/)
  const remote = unlocated('remote-workspace', 1024) as Unlocated
  assert.match(remote.title, /另一台机器/)
  // The reason is that a folder there cannot be walked from here, and a query is the way in.
  assert.match(remote.body, /遍历/)
  assert.match(remote.hint, /\.duck\.sql/)
  // A workspace on a paired Orca server never reaches this machine's list at all.
  assert.match((unlocated('unknown-workspace', 1) as Unlocated).body, /environment/)
  assert.match((unlocated('unknown-workspace', 1) as Unlocated).hint, /\.duck\.sql/)
  assert.match((unlocated('workspace-folder-not-found', 1) as Unlocated).title, /无法读取/)
  assert.equal(unlocated(undefined, 1), null)
})

test('nothing found says so, and a scan that stopped early does not claim the file is absent', () => {
  assert.match(notFound(2048, true).body, /扫描提前停止/)
  assert.match(notFound(2048, false).body, /可能在工作区之外/)
  assert.match(notFound(2048, false).hint, /\.duck\.sql/)
  assert.match(notFound(300 * 1024 * 1024, false).body, /300\.0 MiB/, 'the size is in the sentence')
})

test('a data file may be opened directly up to the size the frame is trusted with', () => {
  assert.ok(MAX_DIRECT_BYTES >= 16 * 1024 * 1024 && MAX_DIRECT_BYTES <= 64 * 1024 * 1024)
})

test('renders bilingual unlocated and notFound messages in both zh and en', () => {
  const outsideEn = unlocated('no-workspace', 2048, 'en') as Unlocated
  assert.match(outsideEn.title, /not in any workspace/i)
  assert.match(outsideEn.body, /2\.0 KiB/)
  assert.match(outsideEn.hint, /workspace/i)
  const remoteEn = unlocated('remote-workspace', 2048, 'en') as Unlocated
  assert.match(remoteEn.title, /another machine/i)
  assert.match(remoteEn.hint, /\.duck\.sql/)
  const unknownEn = unlocated('unknown-workspace', 2048, 'en') as Unlocated
  assert.match(unknownEn.title, /no longer lists/i)
  const unreadableEn = unlocated('workspace-folder-unreadable', 2048, 'en') as Unlocated
  assert.match(unreadableEn.title, /could not be read/i)
  assert.match(notFound(4096, true, 'en').body, /stopped early/i)
  assert.match(notFound(4096, false, 'en').body, /outside the workspace/i)
})
