// Blood language server for Zed: runs the toolchain's own `blood lsp`, passes on everything it answers, and
// fills in what it does not do yet. A capability the native server gains later wins over the one here.
//
//   node main.mjs --blood /path/to/blood [-- extra `blood` arguments]
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { codeActions } from './actions.mjs'
import * as calls from './calls.mjs'
import { Checkouts, isManifest, readText } from './checkouts.mjs'
import { complete, signatureHelp } from './complete.mjs'
import { Diagnostics } from './diagnostics.mjs'
import { format } from './format.mjs'
import { inlayHints } from './hints.mjs'
import { Infer } from './infer.mjs'
import { Linter } from './lint.mjs'
import * as nav from './navigate.mjs'
import { Native, run, start } from './native.mjs'
import { Progress } from './progress.mjs'
import { shared, symbolAt } from './resolve.mjs'
import { Connection } from './rpc.mjs'
import { DEFAULTS, own, settingsFrom, sourcesOf } from './settings.mjs'
import { applyChanges, lf, lineEdits, Lines } from './text.mjs'

const argv = process.argv.slice(2)
const flag = argv.indexOf('--blood')
const bin = flag >= 0 ? argv[flag + 1] : (process.env.BLOOD ?? 'blood')
const dashes = argv.indexOf('--')
const nativeArgs = dashes >= 0 ? argv.slice(dashes + 1) : ['lsp']

/** How long to wait, in milliseconds: for `blood lsp` to start, for files to be read, and for uses to be found. */
const PATIENCE = { native: 5000, package: 300, program: 10_000, search: 20_000 }

let settings = DEFAULTS
/** What `settings` is computed from: the user's `initialization_options`, and the latest `settings`. */
const sources = { initial: undefined, latest: undefined }
const checkouts = new Checkouts({
  bin, log: m => log(m, 2), surveyed: c => pinned(c), finished: c => finished(c),
  progress: { report: (done, total) => progress?.report(done, total), end: () => progress?.end() },
})
/** Set when the editor can show it. */
let progress = null
/** Open documents: `{uri, version, text, sent, timer, fixed, at}`, keyed by path. */
const docs = new Map()
const diagnostics = new Diagnostics((p, list) => editor.notify('textDocument/publishDiagnostics', { uri: uriOf(p), diagnostics: list }))
const linter = new Linter({
  start: (args, cwd) => start(bin, args, cwd, 120_000),
  disk: readText,
  buffer: p => docs.get(p)?.text ?? null,
  accept: (p, text, findings, edits) => diagnostics.findings(p, text, findings, edits),
})
let native = null
let root = process.cwd()
let client = {}
let exiting = false
/** The version of the toolchain that runs, once it has said so. */
let running
/** Resolves when we know the programs in the opened folders. */
let searched = null

const editor = new Connection(process.stdin, process.stdout, message => {
  if (message.method === undefined) return
  if (message.id === undefined) return guard(message.method, () => onNotification(message.method, message.params ?? {}))
  answer(message)
})

/** The requests at work, by id. */
const asked = new Map()

/** Answers a request once: with its result, or as soon as the editor cancels it. */
async function answer({ id, method, params }) {
  const stop = new AbortController()
  const cancelled = new Promise((_, reject) => {
    stop.signal.addEventListener('abort', () => reject(Object.assign(new Error('cancelled'), { code: -32800 })))
  })
  asked.set(id, stop)
  try {
    const result = await Promise.race([onRequest(method, params ?? {}, stop.signal), cancelled])
    editor.send({ id, result: result ?? null })
  } catch (error) {
    editor.send({ id, error: { code: error.code ?? -32603, message: error.message } })
  } finally {
    asked.delete(id)
  }
}

process.stdin.on('end', () => quit(1))
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => quit(1))

/** Runs what nobody waits for an answer from: a failure is logged, and ends there. */
function guard(what, run) {
  const failed = e => oops(what, e)
  try {
    const r = run()
    return typeof r?.catch === 'function' ? r.catch(failed) : r
  } catch (e) {
    failed(e)
  }
}

function oops(what, error) {
  log(`${what} failed: ${String(error?.stack ?? error).split('\n').slice(0, 5).join('\n')}`, 1)
}

// The last resort, for what no `guard` covers. A server that keeps failing here is broken: let the editor restart it.
const strays = []
for (const event of ['uncaughtException', 'unhandledRejection']) {
  process.on(event, error => {
    oops(event, error)
    strays.push(Date.now())
    if (strays.length > 20 && strays.at(-1) - strays.at(-21) < 10_000) quit(1)
  })
}

