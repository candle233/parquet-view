import { assert, mockEditorHost, test } from 'orca/testing'
import { start } from './sync'

test('merges an outside write that lands while an edit waits', async () => {
  const host = mockEditorHost({ text: 'first' })
  const doc = await start()
  doc.change('first\nmine')
  host.replace('theirs') // an agent writes the file first
  await host.flush() // as a save: conflict, merge, resend
  assert.equal(host.text, 'theirs\nfirst\nmine')
  doc.dispose()
  host.dispose()
})

test('hands over the file, its read-only state and later outside changes', async () => {
  const host = mockEditorHost({ text: 'SELECT 1' })
  const doc = await start()
  assert.equal(doc.value, 'SELECT 1')
  assert.equal(doc.readOnly, false)
  const replaced: string[] = []
  doc.onReplace((value) => replaced.push(value))
  host.replace('SELECT 2')
  await host.flush()
  assert.deepEqual(replaced, ['SELECT 2'])
  doc.dispose()
  host.dispose()
})

test('refuses to run outside a custom editor', () => {
  mockEditorHost({ text: '' })
  ;(globalThis as { orca?: unknown }).orca = { document: undefined }
  assert.throws(() => start(), /custom editor/)
})
