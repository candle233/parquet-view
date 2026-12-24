import { assert, test } from 'orca/testing'
import { MESSAGES, localizeInspectTitle, localizeSshLabel, localizeWorkerMessage, messages, resolveLocale } from './i18n'

test('resolves UI locale from explicit preference or host BCP-47 locale', () => {
  assert.equal(resolveLocale('zh', 'en-US'), 'zh')
  assert.equal(resolveLocale('en', 'zh-CN'), 'en')
  assert.equal(resolveLocale('auto', 'zh-CN'), 'zh')
  assert.equal(resolveLocale('auto', 'zh-Hant-TW'), 'zh')
  assert.equal(resolveLocale('auto', 'en-US'), 'en')
  assert.equal(resolveLocale('auto', 'en'), 'en')
  assert.equal(resolveLocale('auto', 'ja-JP'), 'en')
  assert.equal(resolveLocale(undefined, 'en-GB'), 'en')
  assert.equal(resolveLocale('invalid', 'zh'), 'zh')
})

test('zh and en message catalogs keep identical keys and non-empty string values', () => {
  const zhKeys = Object.keys(MESSAGES.zh).sort()
  const enKeys = Object.keys(MESSAGES.en).sort()
  assert.deepEqual(zhKeys, enKeys)
  for (const key of zhKeys) {
    const zhVal = (MESSAGES.zh as unknown as Record<string, unknown>)[key]
    const enVal = (MESSAGES.en as unknown as Record<string, unknown>)[key]
    assert.equal(typeof zhVal, typeof enVal, `type mismatch on ${key}`)
    if (typeof zhVal === 'string') {
      assert.ok(zhVal.length > 0, `empty zh string for ${key}`)
      assert.ok((enVal as string).length > 0, `empty en string for ${key}`)
    }
  }
  assert.equal(messages('zh').run, '运行')
  assert.equal(messages('en').run, 'Run')
})

test('translates known worker status messages, inspect titles, and SSH labels between zh and en', () => {
  assert.equal(localizeWorkerMessage('This result is no longer available. Run the query again.', 'zh'), '这个结果已不可用，请重新运行查询。')
  assert.equal(localizeWorkerMessage('这个结果已不可用，请重新运行查询。', 'en'), 'This result is no longer available. Run the query again.')
  assert.equal(localizeWorkerMessage('这个工作区在本机上，查询用本机的引擎。', 'en'), 'This workspace is on this computer and uses the local engine.')
  assert.equal(
    localizeWorkerMessage('列举数据文件超时（超过 35 秒），请检查目录规模或网络连接后重试。', 'en'),
    'Listing data files timed out (over 35s). Check directory size or network connection and retry.'
  )
  assert.equal(
    localizeWorkerMessage('读取数据预览超时（超过 15 秒），请点击重试。', 'en'),
    'Loading data preview timed out (over 15s). Click Retry.'
  )
  assert.equal(
    localizeWorkerMessage('Loading data preview timed out (over 15s). Click Retry.', 'zh'),
    '读取数据预览超时（超过 15 秒），请点击重试。'
  )

  assert.equal(localizeInspectTitle('Columns', 'zh'), '列结构')
  assert.equal(localizeInspectTitle('列结构', 'en'), 'Columns')
  assert.equal(localizeInspectTitle('Parquet file', 'zh'), 'Parquet 文件信息')
  assert.equal(localizeInspectTitle('Custom Title', 'zh'), 'Custom Title')

  assert.equal(localizeSshLabel('prod-box (已连接)', 'en'), 'prod-box (connected)')
  assert.equal(localizeSshLabel('prod-box (connected)', 'zh'), 'prod-box (已连接)')
})
