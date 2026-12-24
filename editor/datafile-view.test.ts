import { assert, test } from 'orca/testing'
import { emptyAnswer, createDataFileView } from './datafile-view'
import { notFound } from './datafile'

// The view draws with a DOM, so it is checked through a small stand-in that keeps what matters:
// the text a person reads, and the buttons they can press. It runs in Node without a browser.
class FakeElement {
  readonly children: FakeElement[] = []
  textContent = ''
  className = ''
  private readonly handlers: Array<() => void> = []
  constructor(readonly tagName: string) {}
  append(...nodes: Array<FakeElement | string>): void {
    for (const node of nodes) this.children.push(typeof node === 'string' ? Object.assign(new FakeElement('#text'), { textContent: node }) : node)
  }
  replaceChildren(...nodes: Array<FakeElement | string>): void {
    this.children.length = 0
    this.append(...nodes)
  }
  addEventListener(_event: string, handler: () => void): void {
    this.handlers.push(handler)
  }
  click(): void {
    for (const handler of this.handlers) handler()
  }
  set style(_value: string) {}
  all(): FakeElement[] {
    return [this, ...this.children.flatMap((child) => child.all())]
  }
  text(): string {
    return [this.textContent, ...this.children.map((child) => child.text())].filter(Boolean).join(' ')
  }
}

test('a found file shows its path, its size and a button that keeps a query document', () => {
  const globalDocument = { createElement: (tag: string) => new FakeElement(tag) }
  ;(globalThis as unknown as { document: unknown }).document = globalDocument
  const saved: string[] = []
  const view = createDataFileView({ saveQuery: (path) => saved.push(path), more: () => undefined })
  view.found('data/sales.parquet', { path: 'data/sales.parquet', kind: 'parquet', size: 2048 })
  const text = (view.root as unknown as FakeElement).text()
  assert.match(text, /data\/sales\.parquet/)
  assert.match(text, /2\.0 KiB/)
  const button = (view.root as unknown as FakeElement).all().find((node) => /保存为查询文档/.test(node.textContent))
  assert.ok(button, text)
  button.click()
  assert.deepEqual(saved, ['data/sales.parquet'])
})

test('several files of the same bytes each offer themselves, and the picked one is shown', () => {
  ;(globalThis as unknown as { document: unknown }).document = { createElement: (tag: string) => new FakeElement(tag) }
  const picked: string[] = []
  const view = createDataFileView({ saveQuery: () => undefined, more: () => undefined })
  view.conflict(['a/x.parquet', 'b/x.parquet'], 900, (path) => picked.push(path))
  const text = (view.root as unknown as FakeElement).text()
  assert.match(text, /有多个文件匹配/)
  const choices = (view.root as unknown as FakeElement).all().filter((node) => node.textContent === 'b/x.parquet')
  assert.equal(choices.length, 1)
  choices[0].click()
  assert.deepEqual(picked, ['b/x.parquet'])
})

test('a second page replaces the first in place, and the row count carries on', () => {
  ;(globalThis as unknown as { document: unknown }).document = { createElement: (tag: string) => new FakeElement(tag) }
  let asked = 0
  const view = createDataFileView({ saveQuery: () => undefined, more: () => asked++ })
  view.found('x.parquet', { path: 'x.parquet', kind: 'parquet', size: 10 })
  const page = (from: number, rows: unknown[][], rowCount: number) => ({
    columns: ['id'],
    types: ['BIGINT'],
    rows: rows as never,
    rowCount,
    page: 1,
    pageCount: 1,
    pageSize: 100,
    returned: rows.length,
    shortened: false,
    from
  })
  view.rows(page(0, [[1, 1], [2, 2]], 250), null)
  const nodes = () => (view.root as unknown as FakeElement)
  assert.equal(nodes().all().filter((node) => node.tagName === 'table').length, 1)
  assert.match(nodes().text(), /第 1–2 行，共 250 行/)
  view.rows(page(100, [[3, 101]], 250), null)
  assert.equal(nodes().all().filter((node) => node.tagName === 'table').length, 1, '一张表，而不是两张')
  assert.match(nodes().text(), /第 101–101 行，共 250 行/)
  const more = nodes().all().find((node) => node.textContent === '更多行')
  assert.ok(more, '仍然提供更多行')
  more.click()
  assert.equal(asked, 1)
  // The last page leaves no "More rows" behind.
  view.rows(page(240, [[1, 241]], 241), null)
  assert.equal(nodes().all().some((node) => node.textContent === '更多行'), false)
})

test('a file that cannot be placed says why and how to go on', () => {
  ;(globalThis as unknown as { document: unknown }).document = { createElement: (tag: string) => new FakeElement(tag) }
  const view = createDataFileView({ saveQuery: () => undefined, more: () => undefined })
  view.explain(emptyAnswer(4096, { root: '/x', matches: [], truncated: true }))
  const text = (view.root as unknown as FakeElement).text()
  assert.ok(text.includes(notFound(4096, true).title), text)
  assert.match(text, /扫描提前停止/)
})

