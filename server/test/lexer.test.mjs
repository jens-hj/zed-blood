import assert from 'node:assert/strict'
import fs from 'node:fs'
import { test } from 'node:test'
import { code, lex, skip } from '../lexer.mjs'
import { parse, parseType } from '../syntax.mjs'

const texts = tokens => tokens.map(t => (t.sub?.length ? [t.t, texts(t.sub)] : t.t))

test('holes end where their brace closes, whatever stands inside', () => {
  const cases = {
    '"${a "b" }" c': [['"${a "b" }"', ['a', '"b"']], 'c'],
    '"${ {a:{}} }" y': [['"${ {a:{}} }"', ['{', 'a', ':', '{', '}', '}']], 'y'],
    '"${"}"}" z': [['"${"}"}"', ['"}"']], 'z'],
    '"${\'}\'}" q': [['"${\'}\'}"', ["'}'"]], 'q'],
    '"${r"}"}" w': [['"${r"}"}"', ['r"}"']], 'w'],
    '"a ${ "b ${c}" } $d" x': [['"a ${ "b ${c}" } $d"', [['"b ${c}"', ['c']], 'd']], 'x'],
    '"${a': [['"${a', ['a']]],
  }
  for (const [source, want] of Object.entries(cases)) assert.deepEqual(texts(lex(source)), want)
})

test('a bracket knows its partner', () => {
  const ts = code(lex('f(a, [b, { c }], d) { // {\n } ] ('))
  const after = i => ts.slice(skip(ts, i)).map(t => t.t).join(' ')
  assert.equal(after(1), '{ } ] (')
  assert.equal(after(4), ', d ) { } ] (')
  assert.equal(after(7), '] , d ) { } ] (')
  assert.equal(after(14), '] (')
  assert.equal(skip(ts, ts.length - 1), ts.length)
  assert.equal(skip(ts, 1, 5), 5)
})

test('time grows with the text, not with its nesting', () => {
  const n = 20_000
  const nested = (open, close = '') => open.repeat(n) + 'x' + close.repeat(n)
  const sources = {
    holes: nested('"${'), brackets: nested('[', ']'), parens: nested('(', ')'), open: nested('('), blocks: `fn f() { ${nested('{ ', ' }')} }`,
    types: `fn f(a: ${nested('Vec<', '>')}) {}`, half: `fn f(a: ${nested('Vec<')}`, arrows: `type F = ${nested('u64 -> ')}`, slices: `const A: ${nested('[', ']')} = 1`,
    pipes: `type F = ${nested('| ')}`, traits: nested('trait T { ', '}'), impls: nested('impl A for B { ', '}'), params: nested('fn f(a: '), fails: nested('fn f() fails { '),
    generics: `fn f${nested('<T: ', '>')}() {}`, enums: nested('enum E { A(', ')}'), strings: nested('"'), attributes: nested('@a('),
  }
  for (const [name, source] of Object.entries(sources)) {
    // Processor time, and the best of three: other work on the machine is not the parser's.
    const took = Math.min(...[1, 2, 3].map(() => {
      const began = process.cpuUsage()
      parse(source)
      const { user, system } = process.cpuUsage(began)
      return (user + system) / 1000
    }))
    assert.ok(took < 100, `${name}: ${Math.round(took)} ms`)
  }
})

test('a type nested past all reason is unknown, a deep one is not', () => {
  const type = n => parseType(code(lex('Vec<'.repeat(n) + 'u64' + '>'.repeat(n))), 0)
  assert.deepEqual(type(2).type, { p: 'Vec', a: [{ p: 'Vec', a: [{ p: 'u64', a: [] }] }] })
  let t = type(30).type
  while (t.a.length) t = t.a[0]
  assert.equal(t.p, 'u64')
  assert.equal(type(500).i, 1501)
})
