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

test('what is in scope is the same for many places at once', () => {
  const { ws, file } = project(`${SHOP}
fn all(v: Vec<Line>, o: Option<u64>, mut n: u64) -> u64 {
    let a = v.map { l, i => let q = l.qty; q + i }.len()
    let a = { let a = a + n; a }
    let (x, y) = (a, "$a and \${v.map { l => l.sku }.len()}")
    let .Some(z) = o else { return x }
    if o is .Some(w) && w > z { let n = w; n } else if v.get_view(0) is .Some(l) { l.qty } else { let n = "no"; 0 }
    for i, l in v { let t = l.total(i); n += t }
    while n > 3 { let k = n; n -= k }
    let g = { p: u64 => let r = p; { q => q + r + p } }
    let has = v.get(0) is .Some(only) && only.qty > 0
    match load(z)? { Line { sku, qty } if qty > n => qty, Line { qty: other, .. } => { let sku = other; sku } }
}
`)
  const infer = new Infer(ws, file)
  const say = cx => JSON.stringify([cx.decl?.q, [...cx.locals].map(([name, l]) => [name, l.s, typeText(l.type)]).sort()])
  for (const d of [undefined, ...file.decls]) {
    const at = file.ts.flatMap(t => [t.s, t.s + 1, t.e]).filter(o => infer.declAt(o) === d)
    const together = infer.contexts(new Set(at), d)
    for (const o of at) assert.equal(say(together.get(o)), say(infer.context(o)), `at ${o}: ${file.text.slice(o - 20, o)}|${file.text.slice(o, o + 20)}`)
  }
})
