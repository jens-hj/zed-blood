// The whole server as the editor runs it, in front of a stand-in for `blood`.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { applyChanges } from '../text.mjs'
import { here } from './helpers.mjs'
import { insert, later, open, sleep } from './session.mjs'

test('joins compiler errors with lint findings', async () => {
  const s = await open('namespace a\nfn f() {\n    // é\n    let unused = 1\n    bad\n}\n')
  assert.equal(s.init.serverInfo.version, '9')
  const all = await s.diagnostics(d => d.length === 2)
  assert.deepEqual(all.map(d => [d.code, d.range.start.line, d.range.start.character]).sort(), [['unbound_name', 4, 0], ['unused_local', 3, 8]])
  assert.equal(all.find(d => d.code === 'unbound_name').message, 'bad is not bound')
  // Lint findings move with edits above them.
  s.seen.length = 0
  s.change([insert(1, 0, '\n\n')])
  const next = await s.diagnostics(d => d.length === 2)
  assert.equal(next.find(d => d.code === 'unused_local').range.start.line, 5)
})

test('lint can be turned off', async () => {
  const s = await open('namespace a\nfn f() { let unused = 1 }\n', { options: { lint: false } })
  assert.deepEqual(await s.diagnostics(() => true), [])
  await sleep(300)
  assert.ok(!s.seen.some(m => m.params.diagnostics?.length))
})

test('the lint fix command rewrites the saved file and refuses an unsaved one', async () => {
  const s = await open('namespace a\nfn f() -> u64 { provide { Arena } { 1 } }\n')
  const run = () => s.rpc.request('workspace/executeCommand', { command: 'blood.lintFix', arguments: [s.uri] })
  const [d] = await s.diagnostics(d => d.length === 1)
  const actions = await s.ask('textDocument/codeAction', 1, 13, { range: d.range, context: { diagnostics: [d] } })
  assert.deepEqual(actions.filter(a => a.command).map(a => [a.title, a.command.command]), [['Fix all in this file (`blood lint --fix`)', 'blood.lintFix']])
  assert.equal((await run()).error, undefined)
  assert.equal(fs.readFileSync(s.file, 'utf8'), 'namespace a\nfn f() -> u64 { { 1 } }\n')
  s.change([insert(0, 0, '// x\n')])
  assert.match((await run()).error.message, /Save the file first/)
})

test('merges a burst of edits into one full text for the native server', async () => {
  const s = await open('namespace a\n')
  for (const [i, c] of [...'fn f() {}'].entries()) s.change([insert(1, i, c)])
  await s.ask('textDocument/hover', 0, 3)
  const changes = s.heard().filter(x => x.method === 'textDocument/didChange')
  assert.deepEqual(changes.map(c => c.text), ['namespace a\nfn f() {}'])
})

test('fills in what the native server lacks', async () => {
  const s = await open('namespace a\nfn f(v: Vec<u64>) {\nlet n = v.len()\n    v.pu\n}\n')
  assert.equal((await s.ask('textDocument/hover', 0, 3)).contents, 'native hover')
  assert.match((await s.ask('textDocument/hover', 2, 4)).contents.value, /let n: u64/)
  const { items } = await s.ask('textDocument/completion', 3, 8)
  const push = items.find(i => i.label === 'push')
  assert.deepEqual(push.textEdit, { range: { start: { line: 3, character: 6 }, end: { line: 3, character: 8 } }, newText: 'push(move ${1:x})' })
  assert.match((await s.rpc.request('completionItem/resolve', push)).result.documentation.value, /Adds an item at the end/)
  const edits = await s.ask('textDocument/formatting', 0, 0, { options: { tabSize: 4, insertSpaces: true } })
  assert.deepEqual(edits, [{ range: { start: { line: 2, character: 0 }, end: { line: 3, character: 0 } }, newText: '    let n = v.len()\n' }])
  const names = (await s.ask('textDocument/documentSymbol', 0, 0)).map(x => x.name)
  assert.ok(names.includes('f'))
  await assert.rejects(s.ask('textDocument/rename', 1, 3, { newName: 'let' }), /not a valid name/)
})

