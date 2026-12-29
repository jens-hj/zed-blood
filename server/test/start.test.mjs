// What the editor gets while files are still being read, and in which order they are.
import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'
import { Checkouts } from '../checkouts.mjs'
import { Progress } from '../progress.mjs'
import { open, place, sleep, stub } from './session.mjs'

const PACKAGE = 'Package { name: "app" }\n'
/** A program of many files, each with a few things in it. */
const many = n => Object.fromEntries(Array.from({ length: n }, (_, i) => [
  `d${i % 50}/f${i}.blood`,
  `namespace app.n${i}\n\n${Array.from({ length: 12 }, (_, k) => `/// What ${k} does.\npub fn f${i}_${k}(count: u64, name: str) -> u64 { count + ${k} }\n`).join('\n')}`,
]))

test('answers without the native server, and uses it as soon as it is there', async () => {
  const s = await open('namespace a\nfn f(n: u64) -> u64 {  }\nbad\n', { env: { BLOOD_START_MS: '6000' } })
  assert.ok(s.took > 4900 && s.took < 5800, `${s.took} ms`)
  assert.ok((await s.ask('textDocument/completion', 1, 22)).items.some(i => i.label === 'n'))
  assert.ok((await s.diagnostics(d => d.length)).some(d => d.code === 'unbound_name'))
})

test('answers while a large program is being read', async () => {
  const s = await open({ 'main.blood': 'namespace app\n\npub fn main(n: u64) -> u64 {  }\n', 'package.blood': PACKAGE, ...many(3000) })
  assert.ok(s.took < 1000, `initialize took ${s.took} ms`)
  await s.ask('textDocument/completion', 2, 30)
  const began = performance.now()
  const early = await s.ask('textDocument/completion', 2, 30)
  const took = performance.now() - began
  assert.ok(took < 100, `completion took ${took} ms`)
  assert.ok(early.items.some(i => i.label === 'n'))
  // Where few names fit, a list is incomplete only because files are missing.
  assert.ok((await s.ask('textDocument/completion', 1, 0)).isIncomplete, 'the program was read before the question')
  // These need every file, and wait.
  const { result } = await s.rpc.request('workspace/symbol', { query: 'f2999_11' })
  assert.deepEqual(result.map(x => x.name), ['f2999_11'])
  assert.ok(!(await s.ask('textDocument/completion', 1, 0)).isIncomplete)
})

test('what is near the open file comes first', async () => {
  const member = d => ({ [`${d}/package.blood`]: `Package { name: "${d}" }\n`, [`${d}/one.blood`]: 'namespace x\n', [`${d}/sub/two.blood`]: 'namespace x\n' })
  const dir = place({ 'workspace.blood': 'Workspace { members: ["*"] }\n', ...member('a'), ...member('b'), ...member('c') })
  const all = new Checkouts({ bin: stub })
  const file = path.join(dir, 'b/sub/two.blood')
  const c = all.of(file)
  c.set(file, 'namespace x\n', true)
  c.open(file)
  const order = []
  const { read } = c
  c.read = p => (order.push(path.relative(dir, p)), read.call(c, p))
  let known
  c.nearby.then(() => (known = order.length))
  while (c.busy) await c.step(0), await new Promise(setImmediate)
  assert.deepEqual(order.slice(0, 2).sort(), ['b/one.blood', 'b/package.blood'])
  assert.equal(known, 2)
  assert.equal(order.length, 9)
})

test('programs are looked for three levels down, not where builds go', async () => {
  const dir = place({ 'a/b/c/package.blood': PACKAGE, 'a/b/c/d/package.blood': PACKAGE, 'x/package.blood': PACKAGE, 'x/y/package.blood': PACKAGE, 'x/target/package.blood': PACKAGE, 'z/loose.blood': 'namespace z\n' })
  const all = new Checkouts({ bin: stub })
  await all.addRoot(dir)
  assert.deepEqual([...all].map(c => path.relative(dir, c.root)).sort(), ['a/b/c', 'x', 'x/y'])
})

test('says how far it is when it takes long, and only then', async () => {
  const said = []
  const editor = { request: async (method, { token }) => (said.push([method, token]), {}), notify: (method, { token, value }) => said.push([value.kind, token, value.message]) }
  const quick = new Progress(editor, 'Indexing', { long: 10_000 })
  quick.report(1, 2)
  quick.end()
  assert.deepEqual(said, [])
  const slow = new Progress(editor, 'Indexing', { long: 0, often: 0 })
  slow.report(1000, 6561)
  await null
  slow.report(3120, 6561)
  slow.end()
  const [[, token]] = said
  assert.deepEqual(said, [
    ['window/workDoneProgress/create', token], ['begin', token, '1,000 / 6,561'], ['report', token, '3,120 / 6,561'], ['end', token, undefined],
  ])
  // Done before the editor was ready to hear of it.
  said.length = 0
  slow.report(1, 2)
  slow.end()
  await null
  assert.deepEqual(said.map(([kind]) => kind), ['window/workDoneProgress/create'])
})

