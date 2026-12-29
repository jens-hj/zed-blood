import assert from 'node:assert/strict'
import { test } from 'node:test'
import { settingsFrom, sourcesOf } from '../settings.mjs'
import { open } from './session.mjs'

const all = { lint: true, format: true, inlay_hints: { types: true, arguments: true } }

test('later settings win, and what does not fit is ignored key by key', () => {
  for (const [sources, change] of [
    [[], {}],
    [[null, undefined, {}, 3, 'x'], {}],
    [[{ lint: false }], { lint: false }],
    [[{ lint: false }, { lint: true }], {}],
    [[{ lint: false }, { lint: null, format: false }], { lint: false, format: false }],
    [[{ lint: 'no', format: 0, unknown: 1, inlay_hints: false }], {}],
    [[{ inlay_hints: { types: false } }, { inlay_hints: { arguments: false } }], { inlay_hints: { types: false, arguments: false } }],
    [[{ inlay_hints: { types: 'no', arguments: false } }], { inlay_hints: { types: true, arguments: false } }],
  ]) assert.deepEqual(settingsFrom(...sources), { ...all, ...change }, JSON.stringify(sources))
})

test('the first settings come in several shapes', () => {
  assert.deepEqual(sourcesOf(undefined), [undefined, undefined])
  assert.deepEqual(sourcesOf({ lint: false }), [{ lint: false }, undefined])
  assert.deepEqual(sourcesOf({ blood: { lint: false } }), [{ lint: false }, undefined])
  assert.deepEqual(sourcesOf({ blood: null, settings: { lint: false } }), [null, { lint: false }])
  assert.deepEqual(sourcesOf({ blood: { blood: { lint: true } }, settings: null }), [{ lint: true }, null])
})

const configure = (s, settings) => s.rpc.notify('workspace/didChangeConfiguration', { settings })
const format = s => s.ask('textDocument/formatting', 0, 0, { options: { tabSize: 4, insertSpaces: true } })

test('a setting that is taken away goes back to its default', async () => {
  const s = await open('namespace a\nfn f() {\na()\n}\n', { options: { blood: null, settings: { format: false } } })
  assert.equal(await format(s), null)
  configure(s, {})
  assert.equal((await format(s)).length, 1)
  configure(s, { format: false })
  assert.equal(await format(s), null)
})

test('initialization options hold until a setting says otherwise', async () => {
  const s = await open('namespace a\nfn f() {\na()\n}\n', { options: { blood: { format: false }, settings: {} } })
  configure(s, { lint: false })
  assert.equal(await format(s), null)
  configure(s, { format: true })
  assert.equal((await format(s)).length, 1)
})

test('turning lint on finds what is open, turning it off takes it away', async () => {
  const s = await open('namespace a\nfn f() { let unused = 1 }\n')
  await s.diagnostics(d => d.length)
  for (const [settings, count] of [[{ lint: false }, 0], [{}, 1]]) {
    s.seen.length = 0
    configure(s, settings)
    await s.diagnostics(d => d.length === count)
  }
})

test('hints are asked for again only when their settings change', async () => {
  const s = await open('namespace a\n', { capabilities: { workspace: { inlayHint: { refreshSupport: true } } } })
  for (const settings of [{}, { lint: false }, { inlay_hints: { types: false } }, { inlay_hints: { types: false } }, {}]) configure(s, settings)
  await s.ask('textDocument/hover', 0, 3)
  assert.equal(s.seen.filter(m => m.method === 'workspace/inlayHint/refresh').length, 2)
})
