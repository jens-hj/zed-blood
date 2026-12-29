import assert from 'node:assert/strict'
import { test } from 'node:test'
import { definition } from '../navigate.mjs'
import { symbolAt } from '../resolve.mjs'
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

test('what a derive writes belongs to its struct, whatever the name', () => {
  const { ws } = project('namespace app\n@derive(sql.Table)\nstruct order { id: i64 }\n')
  assert.equal(ws.resolve('order.find', 'app')?.q, 'app.order.find')
})
