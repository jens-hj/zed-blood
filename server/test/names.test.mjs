import assert from 'node:assert/strict'
import { test } from 'node:test'
import { complete } from '../complete.mjs'
import { definition } from '../navigate.mjs'
import { namespacesOf, symbolAt } from '../resolve.mjs'
import { parse } from '../syntax.mjs'
import { project } from './helpers.mjs'

const full = text => parse(text).decls.map(d => d.q)

test('a declaration has the full name the compiler gives it', () => {
  assert.deepEqual(full('namespace shop\nstruct Line {}\nfn Line.total() {}\nfn go() {}'), ['shop.Line', 'shop.Line.total', 'shop.go'])
  assert.deepEqual(full('namespace std\nfn std.text.trim() {}\nstruct std.sync.Mutex {}\nfn std.sync.Mutex.lock() {}'), ['std.text.trim', 'std.sync.Mutex', 'std.sync.Mutex.lock'])
  assert.deepEqual(full('namespace shop\nfn thing.get() {}\nstruct thing {}'), ['shop.thing.get', 'shop.thing'], 'a type of the namespace, also below')
  assert.deepEqual(full('namespace shop\nfn other.get() {}'), ['other.get'])
  assert.deepEqual(full('namespace std\nservice std.r#test.Asserts { fn check(ok: bool); }'), ['std.test.Asserts.check', 'std.test.Asserts'])
  assert.deepEqual(full('namespace app.r#test\nfn r#match() {}'), ['app.test.match'])
})

test('a full name is found from everywhere', () => {
  const { ws, file, offset } = project({
    'text.blood': 'namespace std\npub fn std.text.shout(s: str) -> str { s }\n',
    'app.blood': 'namespace app\nfn f() { std.te‸xt.shout("a") }\n',
  })
  assert.equal(ws.resolve('std.text.shout', 'app')?.owner, 'std.text')
  assert.ok(ws.isNamespace('std.text'))
  assert.ok(!ws.isNamespace('std.std'))
  assert.deepEqual(definition(ws, file, symbolAt(ws, file, offset)).map(d => d.path), ['/p/text.blood'])
})

const TREE = {
  'parent.blood': 'namespace p\npub fn who() -> u8 { 1 }\npub struct Par { n: u8 }\npub trait Tr { fn go(x: Self) -> u8; }\n',
  'sib.blood': 'namespace p.sib\npub fn who() -> u8 { 1 }\n',
  'child.blood': 'namespace p.b.kid\npub fn low() -> u8 { 1 }\n',
  'root.blood': 'namespace other\npub fn far() -> u8 { 1 }\n',
}

test('a name means something of its own namespace, a full path or the prelude', () => {
  const { ws } = project({ ...TREE, 'b.blood': 'namespace p.b\npub fn mine() -> u8 { 1 }\n' })
  const from = name => ws.resolve(name, 'p.b')?.q
  assert.equal(from('mine'), 'p.b.mine')
  assert.equal(from('kid.low'), 'p.b.kid.low', 'a path may start in the own namespace')
  assert.equal(from('p.who'), 'p.who')
  assert.equal(from('Vec'), 'std.Vec')
  for (const name of ['who', 'Par', 'sib.who', 'b.mine', 'p.b.who']) assert.equal(from(name), undefined, name)
  assert.deepEqual(namespacesOf(ws, 'sib', 'p.b'), [])
  assert.deepEqual(namespacesOf(ws, 'kid', 'p.b'), ['p.b.kid'])
})

test('a library signature may name what its parents hold', () => {
  const { ws } = project('namespace app\n')
  const lib = { std: true, ns: '', owner: 'std.Vec' }
  assert.equal(ws.resolveFrom('Option', lib)?.q, 'std.Option')
  assert.equal(ws.resolveFrom('sys.Stdio', lib)?.q, 'std.sys.Stdio')
})

const offered = (body, extra = '') => {
  const { ws, file, offset } = project({ ...TREE, 'b.blood': `namespace p.b\n${extra}\npub fn mine() -> u8 { 1 }\nfn probe(n: u8) {\n    ${body}\n}\n` })
  return complete(ws, file, offset, true).items.map(i => i.edit)
}

test('names of a parent namespace are offered by their full path', () => {
  const items = offered('wh‸')
  assert.ok(items.includes('p.who()') && items.includes('p.sib.who()'), items)
  assert.ok(!items.includes('who()'), items)
  const types = offered('let x: Pa‸')
  assert.ok(types.includes('p.Par') && !types.includes('Par'), types)
  assert.ok(offered('m‸').includes('mine()'))
  assert.ok(offered('lo‸').includes('kid.low()'))
})

test('a local hides what starts with its name', () => {
  const items = offered('let mine = 1\n    let kid = 2\n    let p = 3\n    mi‸')
  assert.ok(items.includes('mine') && items.includes('p.b.mine()') === false, items)
  assert.ok(offered('let kid = 2\n    lo‸').includes('p.b.kid.low()'))
})

test('a path that starts with a reserved word is escaped', () => {
  const items = offered('re‸', 'pub fn r#return() {}\n')
  assert.ok(items.includes('r#return()') && items.includes('return'), items)
})

test('what a derive writes belongs to its struct, whatever the name', () => {
  const { ws } = project('namespace app\n@derive(sql.Table)\nstruct order { id: i64 }\n')
  assert.equal(ws.resolve('order.find', 'app')?.q, 'app.order.find')
})

test('the functions of a layer that takes parameters and needs services', () => {
  const read = head => parse(`namespace a\n${head} {\n    fn go() {}\n}\nfn after() {}\n`).decls
  for (const [head, services] of Object.entries({
    'layer L: S': ['S'],
    'layer L: S needs { F } fails { E }': ['S'],
    'pub layer S.L(m: T, n: u64): S, b.R needs { F, G }': ['S', 'b.R'],
  })) {
    const decls = read(head)
    assert.deepEqual(decls.map(d => d.short), ['go', 'L', 'after'], head)
    assert.deepEqual(decls[1].services, services, head)
    assert.equal(decls[0].parent, decls[1])
  }
})
