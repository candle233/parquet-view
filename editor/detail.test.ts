import { assert, test } from 'orca/testing'
import { cellDetail } from './detail'

test('a nested value is shown pretty-printed, in full', () => {
  const shown = cellDetail({ name: 'payload', type: 'JSON' }, '{"city":"Berlin","tags":["a","b"],"n":1}')
  assert.equal(shown.formatted, true)
  assert.equal(shown.title, 'payload · JSON · 40 characters')
  assert.equal(shown.body, '{\n  "city": "Berlin",\n  "tags": [\n    "a",\n    "b"\n  ],\n  "n": 1\n}')
})

test('a list or a struct that arrived as JSON text is formatted too', () => {
  assert.equal(cellDetail({ name: 'ids', type: 'BIGINT[]' }, '[1,2,3]').body, '[\n  1,\n  2,\n  3\n]')
  assert.equal(cellDetail({ name: 'address', type: 'STRUCT(street VARCHAR, zip INTEGER)' }, '{"street":"Main","zip":10115}').formatted, true)
})

test('a nested column whose text is not JSON is shown as it is, as is any plain value', () => {
  assert.deepEqual(cellDetail({ name: 'ids', type: 'BIGINT[]' }, 'NULL'), { title: 'ids · BIGINT[] · 4 characters', body: 'NULL', formatted: false })
  assert.deepEqual(cellDetail({ name: 'note', type: 'VARCHAR' }, 'two\nlines'), { title: 'note · VARCHAR · 9 characters', body: 'two\nlines', formatted: false })
  assert.equal(cellDetail({ name: 'n', type: 'INTEGER' }, '12').formatted, false)
})

test('a JSON string that is just a scalar is left alone', () => {
  assert.equal(cellDetail({ name: 'j', type: 'JSON' }, '"text"').formatted, false)
  assert.equal(cellDetail({ name: 'j', type: 'JSON' }, '42').formatted, false)
})

test('localizes character count in detail title for zh and en', () => {
  assert.equal(cellDetail({ name: 'note', type: 'VARCHAR' }, 'hello', 'zh').title, 'note · VARCHAR · 5 个字符')
  assert.equal(cellDetail({ name: 'note', type: 'VARCHAR' }, 'hello', 'en').title, 'note · VARCHAR · 5 characters')
})
