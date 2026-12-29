import assert from 'node:assert/strict'
import { test } from 'node:test'
import { codeActions } from '../actions.mjs'
import { applyEdits } from '../text.mjs'
import { project, SHOP } from './helpers.mjs'

/** Applies the first action for a diagnostic on `target`. */
function fix(source, code, message, target) {
  const { ws, file } = project(source)
  const s = file.text.lastIndexOf(target)
  const [first] = codeActions(ws, file, s, s, [{ code, message, s, e: s + target.length, raw: {} }])
  return first ? applyEdits(file.text, first.edits) : null
}
const check = (name, source, code, message, target, want) => test(name, () => assert.equal(fix(source, code, message, target), want))

check('adds a failure to a new row, after needs', 'namespace a\nstruct B { n: u64 }\nfn g() fails { B } {}\nfn f() -> u64 needs { S } {\n    g()?\n}\n', 'unhandled_failure', '`a.B` is not handled here — add `a.B` to this', 'g()?',
  'namespace a\nstruct B { n: u64 }\nfn g() fails { B } {}\nfn f() -> u64 needs { S } fails { B } {\n    g()?\n}\n')
check('adds a failure to an existing row and the `?`', 'namespace a\nstruct A {}\nstruct B {}\nfn f() fails { A } {\n    g()\n}\n', 'unhandled_failure', '`a.g` raises `a.B`, which is not handled here', 'g()',
  'namespace a\nstruct A {}\nstruct B {}\nfn f() fails { A, B } {\n    g()?\n}\n')
check('puts needs before fails', 'namespace a\nfn f() fails { E } {\n    x()\n}\n', 'service_wiring', 'this call needs `std.sys.Stdio`, which', 'x()',
  'namespace a\nfn f() needs { std.sys.Stdio } fails { E } {\n    x()\n}\n')
check('fills missing fields, using locals of the same name', `${SHOP}\nfn f(sku: str) -> Line { Line { qty: 2 } }`, 'missing_struct_field', 'missing struct field: sku', 'Line { qty: 2 }',
  `${SHOP}\nfn f(sku: str) -> Line { Line { qty: 2, sku } }`)
check('adds missing arms', `${SHOP}\nfn f(s: Status) {\n    match s {\n        .Open => {}\n    }\n}\n`, 'non_exhaustive_match', 'no arm matches `Paid`, `Refunded`; add an arm', 'match s {',
  `${SHOP}\nfn f(s: Status) {\n    match s {\n        .Open => {}\n        .Paid(at) => {}\n        .Refunded { at, reason } => {}\n    }\n}\n`)
check('qualifies a name from elsewhere', { 'u.blood': 'namespace util\npub fn half(n: u64) -> u64 { n / 2 }\n', 'main.blood': 'namespace a\nfn f() -> u64 { half(2) }‸' }, 'unbound_name', 'half is not bound', 'half(2)',
  'namespace a\nfn f() -> u64 { util.half(2) }')
check('converts instead of casting', 'namespace a\nfn f(x: u32) -> u64 { x as u64 }', 'syntax_error', 'Blood has no `as` cast operator; use `.to_u64()` instead', 'as',
  'namespace a\nfn f(x: u32) -> u64 { x.to_u64() }')
check('parenthesizes before converting', 'namespace a\nfn f(x: u64) -> u32 { x + 1 }', 'type_mismatch', 'expected `u32`, found `u64`: convert it with `.to_u32()`', 'x + 1',
  'namespace a\nfn f(x: u64) -> u32 { (x + 1).to_u32() }')
check('drops `mut` after `let`', 'namespace a\nfn f() { let mut x = 1 }', 'old_syntax', '`let mut` was removed; write `let` instead', 'mut', 'namespace a\nfn f() { let x = 1 }')

test('new lines are indented the way the file is', () => {
  const tabs = text => text.replace(/^( {4})+/gm, m => '\t'.repeat(m.length / 4))
  const match = `${SHOP}\nfn f(s: Status) {\n    match s {}\n}\n`
  const arms = fix(tabs(match), 'non_exhaustive_match', 'no arm matches `Open`, `Paid`; add an arm', 'match s {')
  assert.match(arms, /\n\tmatch s \{\n\t\t\.Open => \{\}\n[^]*\n\t\}\n/)
  const { ws, file, offset } = project('namespace a\ntrait T {\n\tfn one(x: Self) -> u64;\n}\nstruct S {}\nimpl T fo‸r S {}\n')
  const a = codeActions(ws, file, offset, offset, []).find(a => a.title.includes('missing function'))
  assert.equal(applyEdits(file.text, a.edits).split('impl')[1], ' T for S {\n\tfn one(x: Self) -> u64 {\n\t}\n}\n')
})

test('offers to annotate a let', () => {
  const { ws, file, offset } = project('namespace a\nfn f(v: Vec<u64>) {\n    let co‸unt = v.len()\n}')
  const a = codeActions(ws, file, offset, offset, []).find(a => a.title.startsWith('Annotate'))
  assert.match(applyEdits(file.text, a.edits), /let count: u64 = /)
})
test('offers the functions an impl lacks', () => {
  const { ws, file, offset } = project('namespace a\ntrait T { fn one(x: Self) -> u64; fn two(x: Self); }\nstruct S {}\nimpl T fo‸r S {\n    fn two(x: S) {}\n}\n')
  const a = codeActions(ws, file, offset, offset, []).find(a => a.title.includes('missing function'))
  assert.match(applyEdits(file.text, a.edits), /fn two\(x: S\) \{\}\n {4}fn one\(x: Self\) -> u64 \{\n {4}\}\n\}\n$/)
})

test('offers one way to add arms, not two', () => {
  const { ws, file } = project(`${SHOP}\nfn f(s: Status) {\n    match s {\n        .Open => {}\n    }\n}\n`)
  const s = file.text.lastIndexOf('match')
  const list = codeActions(ws, file, s, s, [{ code: 'non_exhaustive_match', message: 'no arm matches `Paid`, `Refunded`', s, e: s + 5, raw: {} }])
  assert.equal(list.filter(a => /arm/.test(a.title)).length, 1)
})

test('a function body has no missing fields', () => {
  for (const ret of ['Line', 'Vec<Line>', 'Line fails { TooMany }']) {
    const { ws, file, offset } = project(`${SHOP}\nfn f(q: u64) -> ${ret} {\n    ‸\n}`)
    assert.deepEqual(codeActions(ws, file, offset, offset, []), [])
  }
})
