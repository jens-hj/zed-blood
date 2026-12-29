// The whole server as the editor runs it, on files in a directory of its own. The toolchain behind it is a
// stand-in unless a test asks for the real one.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach } from 'node:test'
import { pathToFileURL } from 'node:url'
import { Connection } from '../rpc.mjs'
import { applyChanges } from '../text.mjs'
import { here } from './helpers.mjs'

export const stub = path.join(here, 'fixture/blood')

/** `BLOOD_SERVER` names a built server to test instead of the one in JavaScript, which `node` gives arguments for. */
function command(node) {
  const program = process.env.BLOOD_SERVER
  if (!program) return [process.execPath, [...node, path.join(here, '../main.mjs')]]
  return [program, node.flatMap(a => (a.startsWith('--max-old-space-size=') ? ['--memory', a.split('=')[1]] : []))]
}

const cleanup = []
export const later = f => cleanup.push(f)
afterEach(async () => {
  for (const f of cleanup.splice(0)) await f()
})

/** Writes `files` (`{name: text}`) to a new directory and returns its path. */
export function place(files) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'blood-lsp-')))
  later(() => fs.rmSync(dir, { recursive: true, force: true }))
  for (const [name, text] of Object.entries(files)) put(path.join(dir, name), text)
  return dir
}

function put(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

/**
 * Starts the server on `files`: a text for `main.blood`, or `{name: text}`. It opens the first of them, or those in
 * `show`. `folders` are the workspace folders inside the directory, which is the only one by default.
 */
export async function open(files, { blood = stub, options = {}, onPath = true, show, folders = ['.'], node = [], env = {}, capabilities = {} } = {}) {
  if (typeof files === 'string') files = { 'main.blood': files }
  show ??= Object.keys(files).slice(0, 1)
  const dir = place(files)
  const log = path.join(place({ log: '' }), 'log')
  const [program, args] = command(node)
  const child = spawn(program, [...args, '--blood', blood], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: {
      ...process.env, BLOOD_LOG: log, ...(blood === stub ? { BLOOD_HOME: path.join(here, 'fixture') } : {}),
      PATH: onPath ? path.dirname(blood) + path.delimiter + process.env.PATH : path.dirname(process.execPath), ...env,
    },
  })
  const exited = new Promise(r => child.on('exit', r))
  // Before the directory goes, which the server may be reading.
  cleanup.unshift(() => (child.kill(), exited))
  const seen = []
  const waiting = []
  const rpc = new Connection(child.stdout, child.stdin, m => {
    if (m.id !== undefined) rpc.send({ id: m.id, result: null })
    seen.push(m)
    for (const w of [...waiting]) if (w.test(m)) waiting.splice(waiting.indexOf(w), 1), w.resolve(m.params)
  })
  exited.then(() => rpc.close())
  const at = name => path.join(dir, name)
  const uriOf = name => pathToFileURL(at(name)).href
  const first = show[0] ?? 'main.blood'
  const texts = new Map()
  const versions = new Map()
  const s = {
    rpc, dir, child, exited, seen, at, uriOf, file: at(first), uri: uriOf(first),
    heard: () => fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)),
    /** The next message (or one already seen) that passes. */
    until(test, ms = 8000) {
      const old = seen.find(test)
      if (old) return Promise.resolve(old.params)
      return new Promise((resolve, reject) => {
        waiting.push({ test, resolve })
        setTimeout(reject, ms, new Error('timed out')).unref()
      })
    },
    diagnostics: (test, name = first) =>
      s.until(m => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uriOf(name) && test(m.params.diagnostics)).then(p => p.diagnostics),
    /** Opens a file with what is on disk, or with other text. */
    open(name, text = fs.readFileSync(at(name), 'utf8')) {
      texts.set(name, text)
      versions.set(name, 1)
      rpc.notify('textDocument/didOpen', { textDocument: { uri: uriOf(name), languageId: 'blood', version: 1, text } })
    },
    change(contentChanges, name = first) {
      if (typeof contentChanges === 'string') contentChanges = [{ text: contentChanges }]
      texts.set(name, applyChanges(texts.get(name), contentChanges))
      versions.set(name, versions.get(name) + 1)
      rpc.notify('textDocument/didChange', { textDocument: { uri: uriOf(name), version: versions.get(name) }, contentChanges })
    },
    save(name = first) {
      put(at(name), texts.get(name))
      rpc.notify('textDocument/didSave', { textDocument: { uri: uriOf(name) } })
    },
    close(name = first) {
      rpc.notify('textDocument/didClose', { textDocument: { uri: uriOf(name) } })
    },
    /** Another program writes a file. */
    write(name, text) {
      const type = fs.existsSync(at(name)) ? 2 : 1
      put(at(name), text)
      rpc.notify('workspace/didChangeWatchedFiles', { changes: [{ uri: uriOf(name), type }] })
    },
    remove(name) {
      fs.rmSync(at(name))
      rpc.notify('workspace/didChangeWatchedFiles', { changes: [{ uri: uriOf(name), type: 3 }] })
    },
    async ask(method, line, character, more, name = first) {
      const reply = await rpc.request(method, { textDocument: { uri: uriOf(name) }, position: { line, character }, ...more })
      if (reply.error) throw Object.assign(new Error(reply.error.message), { code: reply.error.code })
      return reply.result
    },
  }
  const began = performance.now()
  s.init = (await rpc.request('initialize', {
    rootUri: uriOf(folders[0]), workspaceFolders: folders.map(f => ({ uri: uriOf(f), name: path.basename(f) })),
    capabilities: { textDocument: { completion: { completionItem: { snippetSupport: true } } }, ...capabilities },
    initializationOptions: options,
  })).result
  s.took = performance.now() - began
  rpc.notify('initialized', {})
  for (const name of show) s.open(name)
  return s
}

export const sleep = ms => new Promise(r => setTimeout(r, ms))
export const insert = (line, character, text) => ({ range: { start: { line, character }, end: { line, character } }, text })
