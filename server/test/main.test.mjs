// The whole server as the editor runs it, in front of a stand-in for `blood`.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { Connection } from '../rpc.mjs'
import { applyChanges } from '../text.mjs'
import { here } from './helpers.mjs'

const cleanup = []
afterEach(async () => {
  for (const f of cleanup.splice(0)) await f()
})

async function open(text, { blood = path.join(here, 'fixture/blood'), options = {}, onPath = true } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'blood-lsp-')))
  const log = path.join(dir, 'log')
  const file = path.join(dir, 'main.blood')
  fs.writeFileSync(log, '')
  fs.writeFileSync(file, text)
  const child = spawn(process.execPath, [path.join(here, '../main.mjs'), '--blood', blood], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, BLOOD_LOG: log, BLOOD_HOME: path.join(here, 'fixture'), PATH: onPath ? path.dirname(blood) + path.delimiter + process.env.PATH : path.dirname(process.execPath) },
  })
  const exited = new Promise(r => child.on('exit', r))
  cleanup.push(() => (child.kill(), exited), () => fs.rmSync(dir, { recursive: true }))
  const seen = []
  const waiting = []
  const rpc = new Connection(child.stdout, child.stdin, m => {
    if (m.id !== undefined) return rpc.send({ id: m.id, result: null })
    seen.push(m)
    for (const w of [...waiting]) if (w.test(m)) waiting.splice(waiting.indexOf(w), 1), w.resolve(m.params)
  })
  const uri = pathToFileURL(file).href
  const s = {
    rpc, file, uri, exited, version: 1, seen,
    heard: () => fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)),
    /** The next message (or one already seen) that passes. */
    until(test) {
      const old = seen.find(test)
      if (old) return Promise.resolve(old.params)
      return new Promise((resolve, reject) => {
        waiting.push({ test, resolve })
        setTimeout(reject, 8000, new Error('timed out')).unref()
      })
    },
    diagnostics: test => s.until(m => m.method === 'textDocument/publishDiagnostics' && test(m.params.diagnostics)).then(p => p.diagnostics),
    change(contentChanges) {
      rpc.notify('textDocument/didChange', { textDocument: { uri, version: ++s.version }, contentChanges })
    },
    async ask(method, line, character, more) {
      const reply = await rpc.request(method, { textDocument: { uri }, position: { line, character }, ...more })
      if (reply.error) throw new Error(reply.error.message)
      return reply.result
    },
  }
  s.init = (await rpc.request('initialize', { rootUri: pathToFileURL(dir).href, capabilities: { textDocument: { completion: { completionItem: { snippetSupport: true } } } }, initializationOptions: options })).result
  rpc.notify('initialized', {})
  rpc.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'blood', version: 1, text } })
  return s
}

const insert = (line, character, text) => ({ range: { start: { line, character }, end: { line, character } }, text })

test('joins compiler errors with lint findings', async () => {
  const s = await open('namespace a\nfn f() {\n    // é\n    let unused = 1\n    bad\n}\n')
  assert.equal(s.init.serverInfo.version, '9')
  const all = await s.diagnostics(d => d.length === 2)
  assert.deepEqual(all.map(d => [d.code, d.range.start.line, d.range.start.character]).sort(), [['unbound_name', 4, 0], ['unused_binding', 3, 8]])
  assert.equal(all.find(d => d.code === 'unbound_name').message, 'bad is not bound')
  // Lint findings move with edits above them.
  s.seen.length = 0
  s.change([insert(1, 0, '\n\n')])
  const next = await s.diagnostics(d => d.length === 2)
  assert.equal(next.find(d => d.code === 'unused_binding').range.start.line, 5)
})

test('lint can be turned off', async () => {
  const s = await open('namespace a\nfn f() { let unused = 1 }\n', { options: { lint: false } })
  assert.deepEqual(await s.diagnostics(() => true), [])
  await new Promise(r => setTimeout(r, 300))
  assert.ok(!s.seen.some(m => m.params.diagnostics?.length))
})

test('the lint fix command rewrites the saved file and refuses an unsaved one', async () => {
  const s = await open('namespace a\nfn f() { let unused = 1 }\n')
  const run = () => s.rpc.request('workspace/executeCommand', { command: 'blood.lintFix', arguments: [s.uri] })
  const [d] = await s.diagnostics(d => d.length === 1)
  const actions = await s.ask('textDocument/codeAction', 1, 13, { range: d.range, context: { diagnostics: [d] } })
  assert.ok(actions.some(a => a.command?.command === 'blood.lintFix'))
  assert.equal((await run()).error, undefined)
  assert.match(fs.readFileSync(s.file, 'utf8'), /_unused/)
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
})

test('restarts a crashed native server and hands it the open files', async () => {
  const s = await open('namespace a\n')
  s.change([insert(1, 0, 'CRASH')])
  await s.until(m => m.method === 'window/logMessage' && /restarting/.test(m.params.message))
  s.change([{ range: { start: { line: 1, character: 0 }, end: { line: 1, character: 5 } }, text: 'bad' }])
  assert.equal((await s.diagnostics(d => d.length === 1))[0].code, 'unbound_name')
  assert.equal(s.heard().filter(x => x.start).length, 2)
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
  cleanup.push(() => fs.rmSync(told, { force: true }))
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
  await new Promise(r => setTimeout(r, 400))
  assert.throws(() => process.kill(start, 0))
})

test('applies ranged changes the way the editor counts them', () => {
  assert.equal(applyChanges('a😀b\nc', [insert(0, 3, 'x'), insert(1, 1, '\n')]), 'a😀xb\nc\n')
})