const log = (message, type = 3) => editor.notify('window/logMessage', { type, message: `blood: ${message}` })
const fail = message => Object.assign(new Error(message), { code: -32803 })
const pathOf = uri => {
  try {
    return fileURLToPath(uri)
  } catch {
    return uri
  }
}
const uriOf = p => docs.get(p)?.uri ?? pathToFileURL(p).href

const cache = new WeakMap()
/** Line table of an indexed file, which goes when its text does. */
function lines({ content }) {
  if (!cache.has(content)) cache.set(content, new Lines(content.text))
  return cache.get(content)
}
const location = ({ path: p, s, e }) => {
  const f = checkouts.file(p)
  return f ? { uri: uriOf(p), range: lines(f).range(s, e) } : null
}
const place = d => (d.sig ? { uri: pathToFileURL(d.sig).href, range: { start: { line: d.line, character: 0 }, end: { line: d.line, character: 0 } } } : location(d))

/** Resolves after some milliseconds, without keeping the process alive. */
const after = ms => new Promise(r => setTimeout(r, ms, null).unref())

/** The file and offset a request points at, and the program around it, as far as it has been read. */
function spot(params) {
  const p = pathOf(params.textDocument.uri)
  const ws = checkouts.known(p)
  const file = ws?.files.get(p)
  if (!file) return null
  return { ws, file, offset: params.position ? lines(file).offset(params.position) : 0 }
}

/** The same. Right after a file was opened it waits a moment for the package around it. */
async function at(params) {
  const p = pathOf(params.textDocument.uri)
  const left = (docs.get(p)?.at ?? -Infinity) + PATIENCE.package - performance.now()
  if (left > 0) await Promise.race([checkouts.known(p)?.nearby, after(left)])
  return spot(params)
}

/** The same, for what needs every file: waits for them, though not for ever. */
async function whole(params) {
  await programOf(pathOf(params.textDocument.uri))
  return spot(params)
}

/** The program around a file, once all of it has been read or that takes too long. */
async function programOf(p) {
  const ws = checkouts.known(p)
  await Promise.race([ws?.done, after(PATIENCE.program)])
  return ws
}

// Lifecycle

async function initialize(params) {
  client = params.capabilities ?? {}
  if (client.window?.workDoneProgress) progress = new Progress(editor, 'Indexing Blood')
  const folders = params.workspaceFolders?.map(f => pathOf(f.uri)) ?? []
  if (!folders.length && params.rootUri) folders.push(pathOf(params.rootUri))
  root = folders[0] ?? root
  const [initial, latest] = sourcesOf(params.initializationOptions)
  configure({ initial, latest })
  native = new Native({
    bin, args: nativeArgs, cwd: fs.existsSync(root) ? root : process.cwd(),
    on: { message: (m, rpc) => guard('blood lsp', () => onNative(m, rpc)), ready: resync, down: onDown, log },
  })
  searched = Promise.all(folders.map(f => checkouts.addRoot(f)))
  const started = native.start({ ...params, initializationOptions: initial, capabilities: { ...client, general: { ...client.general, positionEncodings: ['utf-16'] } } })
  started.then(reply => {
    running = reply?.serverInfo?.version
    for (const c of checkouts) pinned(c)
  })
  // Not later than this, however busy it is: what it can do is asked for once it is there.
  const theirs = (await Promise.race([started, after(PATIENCE.native)]))?.capabilities ?? {}
  return {
    serverInfo: { name: 'blood', version: running },
    capabilities: {
      hoverProvider: true,
      definitionProvider: true,
      typeDefinitionProvider: true,
      implementationProvider: true,
      referencesProvider: true,
      documentHighlightProvider: true,
      documentSymbolProvider: true,
      workspaceSymbolProvider: true,
      foldingRangeProvider: true,
      signatureHelpProvider: { triggerCharacters: ['(', ','] },
      inlayHintProvider: true,
      documentFormattingProvider: true,
      documentRangeFormattingProvider: true,
      codeActionProvider: { codeActionKinds: ['quickfix', 'refactor.rewrite'] },
      renameProvider: { prepareProvider: true },
      callHierarchyProvider: true,
      ...theirs,
      positionEncoding: 'utf-16',
      textDocumentSync: { openClose: true, change: 2, save: { includeText: false } },
      completionProvider: {
        ...theirs.completionProvider,
        triggerCharacters: [...new Set(['.', '@', ...(theirs.completionProvider?.triggerCharacters ?? [])])],
        resolveProvider: true,
      },
      workspace: { ...theirs.workspace, workspaceFolders: { supported: true, changeNotifications: true } },
      executeCommandProvider: { commands: ['blood.lintFix', ...(theirs.executeCommandProvider?.commands ?? [])] },
    },
  }
}

