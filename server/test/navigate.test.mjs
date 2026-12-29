import assert from 'node:assert/strict'
import { test } from 'node:test'
import { inlayHints } from '../hints.mjs'
import { identifiers } from '../lexer.mjs'
import * as nav from '../navigate.mjs'
import { keyOf, symbolAt } from '../resolve.mjs'
import { applyEdits } from '../text.mjs'
import { project, SHOP } from './helpers.mjs'

async function renamed(files, to) {
  const { ws, file, offset } = project(files)
  const sym = symbolAt(ws, file, offset)
  const { edits, error } = await nav.rename(ws, file, sym, to, await nav.references(ws, file, sym))
  if (error) return error
  return Object.fromEntries([...edits].map(([p, e]) => [p.slice(3), applyEdits(ws.files.get(p).text, e)]))
}

test('hover on a local, a field and a function', () => {
  const at = body => {
    const { ws, file, offset } = project(`${SHOP}\nfn f(line: Line) {\n    ${body}\n}`)
    return nav.hover(ws, file, offset)?.contents.value
  }
  assert.match(at('let tot‸al = line.total(2)'), /let total: u64/)
  assert.match(at('li‸ne.qty'), /line: Line/)
  assert.match(at('line.q‸ty'), /pub qty: u64 = 1[^]*Field of `shop\.Line`/)
  assert.match(at('line.tot‸al(2)'), /fn shop\.Line\.total/)
  assert.match(at('"${line.s‸ku}"'), /sku: str/)
  assert.equal(at('"li‸ne"'), undefined)
})

test('definition of a field through inference', () => {
  const { ws, file, offset } = project(`${SHOP}\nfn f(v: Vec<Line>) {\n    let first = v[0]\n    first.sk‸u\n}`)
  const [d] = nav.definition(ws, file, symbolAt(ws, file, offset))
  assert.equal(file.text.slice(d.s, d.e), 'sku')
  assert.equal(file.text.lastIndexOf('pub ', d.s), d.s - 4)
})

test('a library name leads to its line in the signature list', () => {
  const { ws, file, offset } = project('namespace a\nfn f(v: Vec<u64>) { v.pu‸sh(1) }')
  const [d] = nav.definition(ws, file, symbolAt(ws, file, offset))
  assert.match(d.sig, /std\.sig$/)
  assert.equal(d.line, 3)
})

test('type definition looks inside containers', () => {
  const { ws, file, offset } = project(`${SHOP}\nfn f(li‸nes: Vec<Line>) {}`)
  const [d] = nav.typeDefinition(ws, file, offset)
  assert.equal(file.text.slice(d.s, d.e), 'Line')
})

test('implementations of a trait function', () => {
  const { ws, file, offset } = project('namespace a\ntrait Area { fn ar‸ea(x: Self) -> u64; }\nstruct Sq { s: u64 }\nimpl Area for Sq { fn area(x: Sq) -> u64 { x.s } }')
  assert.equal(nav.implementations(ws, file, offset).length, 1)
})

test('uses found together are those found one by one', async () => {
  const user = n => `namespace shop.u${n}

struct Box { qty: u64, line: shop.Line }

fn Box.total(b: Box, qty: u64) -> u64 { b.qty * qty + b.line.total(price: qty) }

fn sum(lines: Vec<shop.Line>, qty: u64) -> u64 {
    let mut total = 0u64
    for line in lines { total += line.total(qty) }
    let line = { let qty = total; shop.Line { sku: "$qty of \${qty + total}", qty } }
    let boxes = lines.map { line => Box { qty: line.qty, line } }
    if boxes.get(0) is .Some(b) { total = b.total(b.qty) } else { let total = line.qty; sum(lines, total) }
    match shop.Status.Paid { at: total } { .Paid(at) => at + qty, .Refunded(at, _) => { let qty = at; qty }, _ => total }
}
`
  const { ws } = project({ 'shop.blood': SHOP, ...Object.fromEntries([1, 2, 3, 4].map(n => [`u${n}.blood`, user(n)])) })
  const files = [...ws.files.values()]
  const names = files.flatMap(f => [...identifiers(f.all)].map(t => ({ f, t, sym: symbolAt(ws, f, t.s + 1) })))
  let looked = 0
  for (const { f, t, sym } of names) {
    const key = sym && keyOf(sym, f)
    if (!key || (sym.kind === 'local' && looked % 2)) continue
    const same = names.filter(n => n.t.t === t.t && n.sym && keyOf(n.sym, n.f) === key && (!nav.inOneFile(sym) || n.f === f))
    const want = same.map(n => `${n.f.path}:${n.t.s}`).sort()
    // The `qty` of `Line { qty }` is the field, and beside that the local.
    const places = found => found.sure.filter(r => !r.shorthand).map(r => `${r.path}:${r.s}`).sort()
    assert.deepEqual(places(await nav.references(ws, f, sym)), want, `${t.t} at ${f.path}:${t.s}`)
    assert.deepEqual(places(nav.referencesIn(ws, f, sym)), want.filter(w => w.startsWith(`${f.path}:`)))
    looked++
  }
  assert.ok(looked >= 200, `${looked} names`)
})

