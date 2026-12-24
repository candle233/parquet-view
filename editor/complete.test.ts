import { assert, test } from 'orca/testing'
import { completionsAt, applyCompletion } from './complete'

const FILES = ['data/sales.parquet', 'data/old/sales.parquet', 'exports/report.csv', 'my folder/sales_2026.parquet']
const COLUMNS = ['id', 'name', 'amount', 'at', 'flag', '_internal', '地区', '金额']

const at = (text: string, marker = '|') => {
  const cursor = text.indexOf(marker)
  return { text: text.replace(marker, ''), cursor }
}

test('does not trigger on empty input, spaces, newlines, punctuation, digits, or bare symbols before typing a letter', () => {
  const silentCases = [
    '|',
    'SELECT |',
    'SELECT * FROM |',
    'SELECT * FROM t WHERE |',
    'SELECT *\n|',
    'SELECT *\n  |',
    'SELECT a, |',
    'SELECT (|',
    'SELECT * FROM read_parquet(|)',
    "SELECT * FROM read_parquet('|')",
    "SELECT * FROM '|'",
    'SELECT t.|',
    'SELECT * FROM t LIMIT 100|',
    'SELECT 1e|',
    'SELECT 0x|',
    'SELECT _|',
    'SELECT 1 - |',
    'SELECT 1 /|'
  ]
  for (const sample of silentCases) {
    const { text, cursor } = at(sample)
    assert.equal(
      completionsAt(text, cursor, { files: FILES, columns: COLUMNS }),
      null,
      `expected no automatic completion for ${JSON.stringify(sample)}`
    )
  }
})

test('matches SQL commands and data fields only after a letter is typed', () => {
  const col = at('SELECT na| FROM t')
  const colAnswer = completionsAt(col.text, col.cursor, { files: FILES, columns: COLUMNS })
  assert.deepEqual(colAnswer?.items.map((item) => item.label), ['name'])
  assert.equal(colAnswer?.items[0].detail, '列')

  const cmd = at('SELECT * FROM t wh|')
  const cmdAnswer = completionsAt(cmd.text, cmd.cursor, { files: FILES, columns: COLUMNS })
  assert.ok(cmdAnswer?.items.some((item) => item.label === 'WHERE' && item.detail === 'SQL'), JSON.stringify(cmdAnswer?.items))

  const fieldAndCmd = at('SELECT * FROM t WHERE a|')
  const mixed = completionsAt(fieldAndCmd.text, fieldAndCmd.cursor, { files: FILES, columns: COLUMNS })
  assert.ok(mixed?.items.some((item) => item.label === 'amount' && item.detail === '列'), JSON.stringify(mixed?.items))
  assert.ok(mixed?.items.some((item) => item.label === 'AND' && item.detail === 'SQL'), JSON.stringify(mixed?.items))
  // Does not pollute column/command results with unrelated files just because `.parquet` contains `a`.
  assert.equal(mixed?.items.some((item) => item.label === 'data/sales.parquet'), false, JSON.stringify(mixed?.items))

  // Underscore followed by a letter matches underscore-prefixed fields; underscore alone does not.
  const under = at('SELECT _i| FROM t')
  assert.deepEqual(completionsAt(under.text, under.cursor, { files: FILES, columns: COLUMNS })?.items.map((item) => item.label), ['_internal'])

  // Unicode / Chinese column names match once a Chinese character is typed.
  const cjk = at('SELECT 地| FROM t')
  assert.deepEqual(completionsAt(cjk.text, cjk.cursor, { files: FILES, columns: COLUMNS })?.items.map((item) => item.label), ['地区'])
})

test('matches qualified columns after a table dot only once a letter is typed after the dot', () => {
  const afterDotEmpty = at('SELECT t.|')
  assert.equal(completionsAt(afterDotEmpty.text, afterDotEmpty.cursor, { files: FILES, columns: COLUMNS }), null)

  const afterDotLetter = at('SELECT t.am|')
  const answer = completionsAt(afterDotLetter.text, afterDotLetter.cursor, { files: FILES, columns: COLUMNS })
  assert.deepEqual(answer?.items.map((item) => item.label), ['amount'])
  assert.equal(applyCompletion(afterDotLetter.text, answer!, answer!.items[0]), 'SELECT t.amount')
  // SQL keywords are never offered after a table dot.
  const afterDotS = at('SELECT t.s|')
  assert.equal(completionsAt(afterDotS.text, afterDotS.cursor, { files: FILES, columns: COLUMNS }), null)
})

