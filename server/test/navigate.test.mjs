import assert from 'node:assert/strict'
import { test } from 'node:test'
import { inlayHints } from '../hints.mjs'
import * as nav from '../navigate.mjs'
import { symbolAt } from '../resolve.mjs'
import { applyEdits } from '../text.mjs'
import { project, SHOP } from './helpers.mjs'

function renamed(files, to) {
  const { ws, file, offset } = project(files)
  const sym = symbolAt(ws, file, offset)
  const { edits, error } = nav.rename(ws, file, sym, to, nav.references(ws, file, sym))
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

test('rename a local, shadowing and strings included', () => {
  const out = renamed('namespace a\nfn f(n: u64) -> str {\n    let co‸unt = n\n    let g = { count => count }\n    "$count ${count + 1} count"\n}\n', 'total')
  assert.equal(out['main.blood'], 'namespace a\nfn f(n: u64) -> str {\n    let total = n\n    let g = { count => count }\n    "$total ${total + 1} count"\n}\n')
})

test('rename a field across files spells out shorthands', () => {
  const out = renamed({
    'a.blood': 'namespace a\npub struct P { na‸me: str, age: u64 }\n',
    'b.blood': 'namespace b\nfn f(name: str) -> str {\n    let p = a.P { name, age: 1 }\n    let q = other(name)\n    p.name\n}\n',
  }, 'title')
  assert.equal(out['a.blood'], 'namespace a\npub struct P { title: str, age: u64 }\n')
  assert.equal(out['b.blood'], 'namespace b\nfn f(name: str) -> str {\n    let p = a.P { title: name, age: 1 }\n    let q = other(name)\n    p.title\n}\n')
})

test('renaming a field leaves a local of that name at the start of a body alone', () => {
  const source = 'namespace a\npub struct P { cou‸nt: u64 }\nfn log(n: u64) {}\npub fn f() -> P {\n    let count = 3u64\n    log(count)\n    count.to_string()\n    P { count: 1 }\n}\n'
  assert.equal(renamed(source, 'total')['main.blood'], source.replace('cou‸nt', 'total').replace('{ count: 1', '{ total: 1'))
})

test('rename refuses what it cannot place', () => {
  assert.match(renamed('namespace a\nstruct P { na‸me: str }\nfn f(x: Unknown) { x.name }\n', 'title'), /Cannot rename safely/)
  assert.match(renamed('namespace a\nfn f(v: Vec<u64>) { v.pu‸sh(1) }\n', 'add'), /standard library/)
  assert.match(renamed('namespace a\nfn f‸() {}\n', 'let'), /not a valid name/)
})

test('inlay hints skip what the code already says', () => {
  const { ws, file } = project(`${SHOP}\nfn go(count: u64, loud: bool, n: u64) {}\nfn f(v: Vec<Line>) {\n    let a = v.len()\n    let b = "x"\n    let c: u64 = 1\n    let d = Line { sku: "a" }\n    go(3, true, 4)\n}`)
  const hints = inlayHints(ws, file, 0, file.text.length, { types: true, arguments: true })
  assert.deepEqual(hints.map(h => h.label), [': u64', 'count:', 'loud:'])
})