test('a search that others interrupt answers for the text as it is then', async () => {
  const body = 'fn f(l: shop.Line) -> u64 { l.total(1) }\n'
  const files = Object.fromEntries(Array.from({ length: 60 }, (_, n) => [`u${n}.blood`, `namespace u${n}\n${body.repeat(40)}`]))
  const { ws, file, offset } = project({ 'shop.blood': SHOP.replace('Line.total', 'Line.to‸tal'), ...files })
  const sym = symbolAt(ws, file, offset)
  const search = nav.references(ws, file, sym)
  setImmediate(() => ws.set('/p/u0.blood', `namespace u0\n\n${body}`, true))
  const found = await search
  assert.deepEqual(found.sure.filter(r => r.path === '/p/u0.blood').map(r => r.s), [`namespace u0\n\n${body}`.indexOf('total')])
  assert.equal(found.sure.length, 59 * 40 + 2)
  assert.match((await nav.rename(ws, file, sym, 'sum', found)).error, /changed meanwhile/)
  const cut = await nav.references(ws, file, sym, { until: performance.now() })
  assert.ok(cut.gaveUp && cut.sure.length < found.sure.length)
  assert.match((await nav.rename(ws, file, sym, 'sum', cut)).error, /takes too long/)
})

test('rename a local, shadowing and strings included', async () => {
  const out = await renamed('namespace a\nfn f(n: u64) -> str {\n    let co‸unt = n\n    let g = { count => count }\n    "$count ${count + 1} count"\n}\n', 'total')
  assert.equal(out['main.blood'], 'namespace a\nfn f(n: u64) -> str {\n    let total = n\n    let g = { count => count }\n    "$total ${total + 1} count"\n}\n')
})

test('rename a field across files spells out shorthands', async () => {
  const out = await renamed({
    'a.blood': 'namespace a\npub struct P { na‸me: str, age: u64 }\n',
    'b.blood': 'namespace b\nfn f(name: str) -> str {\n    let p = a.P { name, age: 1 }\n    let q = other(name)\n    p.name\n}\n',
  }, 'title')
  assert.equal(out['a.blood'], 'namespace a\npub struct P { title: str, age: u64 }\n')
  assert.equal(out['b.blood'], 'namespace b\nfn f(name: str) -> str {\n    let p = a.P { title: name, age: 1 }\n    let q = other(name)\n    p.title\n}\n')
})

test('renaming a field leaves a local of that name at the start of a body alone', async () => {
  const source = 'namespace a\npub struct P { cou‸nt: u64 }\nfn log(n: u64) {}\npub fn f() -> P {\n    let count = 3u64\n    log(count)\n    count.to_string()\n    P { count: 1 }\n}\n'
  assert.equal((await renamed(source, 'total'))['main.blood'], source.replace('cou‸nt', 'total').replace('{ count: 1', '{ total: 1'))
})

test('rename refuses what it cannot place', async () => {
  assert.match(await renamed('namespace a\nstruct P { na‸me: str }\nfn f(x: Unknown) { x.name }\n', 'title'), /Cannot rename safely/)
  assert.match(await renamed('namespace a\nfn f(v: Vec<u64>) { v.pu‸sh(1) }\n', 'add'), /standard library/)
  assert.match(await renamed('namespace a\nfn f‸() {}\n', 'let'), /not a valid name/)
})

test('inlay hints skip what the code already says', () => {
  const { ws, file } = project(`${SHOP}\nfn go(count: u64, loud: bool, n: u64) {}\nfn f(v: Vec<Line>) {\n    let a = v.len()\n    let b = "x"\n    let c: u64 = 1\n    let d = Line { sku: "a" }\n    go(3, true, 4)\n}`)
  const hints = inlayHints(ws, file, 0, file.text.length, { types: true, arguments: true })
  assert.deepEqual(hints.map(h => h.label), [': u64', 'count:', 'loud:'])
})
