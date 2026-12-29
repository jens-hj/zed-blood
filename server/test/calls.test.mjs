import assert from 'node:assert/strict'
import { test } from 'node:test'
import { incoming, outgoing, prepare } from '../calls.mjs'
import * as nav from '../navigate.mjs'
import { project } from './helpers.mjs'
import { open } from './session.mjs'

const CODE = `namespace a

trait Area { fn area(x: Self) -> u64; }
struct Sq { s: u64 }
impl Area for Sq { fn area(x: Sq) -> u64 { half(x.s) } }

fn half(n: u64) -> u64 { n / 2 }
fn grow(n: u64) -> u64 { if n > 9 { n } else { grow(n + half(n)) + half(1) } }
fn all(v: Vec<u64>) -> Vec<u64> { v.map(half) }
fn size(s: Sq) -> str { "\${s.area()} of \${half(2)}" }
const SIZE: u64 = half(8)

service Log { fn say(t: str); }
layer Quiet: Log { fn say(t: str) { half(1) } }
fn talk() needs { Log } { Log.say("half") }

test "halves" { assert half(4) == 2 }
prop "never more"(n: u64) { let _ = half(n) <= n }
`

/** Both directions for the function whose name starts at `target`: `{name: places}`. */
async function calls(target, code = CODE) {
  const { ws, file } = project(code)
  const d = prepare(ws, file, file.text.indexOf(target) + target.length)
  const say = map => Object.fromEntries([...map].map(([x, at]) => [x.name, at.length]))
  const { sure } = await nav.references(ws, file, { kind: 'decl', decl: d, name: d.short, s: d.ns_, e: d.ne })
  return { name: d.name, incoming: say(incoming(ws, d, sure)), outgoing: say(outgoing(ws, d)) }
}

test('every mention in a body is a call, also in a test, a constant and a string', async () => {
  const { incoming } = await calls('fn half')
  assert.deepEqual(incoming, { area: 1, grow: 2, all: 1, size: 1, SIZE: 1, say: 1, halves: 1, 'never more': 1 })
})

test('a function that calls itself is on both sides', async () => {
  assert.deepEqual(await calls('fn grow'), { name: 'grow', incoming: { grow: 1 }, outgoing: { grow: 1, half: 2 } })
})

test('what is called: handed on, from the library, from a constant and a test', async () => {
  assert.deepEqual((await calls('fn all')).outgoing, { 'std.Vec.map': 1, half: 1 })
  assert.deepEqual((await calls('const SIZE')).outgoing, { half: 1 })
  assert.deepEqual((await calls('test "halves" { ass')).outgoing, { half: 1 })
})

test('an operation leads to those that carry it out, and back', async () => {
  assert.deepEqual((await calls('fn size')).outgoing, { area: 1, half: 1 })
  assert.deepEqual(await calls('trait Area { fn area'), { name: 'area', incoming: { size: 1 }, outgoing: { area: 1 } })
  assert.deepEqual((await calls('impl Area for Sq { fn area')).incoming, { area: 1 })
  assert.deepEqual(await calls('service Log { fn say'), { name: 'say', incoming: { talk: 1 }, outgoing: { say: 1 } })
  assert.deepEqual((await calls('layer Quiet: Log { fn say')).incoming, { say: 1 })
})

test('on a call it is the function called, elsewhere the one around', async () => {
  assert.equal((await calls('v.map(ha')).name, 'half')
  assert.equal((await calls('if n > ')).name, 'grow')
  const { ws, file } = project('namespace a\nstruct S {}\n')
  assert.equal(prepare(ws, file, 14), null)
})

test('the editor asks step by step, and may have changed the file in between', async () => {
  const s = await open({ 'main.blood': CODE, 'package.blood': 'Package { name: "a" }\n', 'b.blood': 'namespace b\nfn far() -> u64 { a.half(1) + a.half(2) }\n' })
  assert.ok(s.init.capabilities.callHierarchyProvider)
  const [item, ...more] = await s.ask('textDocument/prepareCallHierarchy', 6, 4)
  assert.deepEqual(more, [])
  assert.deepEqual([item.name, item.kind, item.detail, item.selectionRange], ['half', 12, 'fn half(n: u64) -> u64', { start: { line: 6, character: 3 }, end: { line: 6, character: 7 } }])
  s.change(CODE.replace('fn half', '// Moved.\n\nfn half'))
  const callers = (await s.rpc.request('callHierarchy/incomingCalls', { item })).result
  const far = callers.find(c => c.from.name === 'far')
  assert.equal(far.from.uri, s.uriOf('b.blood'))
  assert.deepEqual(far.fromRanges.map(r => r.start), [{ line: 1, character: 20 }, { line: 1, character: 32 }])
  assert.equal(callers.find(c => c.from.name === 'halves').from.kind, 24)
  // From there on, and into the library.
  const again = (await s.rpc.request('callHierarchy/outgoingCalls', { item: callers.find(c => c.from.name === 'all').from })).result
  assert.deepEqual(again.map(c => c.to.name), ['std.Vec.map', 'half'])
  assert.match(again[0].to.uri, /std\.sig$/)
  assert.ok(again[0].to.range.start.line > 0)
  const users = (await s.rpc.request('callHierarchy/incomingCalls', { item: again[0].to })).result
  assert.deepEqual(users.map(c => c.from.name), ['all'])
  assert.deepEqual((await s.rpc.request('callHierarchy/incomingCalls', { item: { name: 'x' } })).result, null)
})