const told = new Set()
/** Says once when a program asks for another toolchain than the one that runs. */
function pinned({ root, toolchain }) {
  if (!running || !toolchain || toolchain.replace(/^v/, '') === running || told.has(root)) return
  told.add(root)
  log(`${root} asks for toolchain ${toolchain}, but ${running} is running. Open that folder, or set the \`toolchain\` setting.`, 2)
}

/** Hints given while a program was being read, which may know more types now. */
const early = new WeakSet()
function finished(c) {
  if (early.delete(c)) refreshHints()
  if (!c.unread || large) return
  large = true
  editor.notify('window/showMessage', { type: 2, message: `${path.basename(c.root)} is too large to index whole: ${counted(c)} files are read. References may be incomplete, and most renames are refused.` })
}
let large = false

/** "3,120 of 6,561", of the files of a program. */
const counted = c => [c.total - c.left, c.total].map(n => n.toLocaleString('en')).join(' of ')

/** Why a use of `name`, or something else called `to`, could be in a file we have not read. */
function unseen(ws, name, to) {
  if (ws.busy) return `Still indexing (${counted(ws)} files). Try again in a moment.`
  if (ws.unread) return `Only ${counted(ws)} files are indexed, so a use could be missed`
  const p = [...ws.skipped].find(p => [name, to].some(n => readText(p)?.includes(n)))
  return p && `${path.basename(p)} is too large to index, and \`${name}\` may be used there`
}

const refreshHints = () => client.workspace?.inlayHint?.refreshSupport && editor.request('workspace/inlayHint/refresh')

/** Computes the settings anew, so that one taken away leaves nothing behind, and acts on what changed. */
function configure(changed) {
  const old = settings
  settings = settingsFrom(...Object.values(Object.assign(sources, changed)))
  if (old.lint && !settings.lint) {
    linter.clear()
    diagnostics.clear('lint')
  } else if (!old.lint && settings.lint) for (const p of docs.keys()) lint(p)
  const hints = s => JSON.stringify(s.inlay_hints)
  if (hints(old) !== hints(settings)) refreshHints()
}

function onDown(reason, retrying) {
  log(`${reason}${retrying ? '; restarting' : ''}`, 1)
  if (!retrying) diagnostics.clear('native')
  if (!retrying && !exiting) editor.notify('window/showMessage', { type: 1, message: `${reason}. Completion and navigation still work; diagnostics do not.` })
}

/** Hands a fresh native server every open document. What the last one said is for it to say again. */
function resync() {
  diagnostics.clear('native')
  manuals.clear()
  for (const doc of docs.values()) {
    doc.sent = doc.text
    native.notify('textDocument/didOpen', { textDocument: { uri: doc.uri, languageId: 'blood', version: doc.version, text: doc.text } })
  }
}

async function quit(code) {
  if (exiting) return
  exiting = true
  linter.stop()
  await native?.stop()
  process.exit(code)
}

// Documents

const SEND_DELAY = 120

/** Sends edits the native server has not seen. It takes whole documents, so bursts of typing are merged. */
function flush(doc) {
  clearTimeout(doc.timer)
  doc.timer = null
  if (doc.sent === doc.text) return
  doc.sent = doc.text
  native.notify('textDocument/didChange', { textDocument: { uri: doc.uri, version: doc.version }, contentChanges: [{ text: doc.text }] })
}

function onNotification(method, params) {
  if (method === 'exit') return quit(0)
  if (method === 'initialized') {
    watch()
    return checkPath()
  }
  if (method === '$/cancelRequest') return asked.get(params.id)?.abort()
  if (method === '$/setTrace') return
  if (method === 'textDocument/didChange') return edited(params)
  try {
    note(method, params)
  } finally {
    // Whatever goes wrong here, the compiler's view stays right.
    native?.notify(method, params)
  }
}

