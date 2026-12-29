// What the editor shows about a file, from the moment it has a reason until the reason is gone.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { Diagnostics } from '../diagnostics.mjs'
import { locate } from '../lint.mjs'
import { Lines } from '../text.mjs'
import { insert, open, place, sleep, stub } from './session.mjs'

const recorded = JSON.parse(fs.readFileSync(new URL('recorded/lint.json', import.meta.url), 'utf8'))

/** `[code, the text it covers, faded]` of each diagnostic. */
const shown = (text, list) => {
  const table = new Lines(text)
  return list.map(d => [d.code, text.slice(table.offset(d.range.start), table.offset(d.range.end)), !!d.tags])
}
const UNUSED = 'namespace a\nfn f() {\n    let unused = 1\n    g()\n}\n'
const isSent = (s, name) => m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === s.uriOf(name)

test('a finding covers what it is about, and only unneeded code fades', () => {
  const seen = {}
  for (const [rule, { source, findings }] of Object.entries(recorded)) {
    new Diagnostics((p, list) => (seen[rule] = shown(source, list))).findings('/p/main.blood', source, locate(findings, '/p/main.blood', '/p', source))
  }
  assert.deepEqual(seen, {
    unused_local: [['unused_local', 'unused', true]],
    unused_closure_param: [['unused_closure_param', 'n', true]],
    unused_needs: [['unused_needs', 'std.sys.Stdio', true], ['unused_needs', 'std.sys.Env', true]],
    unused_fails: [['unmarked_copy', 'Odd', false], ['unused_fails', 'Bad', true]],
    dead_provide_arena: [['dead_provide_arena', 'provide { Arena }', true]],
    unwired_export: [['unwired_export', 'extra', false]],
    conditional_assert: [['conditional_assert', '"maybe"', false]],
  })
})

test('an unknown rule covers the first line of its span, in the file it names', () => {
  const text = 'namespace é\r\nfn f() {\r\n    match n {\r\n        _ => 1\r\n    }\r\n}\r\n'
  const lo = Buffer.byteLength(text.slice(0, text.indexOf('match')))
  const finding = file => ({ rule: 'new_rule', message: '', span: { file, byte_lo: lo, byte_hi: lo + 32 } })
  const found = locate([finding('a/x.blood'), finding('x.blood')], '/p/a/x.blood', '/p', text)
  assert.deepEqual(found.map(f => text.replaceAll('\r\n', '\n').slice(f.s, f.e)), ['match n {'])
})

test('nothing is sent twice, and always after an edit', () => {
  const sent = []
  const d = new Diagnostics((p, list) => sent.push(list.map(x => x.range?.start.line ?? x.message)))
  d.drop('/a')
  d.native('/a', [{ message: 'one' }])
  d.native('/a', [{ message: 'one' }])
  d.findings('/a', 'x\ny\n', [{ s: 2, e: 3, rule: 'r', message: '' }])
  d.edited('/a', 0, 0, '\n')
  d.native('/a', [{ message: 'one' }])
  d.edited('/a', 5, 5, 'z')
  d.native('/a', [{ message: 'one' }])
  d.edited('/a', 2, 4, 'z')
  d.native('/a', [])
  d.clear('native')
  assert.deepEqual(sent, [['one'], ['one', 1], ['one', 2], ['one', 2], []])
})

test('an unused variable fades, not the rest of its function', async () => {
  const s = await open(UNUSED)
  assert.deepEqual(shown(UNUSED, await s.diagnostics(d => d.length)), [['unused_local', 'unused', true]])
})

test('findings go when their file is closed, deleted or no longer linted', async () => {
  const files = { 'a.blood': UNUSED, 'b.blood': UNUSED, 'c.blood': UNUSED }
  const s = await open(files, { show: Object.keys(files) })
  for (const name of Object.keys(files)) await s.diagnostics(d => d.length, name)
  const gone = async name => assert.deepEqual((await s.until(isSent(s, name))).diagnostics, [])
  s.seen.length = 0
  s.close('a.blood')
  await gone('a.blood')
  s.remove('b.blood')
  await gone('b.blood')
  s.rpc.notify('workspace/didChangeConfiguration', { settings: { lint: false } })
  await gone('c.blood')
})

test('errors in a deleted file go with it', async () => {
  const s = await open({ 'main.blood': 'namespace a\n', 'b.blood': 'namespace b\nbad\n' }, { show: ['main.blood', 'b.blood'] })
  await s.diagnostics(d => d.length, 'b.blood')
  s.close('b.blood')
  s.seen.length = 0
  s.remove('b.blood')
  assert.deepEqual((await s.until(isSent(s, 'b.blood'))).diagnostics, [])
})

