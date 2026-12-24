// Runs src/engine/lexer.ts in Node with `orca plugin test`.
import { assert, test } from 'orca/testing'
import { lex } from './lexer'

const shape = (sql: string) => lex(sql).map((t) => [t.kind, t.text])

test('splits words, numbers and punctuation and records offsets', () => {
  const tokens = lex('SELECT 1.5;')
  assert.deepEqual(tokens.map((t) => [t.kind, t.text]), [
    ['word', 'SELECT'],
    ['number', '1.5'],
    ['punct', ';']
  ])
  assert.equal(tokens[0].upper, 'SELECT')
  assert.equal(tokens[1].start, 7)
  assert.equal(tokens[1].end, 10)
})

test('skips line comments and nested block comments', () => {
  assert.deepEqual(shape('SELECT 1 -- a ; b\n/* c /* d ; */ e */ , 2'), [
    ['word', 'SELECT'],
    ['number', '1'],
    ['punct', ','],
    ['number', '2']
  ])
})

test('reads strings with doubled quotes and quoted identifiers with doubled double quotes', () => {
  assert.deepEqual(shape("SELECT 'it''s;', \"a\"\"b\", 'x' FROM t"), [
    ['word', 'SELECT'],
    ['string', "'it''s;'"],
    ['punct', ','],
    ['quoted', '"a""b"'],
    ['punct', ','],
    ['string', "'x'"],
    ['word', 'FROM'],
    ['word', 't']
  ])
})

test('reads escape strings, dollar-quoted strings and parameters', () => {
  assert.deepEqual(shape("SELECT E'it\\'s;', $$a ; b$$, $tag$x ; y$tag$, $1, :name"), [
    ['word', 'SELECT'],
    ['string', "E'it\\'s;'"],
    ['punct', ','],
    ['dollar', '$$a ; b$$'],
    ['punct', ','],
    ['dollar', '$tag$x ; y$tag$'],
    ['punct', ','],
    ['param', '$1'],
    ['punct', ','],
    ['param', ':name']
  ])
})

test('keeps an unterminated string open to the end instead of losing the rest', () => {
  const tokens = lex("SELECT 'abc")
  assert.equal(tokens.length, 2)
  assert.equal(tokens[1].kind, 'string')
  assert.equal(tokens[1].text, "'abc")
})

test('returns no tokens for blank or comment-only input', () => {
  assert.deepEqual(lex('   \n-- nothing\n/* still nothing */'), [])
})
