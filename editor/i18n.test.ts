import { assert, test } from 'orca/testing'
import { messages } from './i18n'

test('English message catalog has non-empty strings and functions', () => {
  const m = messages()
  assert.equal(m.run, 'Run')
  assert.equal(m.dataFiles, 'Data Files')
  assert.equal(m.statusCancelled, 'Cancelled.')
  assert.ok(m.sshDialogTitle.length > 0)
  assert.ok(m.notFoundBodyTruncated('1 MiB').includes('1 MiB'))
  assert.ok(m.batchLimitCallout('auto', '1000', '0', false, '1', '100').includes('LIMIT 1000'))
})