function edited(params) {
  const p = pathOf(params.textDocument.uri)
  const doc = docs.get(p)
  if (!doc) return
  for (const c of params.contentChanges) {
    const table = c.range && new Lines(doc.text)
    const edit = [table?.offset(c.range.start) ?? 0, table?.offset(c.range.end) ?? doc.text.length, c.text]
    diagnostics.edited(p, ...edit)
    linter.edited(p, ...edit)
    doc.text = applyChanges(doc.text, [c])
  }
  if (doc.fixed === doc.text) relint(p, doc)
  doc.version = params.textDocument.version
  clearTimeout(doc.timer)
  doc.timer = setTimeout(() => guard('flush', () => flush(doc)), SEND_DELAY)
  checkouts.of(p).set(p, doc.text, true)
}

function note(method, params) {
  if (method === 'workspace/didChangeConfiguration') {
    configure({ latest: own(params.settings) })
  } else if (method === 'textDocument/didOpen') {
    const { uri, version, text } = params.textDocument
    const p = pathOf(uri)
    const doc = { uri, version, text, sent: text, timer: null, fixed: null, at: performance.now() }
    docs.set(p, doc)
    checkouts.opened(p, text)
    lint(p)
  } else if (method === 'textDocument/didSave') {
    const p = pathOf(params.textDocument.uri)
    const doc = docs.get(p)
    if (doc) flush(doc)
    if (isManifest(p)) checkouts.changed([p])
    lint(p, true)
  } else if (method === 'textDocument/didClose') {
    const p = pathOf(params.textDocument.uri)
    const doc = docs.get(p)
    if (doc) flush(doc)
    docs.delete(p)
    linter.forget(p)
    diagnostics.drop(p, 'lint')
    guard('read', () => checkouts.closed(p))
  } else if (method === 'workspace/didChangeWatchedFiles') guard(method, () => onDisk(params.changes))
  else if (method === 'workspace/didChangeWorkspaceFolders') {
    const { added, removed } = params.event
    for (const f of removed) checkouts.removeRoot(pathOf(f.uri))
    for (const f of added) guard(method, () => checkouts.addRoot(pathOf(f.uri)))
  }
}

function watch() {
  if (!client.workspace?.didChangeWatchedFiles?.dynamicRegistration) return
  editor.request('client/registerCapability', {
    registrations: [{ id: 'blood-files', method: 'workspace/didChangeWatchedFiles', registerOptions: { watchers: [{ globPattern: '**/*.blood' }] } }],
  })
}

/** Tasks run in the user's shell, which may not find the `blood` in use here. Says so once, not on every start. */
function checkPath() {
  if (!path.isAbsolute(bin) || !fs.existsSync(bin)) return
  const dirs = (process.env.PATH ?? '').split(path.delimiter)
  if (dirs.some(d => d && fs.existsSync(path.join(d, path.basename(bin))))) return
  const told = path.join(path.dirname(fileURLToPath(import.meta.url)), '.told-about-path')
  if (fs.existsSync(told)) return
  try {
    fs.writeFileSync(told, '')
  } catch {
    return
  }
  editor.notify('window/showMessage', { type: 2, message: `Running, testing and building from Zed needs \`blood\` on your PATH. Add ${path.dirname(bin)} to it.` })
}

async function onDisk(changes) {
  const files = changes.map(c => ({ p: pathOf(c.uri), gone: c.type === 3 })).filter(({ p }) => p.endsWith('.blood'))
  for (const { p, gone } of files) if (gone) diagnostics.drop(p, docs.has(p) ? 'lint' : undefined)
  const manifests = files.map(({ p }) => p).filter(isManifest)
  if (manifests.length) checkouts.changed(manifests)
  for (const { p, gone } of files) if (!docs.has(p)) await checkouts.touched(p, gone)
}

// Diagnostics

function onNative(message, rpc) {
  if (message.id !== undefined) {
    // A request from the native server, for the editor to answer.
    editor.request(message.method, message.params).then(({ result, error }) => rpc.send(error ? { id: message.id, error } : { id: message.id, result: result ?? null }))
  } else if (message.method === 'textDocument/publishDiagnostics') {
    diagnostics.native(pathOf(message.params.uri), message.params.diagnostics)
  } else editor.notify(message.method, message.params)
}

/** Lints a file that is as it was saved, soon or, after a save, first. */
function lint(p, urgent) {
  if (settings.lint && !checkouts.file(p)?.manifest) linter.want(p, urgent)
}

/** After a fix, once the editor shows it. */
function relint(p, doc) {
  doc.fixed = null
  lint(p, true)
}

// Requests

const empty = r => r === null || r === undefined || (Array.isArray(r) && !r.length) || (Array.isArray(r.items) && !r.items.length)

