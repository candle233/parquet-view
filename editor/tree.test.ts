import { assert, test } from 'orca/testing'
import type { DataFile } from '../src/protocol'
import { buildTree, filterFiles, visibleRows, type TreeNode } from './tree'

const file = (path: string, size = 10, kind: DataFile['kind'] = 'parquet'): DataFile => ({ path, kind, size })

test('builds folders from the paths, folders first and names in order', () => {
  const tree = buildTree([file('z.csv'), file('b/second.parquet'), file('a/first.parquet', 20, 'csv'), file('a/nested/third.pq')])
  assert.deepEqual(
    tree.map((node) => [node.kind, node.name, node.path]),
    [
      ['folder', 'a', 'a'],
      ['folder', 'b', 'b'],
      ['file', 'z.csv', 'z.csv']
    ]
  )
  const a = tree[0] as TreeNode
  assert.deepEqual(
    a.children.map((node) => [node.kind, node.name]),
    [
      ['folder', 'nested'],
      ['file', 'first.parquet']
    ]
  )
  assert.equal(a.children[1].size, 20)
  assert.equal(a.children[1].fileKind, 'csv')
  // Merging a folder into a file name never happens: both can exist.
  assert.equal(buildTree([file('a'), file('a/b.parquet')]).length, 2)
})

test('lists what an open tree shows, with the depth of each row', () => {
  const tree = buildTree([file('a/x.parquet'), file('a/b/y.parquet'), file('top.csv')])
  const open = (path: string) => path !== 'a/b'
  assert.deepEqual(
    visibleRows(tree, open).map((row) => `${'  '.repeat(row.depth)}${row.node.name}${row.node.kind === 'folder' ? (open(row.node.path) ? '/' : '+') : ''}`),
    ['a/', '  b+', '  x.parquet', 'top.csv']
  )
})

test('filters files by any part of their path, ignoring case', () => {
  const files = [file('data/Sales.parquet'), file('data/old/sales.csv'), file('notes.pq'), file('other/events.ndjson')]
  assert.deepEqual(
    filterFiles(files, 'SALES').map((entry) => entry.path),
    ['data/Sales.parquet', 'data/old/sales.csv']
  )
  assert.deepEqual(
    filterFiles(files, 'old/').map((entry) => entry.path),
    ['data/old/sales.csv']
  )
  assert.equal(filterFiles(files, '  '), files)
})

test('an empty listing gives an empty tree', () => {
  assert.deepEqual(buildTree([]), [])
  assert.deepEqual(visibleRows([], () => true), [])
})