for (const flags of [[], ['--max-semi-space-size=8']]) test(`a program too large for the memory is read as far as it goes ${flags}`, async () => {
  const line = k => `pub fn does_something_${k}(first_argument: std.Vec<u64>, second_argument: str, third: u64) -> std.Option<u64> fails { NotFound } { third }\n`
  const files = Object.fromEntries(Array.from({ length: 1200 }, (_, i) => [`far/d${i % 20}/f${i}.blood`, `namespace far.n${i}\n\n${Array.from({ length: 60 }, (_, k) => line(k)).join('')}`]))
  const main = 'namespace app\n\npub fn near(n: u64) -> u64 { let twice = n * 2\n    twice }\npub fn main() -> u64 { near(1) }\n'
  const s = await open({ 'app/main.blood': main, 'app/package.blood': PACKAGE, 'far/package.blood': 'Package { name: "far" }\n', 'workspace.blood': 'Workspace { members: ["*"] }\n', ...files }, { node: ['--max-old-space-size=64', ...flags] })
  const { message } = await s.until(m => m.method === 'window/showMessage' && /too large/.test(m.params.message), 30_000)
  assert.match(message, /is too large to index whole: [\d,]+ of 1,204 files are read/)
  await assert.rejects(s.ask('textDocument/rename', 4, 24, { newName: 'close' }), /Only [\d,]+ of 1,204 files are indexed/)
  const { changes } = await s.ask('textDocument/rename', 3, 5, { newName: 'double' })
  assert.equal(changes[s.uri].length, 2)
  assert.equal((await s.ask('textDocument/references', 4, 24)).length, 2)
})

test('a file too large to read stands in the way only of names it holds', async () => {
  const main = 'namespace app\n\npub fn used() -> u64 { 1 }\npub fn free() -> u64 { 2 }\n'
  const s = await open({ 'main.blood': main, 'package.blood': PACKAGE, 'data.blood': `namespace app.data\n\npub fn f() -> u64 { used() }\n// ${'x'.repeat(2_000_000)}\n` })
  await assert.rejects(s.ask('textDocument/rename', 2, 8, { newName: 'other' }), /data\.blood is too large to index, and `used` may be used there/)
  assert.ok(await s.ask('textDocument/rename', 3, 8, { newName: 'other' }))
})

/** A function that a program of 300 files uses all over, on line 3 of the open one. */
async function popular() {
  const uses = 'pub fn f(n: u64) -> u64 { let a = app.go(n: n); let b = app.go(n: a); app.go(n: b) }\n'
  const files = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`f${i}.blood`, `namespace app.n${i}\n\n${uses.repeat(12).replace(/f\(/g, (m, at) => `f${at}(`)}`]))
  const s = await open({ 'main.blood': 'namespace app\n\npub fn go(n: u64) -> u64 {  }\n', 'package.blood': PACKAGE, ...files })
  await s.rpc.request('workspace/symbol', { query: 'zz' })
  return s
}

test('typing goes on during a long search', async () => {
  const s = await popular()
  const order = []
  const search = s.ask('textDocument/references', 2, 8).then(r => (order.push('search'), r))
  const began = performance.now()
  const list = await s.ask('textDocument/completion', 2, 28).then(r => (order.push('completion'), r))
  const took = performance.now() - began
  assert.ok(list.items.some(i => i.label === 'n'))
  assert.equal((await search).length, 300 * 12 * 3 + 1)
  assert.deepEqual(order, ['completion', 'search'])
  assert.ok(took < 200, `${took} ms`)
})

test('a cancelled request is answered at once, and only once', async () => {
  const s = await popular()
  const stop = new AbortController()
  const search = s.rpc.request('textDocument/references', { textDocument: { uri: s.uri }, position: { line: 2, character: 8 } }, stop.signal)
  await sleep(20)
  const began = performance.now()
  stop.abort()
  assert.equal((await search).error?.code, -32800)
  const took = performance.now() - began
  assert.ok(took < 50, `${took} ms`)
  await sleep(300)
  assert.deepEqual(s.seen.filter(m => m.method === undefined), [])
  // Nothing of it stays behind.
  assert.equal((await s.ask('textDocument/references', 2, 8)).length, 300 * 12 * 3 + 1)
})

test('the native server hears what nobody waits for', async () => {
  const s = await open('namespace a\n')
  const stop = new AbortController()
  const reply = s.rpc.request('blood/think', {}, stop.signal)
  let id
  while (!(id = s.heard().find(l => l.thinks)?.thinks)) await sleep(20)
  stop.abort()
  assert.equal((await reply).error?.code, -32800)
  while (!s.heard().some(l => l.cancelled)) await sleep(20)
  assert.equal(s.heard().find(l => l.cancelled).cancelled, id)
})