/** Asks the native server when it can do this, with its documents up to date. */
async function ask(capability, method, params, signal, ms) {
  if (!native?.capabilities[capability]) return undefined
  const doc = params.textDocument && docs.get(pathOf(params.textDocument.uri))
  if (doc) flush(doc)
  return native.request(method, params, { signal, ms })
}

/** The native answer, or ours when it has none. When we have one, a busy server is not waited for. */
async function prefer(capability, method, params, signal, ours) {
  // A busy moment can leave us with questions that were taken back before we came to them.
  const mine = Promise.resolve().then(() => (signal.aborted ? null : ours()))
  const theirs = ask(capability, method, params, signal).then(r => (empty(r) ? null : r))
  if (!native?.capabilities[capability]) return mine
  const patience = mine.then(m => (empty(m) ? new Promise(() => {}) : new Promise(r => setTimeout(r, 600, null))))
  return (await Promise.race([theirs, patience])) ?? mine
}

const HANDLERS = {
  async 'textDocument/completion'(params, signal) {
    return prefer('completionProvider', 'textDocument/completion', params, signal, async () => {
      const here = await at(params)
      if (!here) return null
      const snippets = !!client.textDocument?.completion?.completionItem?.snippetSupport
      const { items, isIncomplete, from, to } = complete(here.ws, here.file, here.offset, snippets)
      if (!items.length) return null
      // The edit ends at the cursor: what follows it is the editor's to keep or replace.
      const range = lines(here.file).range(from, Math.min(to, here.offset))
      return { isIncomplete: isIncomplete || here.ws.busy, items: items.map(({ edit, data, ...i }) => ({ ...i, textEdit: { range, newText: edit }, data: data && { ...data, path: here.file.path } })) }
    })
  },

  async 'completionItem/resolve'(item, signal) {
    const theirs = native?.capabilities.completionProvider?.resolveProvider && !item.data?.q ? await native.request('completionItem/resolve', item, { signal }) : null
    if (theirs) return theirs
    const q = item.data?.q
    if (!q || item.documentation) return item
    const d = checkouts.known(item.data.path)?.tables().byQ.get(q)
    const text = d && (await documentation(d))
    return text ? { ...item, documentation: { kind: 'markdown', value: text } } : item
  },

  async 'textDocument/signatureHelp'(params, signal) {
    return prefer('signatureHelpProvider', 'textDocument/signatureHelp', params, signal, async () => {
      const here = await at(params)
      return here && signatureHelp(here.ws, here.file, here.offset)
    })
  },

  async 'textDocument/hover'(params, signal) {
    const here = await at(params)
    const mine = here && nav.hover(here.ws, here.file, here.offset)
    const ours = mine && { contents: mine.contents, range: lines(here.file).range(mine.s, mine.e) }
    // The native server has no locals or fields, and answers with the enclosing item instead.
    if (mine?.sure) return ours
    const theirs = await prefer('hoverProvider', 'textDocument/hover', params, signal, async () => {
      if (mine?.sym.decl?.std) return { ...ours, contents: { kind: 'markdown', value: await documentation(mine.sym.decl) } }
      return ours
    })
    if (theirs?.range && here && !mine) {
      const { start, end } = theirs.range
      if (end.line > start.line && start.line !== params.position.line) return null
    }
    return theirs
  },

  async 'textDocument/definition'(params, signal) {
    return prefer('definitionProvider', 'textDocument/definition', params, signal, async () => {
      const here = await at(params)
      return here && nav.definition(here.ws, here.file, symbolAt(here.ws, here.file, here.offset)).map(place).filter(Boolean)
    })
  },

  async 'textDocument/typeDefinition'(params, signal) {
    return prefer('typeDefinitionProvider', 'textDocument/typeDefinition', params, signal, async () => {
      const here = await at(params)
      return here && nav.typeDefinition(here.ws, here.file, here.offset).map(place).filter(Boolean)
    })
  },

  async 'textDocument/implementation'(params, signal) {
    return prefer('implementationProvider', 'textDocument/implementation', params, signal, async () => {
      const here = await whole(params)
      return here && nav.implementations(here.ws, here.file, here.offset).map(place).filter(Boolean)
    })
  },

  async 'textDocument/references'(params, signal) {
    const until = performance.now() + PATIENCE.search
    return prefer('referencesProvider', 'textDocument/references', params, signal, async () => {
      const here = await whole(params)
      const sym = here && symbolAt(here.ws, here.file, here.offset)
      if (!sym) return null
      const uses = await usesOf(here.ws, here.file, sym, signal, until)
      const own = params.context?.includeDeclaration === false ? nav.definition(here.ws, here.file, sym) : []
      return uses.filter(r => !own.some(d => d.path === r.path && d.s === r.s)).map(location)
    })
  },

  async 'textDocument/documentHighlight'(params, signal) {
    return prefer('documentHighlightProvider', 'textDocument/documentHighlight', params, signal, async () => {
      const here = await at(params)
      const sym = here && symbolAt(here.ws, here.file, here.offset)
      if (!sym) return null
      return nav.shown(nav.referencesIn(here.ws, here.file, sym)).map(r => ({ range: lines(here.file).range(r.s, r.e), kind: 1 }))
    })
  },

  async 'textDocument/prepareCallHierarchy'(params, signal) {
    return prefer('callHierarchyProvider', 'textDocument/prepareCallHierarchy', params, signal, async () => {
      const here = await at(params)
      const d = here && calls.prepare(here.ws, here.file, here.offset)
      return d && [callItem(d, here.file.path)].filter(Boolean)
    })
  },

  async 'callHierarchy/incomingCalls'(params, signal) {
    const until = performance.now() + PATIENCE.search
    return prefer('callHierarchyProvider', 'callHierarchy/incomingCalls', params, signal, async () => {
      const { ws, d, from } = await called(params.item)
      if (!d) return null
      const uses = await usesOf(ws, ws.files.get(from), { kind: 'decl', decl: d, name: d.short, s: d.ns_, e: d.ne }, signal, until)
      return [...calls.incoming(ws, d, uses)].map(([by, at]) => ({ from: callItem(by, from), fromRanges: at.map(r => lines(ws.files.get(by.file)).range(r.s, r.e)) }))
    })
  },

  async 'callHierarchy/outgoingCalls'(params, signal) {
    return prefer('callHierarchyProvider', 'callHierarchy/outgoingCalls', params, signal, async () => {
      const { ws, d, from } = await called(params.item)
      if (!d) return null
      const table = d.file && lines(ws.files.get(d.file))
      return [...calls.outgoing(ws, d)].map(([to, at]) => ({ to: callItem(to, from), fromRanges: at.map(r => table.range(r.s, r.e)) })).filter(c => c.to)
    })
  },

  async 'textDocument/prepareRename'(params, signal) {
    const theirs = await ask('renameProvider', 'textDocument/prepareRename', params, signal)
    if (theirs) return theirs
    const here = await at(params)
    const sym = here && symbolAt(here.ws, here.file, here.offset)
    const refusal = nav.renamable(here?.ws, sym)
    if (refusal) throw fail(refusal)
    return { range: lines(here.file).range(sym.s, sym.e), placeholder: sym.name }
  },

  async 'textDocument/rename'(params, signal) {
    const theirs = await ask('renameProvider', 'textDocument/rename', params, signal)
    if (theirs) return theirs
    let here = await at(params)
    let sym = here && symbolAt(here.ws, here.file, here.offset)
    if (here?.ws.busy && !nav.inOneFile(sym)) {
      here = await whole(params)
      sym = here && symbolAt(here.ws, here.file, here.offset)
    }
    const refusal = nav.renamable(here?.ws, sym) || (!nav.inOneFile(sym) && unseen(here.ws, sym.name, params.newName))
    if (refusal) throw fail(refusal)
    const limits = { signal, until: performance.now() + PATIENCE.search }
    const found = await settle(here.ws, sym, await nav.references(here.ws, here.file, sym, limits), signal)
    const { edits, error } = await nav.rename(here.ws, here.file, sym, params.newName, found, limits)
    if (error) throw fail(error)
    return workspaceEdit(edits)
  },

  async 'textDocument/documentSymbol'(params, signal) {
    return prefer('documentSymbolProvider', 'textDocument/documentSymbol', params, signal, async () => {
      const here = spot(params)
      return here && nav.documentSymbols(here.file, lines(here.file))
    })
  },

  async 'workspace/symbol'(params, signal) {
    return prefer('workspaceSymbolProvider', 'workspace/symbol', params, signal, async () => {
      await searched
      await Promise.race([Promise.all(checkouts.shown().map(c => c.done)), after(PATIENCE.program)])
      return nav.workspaceSymbols(checkouts.shown().flatMap(c => [...c.files.values()]), params.query ?? '').map(({ path: p, s, e, ...x }) => ({ ...x, location: location({ path: p, s, e }) }))
    })
  },

  async 'textDocument/foldingRange'(params, signal) {
    return prefer('foldingRangeProvider', 'textDocument/foldingRange', params, signal, async () => {
      const here = spot(params)
      return here && nav.folds(here.file, lines(here.file))
    })
  },

  async 'textDocument/inlayHint'(params, signal) {
    return prefer('inlayHintProvider', 'textDocument/inlayHint', params, signal, async () => {
      const here = await at(params)
      const want = settings.inlay_hints
      if (!here || (!want.types && !want.arguments)) return null
      if (here.ws.busy) early.add(here.ws)
      const table = lines(here.file)
      return inlayHints(here.ws, here.file, table.offset(params.range.start), table.offset(params.range.end), want).map(h => {
        const position = table.position(h.at)
        return {
          position, label: h.label, kind: h.kind, tooltip: h.tooltip, paddingRight: h.right || undefined,
          textEdits: h.insert ? [{ range: { start: position, end: position }, newText: `: ${h.insert}` }] : undefined,
        }
      })
    })
  },

  async 'textDocument/formatting'(params, signal) {
    return (await ask('documentFormattingProvider', 'textDocument/formatting', params, signal)) ?? formatted(params, () => true)
  },

  async 'textDocument/rangeFormatting'(params, signal) {
    const { start, end } = params.range
    const touches = r => r.start.line <= end.line && (r.end.line > start.line || (r.end.line === start.line && r.end.character > 0))
    return (await ask('documentRangeFormattingProvider', 'textDocument/rangeFormatting', params, signal)) ?? formatted(params, touches)
  },

  async 'textDocument/codeAction'(params, signal) {
    const theirs = (await ask('codeActionProvider', 'textDocument/codeAction', params, signal)) ?? []
    const here = await at(params)
    if (!here || here.file.manifest) return theirs
    const table = lines(here.file)
    const p = here.file.path
    const diagnostics = params.context.diagnostics.map(raw => ({
      raw, code: String(raw.code ?? ''), message: raw.message, s: table.offset(raw.range.start), e: table.offset(raw.range.end), fixable: raw.data?.fixable,
    }))
    const actions = codeActions(here.ws, here.file, table.offset(params.range.start), table.offset(params.range.end), diagnostics)
    return [
      ...theirs,
      ...actions.map(a => ({
        title: a.title, kind: a.kind, isPreferred: a.preferred || undefined, diagnostics: a.diagnostic ? [a.diagnostic] : undefined,
        ...(a.lintFix
          ? { command: { title: a.title, command: 'blood.lintFix', arguments: [uriOf(p)] } }
          : { edit: workspaceEdit(new Map([[p, a.edits]])) }),
      })),
    ]
  },

  async 'workspace/executeCommand'(params, signal) {
    if (params.command !== 'blood.lintFix') return native.request('workspace/executeCommand', params, { signal })
    const p = pathOf(params.arguments[0])
    const doc = docs.get(p)
    const before = readText(p)
    if (doc && lf(before ?? '') !== doc.text) throw fail('Save the file first: `blood lint --fix` works on the saved one')
    const report = await linter.fix(p)
    if (!report?.findings) throw fail(`\`blood lint --fix\` failed. ${String(report?.diagnostics?.[0] ?? '').split('\n')[0]}`.trim())
    const after = readText(p)
    if (after === before) {
      const n = report.findings.length
      if (n) editor.notify('window/showMessage', { type: 3, message: `${n} finding${n > 1 ? 's have' : ' has'} no automatic fix.` })
    } else if (doc) {
      // The findings are about the text before the fix, so the file is linted again when the editor has read it.
      doc.fixed = lf(after ?? '')
      if (doc.text === doc.fixed) relint(p, doc)
    }
    return null
  },
}

