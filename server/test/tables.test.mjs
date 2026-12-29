import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'
import { Workspace } from '../workspace.mjs'
import { here, project, SHOP } from './helpers.mjs'

const FILES = {
  '/p/shop.blood': SHOP,
  '/p/thing.blood': 'namespace shop\n\npub struct thing { n: u64 }\npub trait Area { fn area(x: Self) -> u64; }\nimpl Area for Line { fn area(l: Line) -> u64 { l.qty } }\n',
  '/p/more.blood': 'namespace shop\n\npub fn thing.get(t: thing) -> u64 { t.n }\npub service thing.Store { fn put(n: u64) fails { TooMany }; }\npub fn std.text.shout(s: str) -> str { s }\npub struct Line {}\n',
  '/p/ui/page.blood': 'namespace shop.ui.page\n\n@derive(sql.Table)\npub struct row { id: i64 }\npub enum Kind { Leaf, Node }\npub fn show(l: shop.Line) fails { shop.TooMany, Lost } {}\npub struct Lost {}\n',
  '/p/std.blood': 'namespace std\n\npub enum Option<T> { None, Some { value: T } }\npub fn std.Vec.push<T>(mut v: std.Vec<T>, move x: T) {}\nnamespace r#test\nfn r#match() {}\n',
}

/** Everything the lookups say, in an order of its own. */
function contents(ws) {
  const t = ws.tables()
  const id = d => d && `${d.kind} ${d.q} ${d.file ?? 'library'}:${d.s}`
  const lists = map => Object.fromEntries([...map].map(([k, list]) => [k, list.map(id).sort()]).sort())
  for (const [q, d] of t.byQ) assert.ok(!d.std || t.all.get(q).every(x => x.std), `${q} comes from the source`)
  return {
    names: [...t.byQ.keys()].sort(), byOwner: lists(t.byOwner), byShort: lists(t.byShort), impls: lists(t.implsOf),
    children: Object.fromEntries([...t.children].map(([k, kids]) => [k, [...kids].map(([name, d]) => {
      assert.equal(d ?? undefined, t.byQ.get(k ? `${k}.${name}` : name), `${k} ${name}`)
      return name + (d ? '' : '/')
    }).sort()]).sort()),
    enums: t.enums.map(d => d.q).sort(), failures: [...t.failures].sort(),
  }
}

test('an index kept up to date is the one a fresh start would build', () => {
  const build = files => {
    const ws = new Workspace()
    ws.loadLibrary(path.join(here, 'fixture/share/skill'))
    for (const [p, text] of files) ws.set(p, text, false)
    return ws
  }
  let seed = 7
  const random = n => (seed = (seed * 48271) % 2147483647) % n
  const now = new Map(Object.entries(FILES))
  const ws = build(now)
  const names = [...now.keys()]
  for (let n = 0; n < 400; n++) {
    const p = names[random(names.length)]
    const text = FILES[p]
    const next = [
      () => text.slice(0, random(text.length)),
      () => text.replace(/namespace [\w.]+/, `namespace zz.y${random(3)}`),
      () => text.slice(random(text.length)),
      () => text.replace(/\n(?=pub )/, `\npub struct extra${random(2)} {}\npub fn thing.more${random(3)}() {}\n`),
      () => null,
      () => text,
    ][random(6)]()
    if (next === null) now.delete(p), ws.remove(p)
    else now.set(p, next), ws.set(p, next, false)
    assert.deepEqual(contents(ws), contents(build(now)), `after edit ${n}, of ${p}`)
  }
})

test('a dotted name follows the type it belongs to, wherever that stands', () => {
  const { ws } = project({ 'a.blood': 'namespace shop\nfn thing.get() {}\n', 'b.blood': 'namespace shop\n' })
  const q = () => ws.tables().byShort.get('get').find(d => !d.std).q
  assert.equal(q(), 'thing.get')
  ws.set('/p/b.blood', 'namespace shop\nstruct thing {}\n', true)
  assert.equal(q(), 'shop.thing.get')
  assert.equal(ws.resolve('thing.get', 'shop')?.short, 'get')
  assert.ok(!ws.isNamespace('thing'))
  ws.set('/p/b.blood', 'namespace shop\nstruct Thing {}\n', true)
  assert.equal(q(), 'thing.get')
})

test('a type that comes later is known to the impls that name it', () => {
  const { ws } = project({ 'a.blood': 'namespace shop\ntrait Area { fn area(x: Self) -> u64; }\nimpl Area for Sq { fn area(x: Sq) -> u64 { 1 } }\n', 'b.blood': 'namespace shop\n' })
  const methods = () => ws.methods({ p: 'shop.Sq', a: [] }).map(m => m.short)
  assert.deepEqual(methods(), [])
  ws.set('/p/b.blood', 'namespace shop\nstruct Sq {}\n', true)
  assert.deepEqual(methods(), ['area'])
})

test('a look at other texts leaves no trace', () => {
  const { ws } = project(FILES)
  const before = contents(ws)
  assert.throws(() => ws.imagine(new Map([['/p//p/shop.blood', 'namespace other\n']]), () => {
    assert.ok(!ws.tables().byQ.has('shop.load'))
    throw new Error('halfway')
  }), /halfway/)
  assert.deepEqual(contents(ws), before)
})
