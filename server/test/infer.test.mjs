import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Infer } from '../infer.mjs'
import { typeText } from '../render.mjs'
import { project, SHOP } from './helpers.mjs'

/** The type given to `x` in a function with this body. */
function typeOf(body, params = 'v: Vec<Line>') {
  const { ws, file } = project(`${SHOP}\nfn probe<T>(${params}) {\n${body}\n    let done = 1u64‸\n}\n`)
  const infer = new Infer(ws, file)
  return typeText(infer.binders(file.decls.find(d => d.name === 'probe')).values().find(l => l.name === 'x')?.type)
}

const cases = {
  'let x = 3u64': 'u64',
  'let x = "a"': 'str',
  'let x = "a".trim()': 'str',
  'let x = v.len() == 0': 'bool',
  'let x = v.get_view(0)': 'Option<view Line>',
  'let x = v[0].total(3)': 'u64',
  'let x = v[0]': 'Line',
  'let x = Line { sku: "a" }': 'Line',
  'let x = Status.Paid(3)': 'Status',
  'let x = load(1)?': 'shop.Line',
  'let x = try load(1)': 'Result<shop.Line, shop.TooMany>',
  'let x = v.map { l => l.qty }': 'Vec<u64>',
  'let x = if true { 1u8 } else { 2 }': 'u8',
  'let x = [1u64, 2]': 'Vec<u64>',
  'let x = (1u64, "a")': '(u64, str)',
  'for x in v { let y = x }': 'Line',
  'if v.get_view(0) is .Some(x) { let y = x }': 'view Line',
  'let x = match Status.Open { .Paid(at) => at, _ => 0 }': 'u64',
}
for (const [body, want] of Object.entries(cases)) test(body, () => assert.equal(typeOf(body), want))

test('`?` handles a failure and leaves the Option alone', () => {
  const { ws, file } = project(`namespace a\nstruct E { n: u64 }\nfn find() -> Option<u64> fails { E } { .None }\nfn f() -> Option<u64> fails { E } {\n    let x = find()?\n    let y = x ?? 1\n    x\n}\n`)
  const all = [...new Infer(ws, file).binders(file.decls.find(d => d.name === 'f')).values()]
  assert.deepEqual(all.map(l => typeText(l.type)), ['Option<u64>', 'u64'])
})

test('an unknown call has no type rather than a guess', () => assert.equal(typeOf('let x = nothing(1)'), '_'))