/** A declaration as the call hierarchy shows it. `from` is the file whose program it was asked about. */
function callItem(d, from) {
  const at = place(d.std ? { sig: d.sigFile, line: d.sigLine } : { path: d.file, s: d.ns_, e: d.ne })
  if (!at) return null
  const range = d.std ? at.range : lines(checkouts.file(d.file)).range(d.s, d.e)
  return {
    name: d.name, kind: { fn: 12, const: 14 }[d.kind] ?? 24, detail: d.sig, uri: at.uri, range, selectionRange: at.range,
    data: { from, q: d.q, path: d.file, s: d.ns_ },
  }
}

/** The declaration an item stands for, which may have moved since. */
async function called({ data }) {
  const ws = data?.from && (await programOf(data.from))
  if (!ws?.files.has(data.from)) return {}
  const same = ws.files.get(data.path)?.decls.filter(d => d.q === data.q) ?? []
  return { ws, from: data.from, d: same.find(d => d.ns_ === data.s) ?? same[0] ?? ws.tables().byQ.get(data.q) }
}

/** The edits that format a document, one per run of changed lines, of which `keep` picks some. */
async function formatted(params, keep) {
  const here = spot(params)
  if (!here || !settings.format) return null
  const { text } = here.file
  const { insertSpaces, tabSize } = params.options ?? {}
  const next = format(text, ' '.repeat(tabSize || 4), insertSpaces === false)
  if (next === null || next === text) return null
  const table = lines(here.file)
  return lineEdits(text, next).map(([s, e, newText]) => ({ range: table.range(s, e), newText })).filter(e => keep(e.range))
}