test('offers data files after a reader call or FROM once a letter is typed, including quoted paths with spaces', () => {
  const { text, cursor } = at("SELECT * FROM read_parquet('data/sa|')")
  const answer = completionsAt(text, cursor, { files: FILES, columns: COLUMNS })
  assert.deepEqual(answer?.items.map((item) => item.insert), ['data/sales.parquet'])
  assert.equal(answer?.start, cursor - 'data/sa'.length)
  assert.equal(answer?.end, cursor)

  const byName = at("SELECT * FROM read_parquet('sa|')")
  assert.deepEqual(
    completionsAt(byName.text, byName.cursor, { files: FILES, columns: COLUMNS })?.items.map((item) => item.insert),
    ['data/sales.parquet', 'data/old/sales.parquet', 'my folder/sales_2026.parquet']
  )

  const withSpace = at("SELECT * FROM read_parquet('my folder/sa|')")
  assert.deepEqual(
    completionsAt(withSpace.text, withSpace.cursor, { files: FILES, columns: COLUMNS })?.items.map((item) => item.insert),
    ['my folder/sales_2026.parquet']
  )

  const unquotedReader = at('SELECT * FROM read_csv(exports/re|)')
  assert.deepEqual(
    completionsAt(unquotedReader.text, unquotedReader.cursor, { files: FILES, columns: COLUMNS })?.items.map((item) => item.insert),
    ['exports/report.csv']
  )

  // Typing a reader function name after FROM still offers SQL readers alongside matching files.
  const fromReader = at('SELECT * FROM read_|')
  const fromAnswer = completionsAt(fromReader.text, fromReader.cursor, { files: FILES, columns: COLUMNS })
  assert.ok(fromAnswer?.items.some((item) => item.label === 'read_parquet'), JSON.stringify(fromAnswer?.items))
})

test('suppresses completions inside comments, non-path string literals, middle of words, and exact matches', () => {
  const comment = at('-- notes about sa|')
  assert.equal(completionsAt(comment.text, comment.cursor, { files: FILES, columns: COLUMNS }), null)

  const blockComment = at('/* select na| */')
  assert.equal(completionsAt(blockComment.text, blockComment.cursor, { files: FILES, columns: COLUMNS }), null)

  const dataLiteral = at("SELECT * FROM t WHERE status = 'sa|'")
  assert.equal(completionsAt(dataLiteral.text, dataLiteral.cursor, { files: FILES, columns: COLUMNS }), null)

  const midWord = at('SELECT na|me FROM t')
  assert.equal(completionsAt(midWord.text, midWord.cursor, { files: FILES, columns: COLUMNS }), null)

  const exactKeyword = at('SELECT|')
  assert.equal(completionsAt(exactKeyword.text, exactKeyword.cursor, { files: FILES, columns: COLUMNS }), null)

  const exactColumn = at('SELECT amount| FROM t')
  assert.equal(completionsAt(exactColumn.text, exactColumn.cursor, { files: FILES, columns: COLUMNS }), null)

  const exactColumnCaseInsensitive = at('SELECT AMOUNT| FROM t')
  assert.equal(completionsAt(exactColumnCaseInsensitive.text, exactColumnCaseInsensitive.cursor, { files: FILES, columns: COLUMNS }), null)
})

test('supports explicit Ctrl+Space invocation on empty prefixes and localizes detail labels for zh and en', () => {
  const afterWhere = at('SELECT * FROM t WHERE |')
  const explicit = completionsAt(afterWhere.text, afterWhere.cursor, { files: FILES, columns: COLUMNS, locale: 'en' }, { explicit: true })
  assert.ok(explicit?.items.some((item) => item.label === 'amount' && item.detail === 'Column'), JSON.stringify(explicit?.items))
  assert.ok(explicit?.items.some((item) => item.label === 'SELECT' && item.detail === 'SQL'), JSON.stringify(explicit?.items))

  const quotedEmpty = at("SELECT * FROM read_parquet('|')")
  const explicitFile = completionsAt(quotedEmpty.text, quotedEmpty.cursor, { files: FILES, columns: COLUMNS, locale: 'en' }, { explicit: true })
  assert.ok(explicitFile?.items.some((item) => item.label === 'data/sales.parquet' && item.detail === 'Data file'))

  const zhFile = completionsAt(quotedEmpty.text, quotedEmpty.cursor, { files: FILES, columns: COLUMNS, locale: 'zh' }, { explicit: true })
  assert.ok(zhFile?.items.some((item) => item.label === 'data/sales.parquet' && item.detail === '数据文件'))
})

test('applying a completion replaces only the word the cursor is in', () => {
  const { text, cursor } = at("SELECT * FROM read_parquet('data/sa|')")
  const answer = completionsAt(text, cursor, { files: FILES, columns: COLUMNS })!
  assert.equal(applyCompletion(text, answer, answer.items[0]), "SELECT * FROM read_parquet('data/sales.parquet')")
  const word = at('SELECT na| FROM t')
  const pick = completionsAt(word.text, word.cursor, { files: FILES, columns: COLUMNS })!
  assert.equal(applyCompletion(word.text, pick, pick.items[0]), 'SELECT name FROM t')
})
