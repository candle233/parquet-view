// Runs src/engine/blocking/line-codec.ts in Node with `orca plugin test`.
import { assert, test } from 'orca/testing'
import { LineDecoder, encodeLine } from './line-codec'

test('encodes one message per line', () => {
  assert.equal(encodeLine({ id: 'a', ok: true }), '{"id":"a","ok":true}\n')
  assert.equal(encodeLine({ text: 'a\nb"\\c' }), '{"text":"a\\nb\\"\\\\c"}\n')
})

test('returns nothing until a whole line arrived', () => {
  const decoder = new LineDecoder()
  assert.deepEqual(decoder.push('{"id":"a"}'), [])
  assert.deepEqual(decoder.push('\n{"id":"b"'), ['{"id":"a"}'])
  assert.deepEqual(decoder.push('}\n'), ['{"id":"b"}'])
})

test('splits several lines that arrive in one chunk and drops empty ones', () => {
  const decoder = new LineDecoder()
  assert.deepEqual(decoder.push('{"a":1}\n\n{"a":2}\r\n{"a":3}\n'), ['{"a":1}', '{"a":2}', '{"a":3}'])
})

test('accepts byte chunks split inside a multi-byte character', () => {
  const decoder = new LineDecoder()
  const bytes = new TextEncoder().encode('{"s":"données"}\n')
  const cut = 8
  assert.deepEqual(decoder.push(bytes.subarray(0, cut)), [])
  assert.deepEqual(decoder.push(bytes.subarray(cut)), ['{"s":"données"}'])
})

test('keeps a large line intact', () => {
  const decoder = new LineDecoder()
  const payload = 'x'.repeat(900 * 1024)
  const chunk = `{"p":"${payload}"}\n`
  const parts = []
  for (let at = 0; at < chunk.length; at += 64 * 1024) parts.push(...decoder.push(chunk.slice(at, at + 64 * 1024)))
  assert.equal(parts.length, 1)
  assert.equal(JSON.parse(parts[0]).p.length, payload.length)
})