/** Every use of a symbol, or as many as there is time for. */
async function usesOf(ws, file, sym, signal, until) {
  const found = await nav.references(ws, file, sym, { signal, until })
  if (found.gaveUp && !signal.aborted) log(`stopped looking for uses of ${sym.name} after ${PATIENCE.search / 1000} s; there may be more`, 2)
  return nav.shown(await settle(ws, sym, found, signal))
}

/** Splits same-named identifiers we could not place into uses and strangers, by asking the compiler where each is defined. */
async function settle(ws, sym, found, signal) {
  sym = shared(ws, sym)
  if (signal.aborted || !found.unsure.length || !native?.up || !native.capabilities.definitionProvider || found.unsure.length > 400) return found
  const targets = nav.definition(ws, { path: sym.local ? found.sure[0]?.path : '' }, sym)
  const rest = []
  await Promise.all(
    found.unsure.map(async u => {
      const f = ws.files.get(u.path)
      const reply = await ask('definitionProvider', 'textDocument/definition', { textDocument: { uri: uriOf(u.path) }, position: lines(f).position(u.s) }, signal, 3000)
      const hits = [reply ?? []].flat()
      if (!hits.length) return rest.push(u)
      const same = hits.some(h => {
        const g = ws.files.get(pathOf(h.uri ?? h.targetUri))
        const r = h.targetSelectionRange ?? h.range
        return g && targets.some(t => t.path === g.path && lines(g).offset(r.start) <= t.s && t.e <= Math.max(lines(g).offset(r.end), t.e))
          && new Infer(ws, g).declAt(lines(g).offset(r.start))?.q === (sym.decl ?? sym.owner)?.q
      })
      if (same) found.sure.push({ ...u, sym })
    }),
  )
  return { ...found, unsure: rest }
}

