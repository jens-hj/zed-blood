// What the editor gets while files are still being read, and in which order they are.
import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'
import { Checkouts } from '../checkouts.mjs'
import { Progress } from '../progress.mjs'
import { open, place, stub } from './session.mjs'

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