test('errors go when the compiler does', async () => {
  const blood = path.join(place({ blood: `#!/bin/sh\nexec '${stub}' "$@"\n` }), 'blood')
  fs.chmodSync(blood, 0o755)
  const s = await open({ 'main.blood': 'namespace a\n', 'b.blood': 'namespace b\nbad\n' }, { blood, env: { BLOOD_HOME: path.join(path.dirname(stub)) }, show: ['main.blood', 'b.blood'] })
  await s.diagnostics(d => d.length, 'b.blood')
  s.seen.length = 0
  fs.rmSync(blood)
  s.change([insert(1, 0, 'CRASH')])
  assert.deepEqual((await s.until(isSent(s, 'b.blood'))).diagnostics, [])
  await s.until(m => m.method === 'window/showMessage' && /diagnostics do not/.test(m.params.message))
})

test('text that is not saved has no findings', async () => {
  const s = await open(UNUSED, { show: [] })
  s.open('main.blood', `// one\n// two\n${UNUSED}`)
  await s.diagnostics(() => true, 'main.blood')
  await sleep(700)
  assert.ok(!s.heard().some(x => x.lint))
  s.save('main.blood')
  assert.equal((await s.diagnostics(d => d.length, 'main.blood'))[0].range.start.line, 4)
})

test('a finding moves with what is typed while lint runs', async () => {
  const s = await open(UNUSED, { env: { BLOOD_LINT_MS: '500' } })
  while (!s.heard().some(x => x.lint)) await sleep(20)
  s.change([insert(1, 0, '\n\n')])
  const list = await s.diagnostics(d => d.length)
  assert.equal(list[0].range.start.line, 4)
})

test('many open files are linted together, never two at once', async () => {
  const files = Object.fromEntries(Array.from({ length: 40 }, (_, n) => [`f${n}.blood`, UNUSED.replace('namespace a', `namespace a.f${n}`)]))
  const s = await open(files, { show: Object.keys(files), env: { BLOOD_LINT_MS: '100' } })
  for (const name of Object.keys(files)) await s.diagnostics(d => d.length, name)
  const runs = s.heard().filter(x => x.lint)
  assert.deepEqual(runs.map(r => r.at), runs.map((_, i) => (i % 2 ? 'end' : 'start')))
  assert.ok(runs.length / 2 <= 2, `${runs.length / 2} runs`)
})

test('a saved file is linted before files that were only opened', async () => {
  const files = { 'a.blood': UNUSED, 'b.blood': UNUSED, 'c.blood': UNUSED }
  const s = await open(files, { show: Object.keys(files), env: { BLOOD_LINT_MS: '1500' } })
  while (!s.heard().some(x => x.lint)) await sleep(20)
  s.save('b.blood')
  for (const name of Object.keys(files)) await s.diagnostics(d => d.length, name)
  const runs = s.heard().filter(x => x.lint).map(r => [r.at, r.lint.map(f => path.basename(f, '.blood')).join('')])
  assert.deepEqual(runs, [['start', 'abc'], ['start', 'b'], ['end', 'b'], ['start', 'ac'], ['end', 'ac']])
})

test('fixing says what is left only when it could do nothing', async () => {
  const s = await open({ 'main.blood': 'namespace a\nfn f() {\n    let unused = 1\n    provide { Arena } { 1 }\n}\n', 'b.blood': UNUSED, 'c/package.blood': 'Package { name: "c" }', 'c/c.blood': 'namespace c\nREFUSED\n' }, { show: ['main.blood', 'b.blood', 'c/c.blood'] })
  const fix = name => s.rpc.request('workspace/executeCommand', { command: 'blood.lintFix', arguments: [s.uriOf(name)] })
  await s.diagnostics(d => d.length === 2)
  assert.equal((await fix('main.blood')).error, undefined)
  assert.ok(!s.seen.some(m => m.method === 'window/showMessage'))
  // The editor reads the file again, and what is left stays.
  s.seen.length = 0
  s.change([{ range: { start: { line: 3, character: 4 }, end: { line: 3, character: 23 } }, text: '{' }])
  assert.deepEqual((await s.diagnostics(d => d.length === 1)).map(d => d.code), ['unused_local'])
  await fix('b.blood')
  assert.deepEqual(await s.until(m => m.method === 'window/showMessage'), { type: 3, message: '1 finding has no automatic fix.' })
  assert.match((await fix('c/c.blood')).error.message, /failed\. \[check\] rejected unbound_name: REFUSED$/)
})