const manuals = new Map()
/** Signature and doc of a declaration. The library's docs live in the compiler; ask it once per name. */
async function documentation(d) {
  const { block, signature } = await import('./render.mjs')
  const own = block(signature(d), d.doc).value
  if (!d.std) return own
  if (!manuals.has(d.q)) {
    manuals.set(d.q, run(bin, ['show', '--sig', '--docs', d.q], root, 8000).then(({ ok, stdout }) => {
      if (!ok) return ''
      // The signature comes first; everything after it is prose.
      const text = stdout.trim().split('\n')
      const from = text.findIndex(l => !/^(pub |priv |linear |shareable |extern )*(fn|struct|enum|trait|service|layer|bundle|const|type) |^[ })]/.test(l))
      return from < 0 ? '' : text.slice(from).join('\n').trim()
    }))
  }
  const text = await manuals.get(d.q)
  return text ? block(signature(d), text).value : own
}

function workspaceEdit(edits) {
  const changes = {}
  for (const [p, list] of edits) {
    const table = lines(checkouts.file(p))
    changes[uriOf(p)] = list.map(([s, e, newText]) => ({ range: table.range(s, e), newText }))
  }
  return { changes }
}

async function onRequest(method, params, signal) {
  if (method === 'initialize') return initialize(params)
  if (method === 'shutdown') {
    // Not left for `exit`: the editor may end this process right after it.
    linter.stop()
    await native?.stop()
    return null
  }
  if (HANDLERS[method]) return HANDLERS[method](params, signal)
  const doc = params.textDocument && docs.get(pathOf(params.textDocument.uri))
  if (doc) flush(doc)
  if (!native?.up) return null
  const reply = await native.rpc.request(method, params, signal)
  if (reply.error) throw Object.assign(new Error(reply.error.message), { code: reply.error.code })
  return reply.result
}