test('auto-located data file renders schema and metadata above rows even when inspect resolves after rows slot is created', () => {
  ;(globalThis as unknown as { document: unknown }).document = { createElement: (tag: string) => new FakeElement(tag) }
  const view = createDataFileView({ saveQuery: () => undefined, more: () => undefined })
  view.found('data/sales.parquet', { path: 'data/sales.parquet', kind: 'parquet', size: 41000 })
  view.inspecting?.()
  view.rows(null, null)
  const nodes = () => view.root as unknown as FakeElement
  assert.match(nodes().text(), /正在读取结构与元数据/)
  assert.match(nodes().text(), /正在读取…/)
  view.inspected({
    path: 'data/sales.parquet',
    schema: { title: 'Columns', columns: ['column_name', 'column_type'], rows: [['地区', 'VARCHAR'], ['金额', 'DECIMAL(10,2)']] },
    metadata: [{ title: 'Parquet file', columns: ['num_rows'], rows: [[480]] }]
  })
  view.rows(
    {
      columns: ['地区', '金额'],
      types: ['VARCHAR', 'DECIMAL(10,2)'],
      rows: [[1, '华东', '120.50']],
      rowCount: 480,
      page: 1,
      pageCount: 5,
      pageSize: 100,
      returned: 1,
      shortened: false,
      from: 0,
      hasMore: true
    },
    null
  )
  const rendered = nodes().text()
  assert.match(rendered, /Columns|列结构/)
  assert.match(rendered, /Parquet file|Parquet 文件信息/)
  assert.match(rendered, /华东/)
  const schemaPos = rendered.search(/Columns|列结构/)
  assert.ok(schemaPos >= 0 && schemaPos < rendered.indexOf('华东'), 'schema renders above data rows')
})

test('inspect and rows errors clear loading text and render working retry buttons', () => {
  ;(globalThis as unknown as { document: unknown }).document = { createElement: (tag: string) => new FakeElement(tag) }
  let inspectRetries = 0
  let rowsRetries = 0
  const view = createDataFileView({
    saveQuery: () => undefined,
    more: () => undefined,
    retryInspect: () => inspectRetries++,
    retryRows: () => rowsRetries++
  })
  view.found('data/sales.parquet', { path: 'data/sales.parquet', kind: 'parquet', size: 41000 })
  view.inspecting?.()
  view.rows(null, null)
  const nodes = () => view.root as unknown as FakeElement

  view.inspected({ path: 'data/sales.parquet', schema: { title: '', columns: [], rows: [] }, metadata: [], error: { message: '读取结构与元数据超时' } })
  view.rows(null, '读取数据预览超时')

  const text = nodes().text()
  assert.equal(/正在读取结构与元数据/.test(text), false, text)
  assert.equal(/正在读取…/.test(text), false, text)
  assert.match(text, /读取结构与元数据超时/)
  assert.match(text, /读取数据预览超时/)

  const retryButtons = nodes().all().filter((node) => node.tagName === 'button' && node.textContent === '重试')
  assert.equal(retryButtons.length, 2)
  retryButtons[0].click()
  retryButtons[1].click()
  assert.equal(inspectRetries, 1)
  assert.equal(rowsRetries, 1)
})

test('switches data file view live between Chinese and English while preserving loaded schema and rows', () => {
  ;(globalThis as unknown as { document: unknown }).document = { createElement: (tag: string) => new FakeElement(tag) }
  const pickedLangs: string[] = []
  const view = createDataFileView(
    {
      saveQuery: () => undefined,
      more: () => undefined,
      retryInspect: () => undefined,
      setLanguage: (lang) => pickedLangs.push(lang)
    },
    { locale: 'zh' }
  )
  view.found('data/sales.parquet', { path: 'data/sales.parquet', kind: 'parquet', size: 2048 })
  view.inspected({
    path: 'data/sales.parquet',
    schema: { title: 'Columns', columns: ['column_name', 'column_type'], rows: [['id', 'BIGINT']] },
    metadata: [{ title: 'Parquet file', columns: ['num_rows'], rows: [[120]] }]
  })
  view.rows(
    {
      columns: ['id'],
      types: ['BIGINT'],
      rows: [[1, 42]],
      rowCount: 120,
      page: 1,
      pageCount: 2,
      pageSize: 100,
      returned: 1,
      shortened: false,
      from: 0
    },
    null
  )

  const nodes = () => view.root as unknown as FakeElement
  assert.match(nodes().text(), /保存为查询文档/)
  assert.match(nodes().text(), /列结构/)
  assert.match(nodes().text(), /第 1–1 行，共 120 行/)

  // Click the EN toggle button in the card header.
  const enBtn = nodes().all().find((node) => node.tagName === 'button' && node.textContent === 'EN')
  assert.ok(enBtn, 'EN toggle button exists')
  enBtn.click()
  assert.equal(view.locale, 'en')
  assert.deepEqual(pickedLangs, ['en'])

  const enText = nodes().text()
  assert.match(enText, /Save as query document/)
  assert.match(enText, /Columns/)
  assert.match(enText, /Parquet file/)
  assert.match(enText, /Data preview \(LIMIT-paged\)/)
  assert.match(enText, /Rows 1–1 of 120/)
  assert.match(enText, /More rows/)
  assert.match(enText, /42/, 'loaded data rows are preserved across language switches')

  // Switch back to Chinese via the 中 toggle button.
  const zhBtn = nodes().all().find((node) => node.tagName === 'button' && node.textContent === '中')
  assert.ok(zhBtn, '中 toggle button exists')
  zhBtn.click()
  assert.equal(view.locale, 'zh')
  assert.deepEqual(pickedLangs, ['en', 'zh'])
  assert.match(nodes().text(), /保存为查询文档/)
  assert.match(nodes().text(), /第 1–1 行，共 120 行/)
})