test('formats only the lines asked for', async () => {
  const s = await open('namespace a\nfn f() {\na()\nb()\nc()\n}\n')
  const line = (n, m = n) => s.ask('textDocument/rangeFormatting', 0, 0, { range: { start: { line: n, character: 0 }, end: { line: m, character: 1 } }, options: { tabSize: 4, insertSpaces: true } })
  assert.deepEqual((await line(3)).map(e => e.newText), ['    b()\n'])
  assert.deepEqual((await line(3, 4)).map(e => e.newText), ['    b()\n', '    c()\n'])
  assert.deepEqual(await line(0), [])
  const tabs = await s.ask('textDocument/formatting', 0, 0, { options: { tabSize: 8, insertSpaces: false } })
  assert.deepEqual(tabs.map(e => e.newText), ['\ta()\n', '\tb()\n', '\tc()\n'])
})

test('restarts a crashed native server and hands it the open files', async () => {
  const s = await open('namespace a\n')
  s.change([insert(1, 0, 'CRASH')])
  await s.until(m => m.method === 'window/logMessage' && /restarting/.test(m.params.message))
  s.change([{ range: { start: { line: 1, character: 0 }, end: { line: 1, character: 5 } }, text: 'bad' }])
  assert.equal((await s.diagnostics(d => d.length === 1))[0].code, 'unbound_name')
  assert.equal(s.heard().filter(x => x.start).length, 2)
})

test('asks a restarted toolchain for its texts again', async () => {
  const s = await open('namespace a\nfn f(v: Vec<u64>) { v.pu }\n')
  const push = (await s.ask('textDocument/completion', 1, 24)).items.find(i => i.label === 'push')
  const asked = async () => {
    await s.rpc.request('completionItem/resolve', push)
    return s.heard().filter(x => x.show).length
  }
  assert.deepEqual([await asked(), await asked()], [1, 1])
  s.change([insert(1, 0, 'CRASH')])
  await s.until(m => m.method === 'window/logMessage' && /restarting/.test(m.params.message))
  s.change('namespace a\nfn f(v: Vec<u64>) { v.pu }\n')
  for (let i = 0; i < 100 && s.heard().filter(x => x.start).length < 2; i++) await sleep(50)
  await sleep(200)
  assert.equal(await asked(), 2)
})

test('works without a toolchain, and says so once', async () => {
  const s = await open('namespace a\nfn f(n: u64) { n }\n', { blood: '/nowhere/blood' })
  const { message } = await s.until(m => m.method === 'window/showMessage')
  assert.match(message, /ENOENT/)
  assert.match((await s.ask('textDocument/hover', 1, 5)).contents.value, /n: u64/)
  assert.equal(s.seen.filter(m => m.method === 'window/showMessage').length, 1)
})

test('mentions a toolchain the shell cannot find, once', async () => {
  const told = path.join(here, '../.told-about-path')
  fs.rmSync(told, { force: true })
  later(() => fs.rmSync(told, { force: true }))
  const first = await open('namespace a\n', { onPath: false })
  assert.match((await first.until(m => m.method === 'window/showMessage')).message, /on your PATH/)
  const second = await open('namespace a\n', { onPath: false })
  await second.ask('textDocument/hover', 0, 3)
  assert.ok(!second.seen.some(m => m.method === 'window/showMessage'))
})

test('leaves with the editor and takes the native server along', async () => {
  const s = await open('namespace a\n')
  await s.ask('textDocument/hover', 0, 3)
  const { start } = s.heard().find(x => x.start)
  await s.rpc.request('shutdown', null)
  s.rpc.notify('exit')
  assert.equal(await s.exited, 0)
  await sleep(400)
  assert.throws(() => process.kill(start, 0))
})

test('takes a busy native server along, however the editor ends it', async () => {
  for (const end of [s => s.rpc.request('shutdown', null).then(() => s.child.kill('SIGKILL')), s => s.rpc.notify('exit'), s => s.child.stdin.end(), s => s.child.kill()]) {
    const s = await open('namespace a\n// BUSY\n')
    while (!s.heard().some(x => x.text)) await sleep(20)
    end(s)
    await s.exited
    await sleep(200)
    const { start } = s.heard().find(x => x.start)
    const left = (() => {
      try {
        return process.kill(start, 0)
      } catch {
        return false
      }
    })()
    if (left) process.kill(start, 'SIGKILL')
    assert.ok(!left, `${end} leaves it running`)
  }
})

test('applies ranged changes the way the editor counts them', () => {
  assert.equal(applyChanges('a😀b\nc', [insert(0, 3, 'x'), insert(1, 1, '\n')]), 'a😀xb\nc\n')
})
