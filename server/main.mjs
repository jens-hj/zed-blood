// Blood language server for Zed: runs the toolchain's own `blood lsp`, passes on everything it answers, and
// fills in what it does not do yet. A capability the native server gains later wins over the one here.
//
//   node main.mjs --blood /path/to/blood [-- extra `blood` arguments]
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { codeActions } from './actions.mjs'
import { complete, signatureHelp } from './complete.mjs'
import { format } from './format.mjs'
import { inlayHints } from './hints.mjs'
import { Infer } from './infer.mjs'
import * as nav from './navigate.mjs'
import { Native, run, skillDir } from './native.mjs'
import { symbolAt } from './resolve.mjs'
import { Connection } from './rpc.mjs'
import { applyChanges, lineEdits, Lines } from './text.mjs'
import { Workspace } from './workspace.mjs'

const argv = process.argv.slice(2)
const flag = argv.indexOf('--blood')
const bin = flag >= 0 ? argv[flag + 1] : (process.env.BLOOD ?? 'blood')
const dashes = argv.indexOf('--')
const nativeArgs = dashes >= 0 ? argv.slice(dashes + 1) : ['lsp']

const settings = { lint: true, format: true, inlay_hints: { types: true, arguments: true } }
const ws = new Workspace({ log: m => log(m, 2) })
/** Open documents: `{uri, version, text, sent, lint, timer}`, keyed by path. */
const docs = new Map()
/** What the native server last said about each file. */
const reports = new Map()
let native = null
let root = process.cwd()
let client = {}
let exiting = false
let indexed = () => {}
const ready = new Promise(resolve => {
  indexed = resolve
})

const editor = new Connection(process.stdin, process.stdout, message => {
  if (message.method === undefined) return
  if (message.id === undefined) return guard(message.method, () => onNotification(message.method, message.params ?? {}))
  onRequest(message.method, message.params ?? {}).then(
    result => editor.send({ id: message.id, result: result ?? null }),
    error => editor.send({ id: message.id, error: { code: error.code ?? -32603, message: error.message } }),
  )
})
process.stdin.on('end', () => quit(1))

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
/** Line table of an indexed file. */
function lines(file) {
  if (!cache.has(file)) cache.set(file, new Lines(file.text))
  return cache.get(file)
}
const location = ({ path: p, s, e }) => {
  const f = ws.files.get(p)
  return f ? { uri: uriOf(p), range: lines(f).range(s, e) } : null
}
const place = d => (d.sig ? { uri: pathToFileURL(d.sig).href, range: { start: { line: d.line, character: 0 }, end: { line: d.line, character: 0 } } } : location(d))

/** The indexed file and offset a request points at. */
async function at(params) {
  await ready
  const file = ws.files.get(pathOf(params.textDocument.uri))
  if (!file) return null
  return { file, offset: params.position ? lines(file).offset(params.position) : 0 }
}

// Lifecycle

async function initialize(params) {
  client = params.capabilities ?? {}
  const folders = params.workspaceFolders?.map(f => pathOf(f.uri)) ?? []
  if (!folders.length && params.rootUri) folders.push(pathOf(params.rootUri))
  root = folders[0] ?? root
  configure(params.initializationOptions)
  native = new Native({
    bin, args: nativeArgs, cwd: fs.existsSync(root) ? root : process.cwd(),
    on: { message: (m, rpc) => guard('blood lsp', () => onNative(m, rpc)), ready: resync, down: onDown, log },
  })
  const [reply] = await Promise.all([
    native.start({ ...params, capabilities: { ...client, general: { ...client.general, positionEncodings: ['utf-16'] } } }),
    index(folders),
  ])
  const theirs = reply?.capabilities ?? {}
  return {
    serverInfo: { name: 'blood', version: reply?.serverInfo?.version },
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
      ...theirs,
      positionEncoding: 'utf-16',
      textDocumentSync: { openClose: true, change: 2, save: { includeText: false } },
      completionProvider: {
        ...theirs.completionProvider,
        triggerCharacters: [...new Set(['.', '@', ...(theirs.completionProvider?.triggerCharacters ?? [])])],
        resolveProvider: true,
      },
      executeCommandProvider: { commands: ['blood.lintFix', ...(theirs.executeCommandProvider?.commands ?? [])] },
    },
  }
}

async function index(folders) {
  await ws.load(folders)
  loadLibrary()
  indexed()
}

function loadLibrary() {
  let pinned
  for (const f of ws.files.values()) if (f.manifest) pinned ??= /\btoolchain:\s*"v?([\w.-]+)"/.exec(f.text)?.[1]
  const dir = skillDir(bin, pinned)
  if (dir) ws.loadLibrary(dir)
  else log('no std.sig next to the toolchain; standard library completions are off', 2)
}

function configure(options) {
  const o = options?.blood ?? options
  if (!o || typeof o !== 'object') return
  if (typeof o.lint === 'boolean') settings.lint = o.lint
  if (typeof o.format === 'boolean') settings.format = o.format
  if (typeof o.inlay_hints === 'object') Object.assign(settings.inlay_hints, o.inlay_hints)
}

function onDown(reason, retrying) {
  log(`${reason}${retrying ? '; restarting' : ''}`, 1)
  if (!retrying && !exiting) editor.notify('window/showMessage', { type: 1, message: `${reason}. Completion and navigation still work; diagnostics do not.` })
}

/** Hands a fresh native server every open document. */
function resync() {
  for (const doc of docs.values()) {
    doc.sent = doc.text
    native.notify('textDocument/didOpen', { textDocument: { uri: doc.uri, languageId: 'blood', version: doc.version, text: doc.text } })
  }
}

async function quit(code) {
  if (exiting) return
  exiting = true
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
  if (method === '$/cancelRequest' || method === '$/setTrace') return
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
    if (c.range) {
      const table = new Lines(doc.text)
      shift(doc, table.offset(c.range.start), table.offset(c.range.end), c.text.length)
    } else doc.lint = []
    doc.text = applyChanges(doc.text, [c])
  }
  doc.version = params.textDocument.version
  clearTimeout(doc.timer)
  doc.timer = setTimeout(() => guard('flush', () => flush(doc)), SEND_DELAY)
  ws.set(p, doc.text, true)
}

function note(method, params) {
  if (method === 'workspace/didChangeConfiguration') {
    configure(params.settings)
    if (client.workspace?.inlayHint?.refreshSupport) editor.request('workspace/inlayHint/refresh')
  } else if (method === 'textDocument/didOpen') {
    const { uri, version, text } = params.textDocument
    const p = pathOf(uri)
    const doc = { uri, version, text, sent: text, lint: [], timer: null }
    docs.set(p, doc)
    ws.set(p, text, true)
    guard('lint', () => ready.then(() => lint(p)))
  } else if (method === 'textDocument/didSave') {
    const p = pathOf(params.textDocument.uri)
    const doc = docs.get(p)
    if (doc) flush(doc)
    if (ws.files.get(p)?.manifest) loadLibrary()
    guard('lint', () => lint(p))
  } else if (method === 'textDocument/didClose') {
    const p = pathOf(params.textDocument.uri)
    const doc = docs.get(p)
    if (doc) flush(doc)
    docs.delete(p)
    const file = ws.files.get(p)
    if (file) file.open = false
    guard('read', () => ws.read(p))
  } else if (method === 'workspace/didChangeWatchedFiles') guard(method, () => onDisk(params.changes))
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
  let manifest = false
  for (const c of changes) {
    const p = pathOf(c.uri)
    if (!p.endsWith('.blood') || docs.has(p)) continue
    manifest ||= !!ws.files.get(p)?.manifest
    if (c.type === 3) ws.remove(p)
    else await ws.read(p)
    manifest ||= !!ws.files.get(p)?.manifest
  }
  if (manifest) loadLibrary()
}

// Diagnostics

function onNative(message, rpc) {
  if (message.id !== undefined) {
    // A request from the native server, for the editor to answer.
    editor.request(message.method, message.params).then(({ result, error }) => rpc.send(error ? { id: message.id, error } : { id: message.id, result: result ?? null }))
  } else if (message.method === 'textDocument/publishDiagnostics') {
    const p = pathOf(message.params.uri)
    reports.set(p, message.params.diagnostics.map(tidy))
    publish(p)
  } else editor.notify(message.method, message.params)
}

/** `rejected type_mismatch: expected ..` repeats the code the editor shows next to the message. */
function tidy(d) {
  let message = d.message.replace(/^rejected [\w-]+: /, '')
  if (d.code === 'missing_struct_field' && /^[\w, `]+$/.test(message)) message = `missing struct field${message.includes(',') ? 's' : ''}: ${message}`
  return { ...d, message }
}

function publish(p) {
  const doc = docs.get(p)
  const out = [...(reports.get(p) ?? [])]
  if (doc?.lint.length) {
    const table = new Lines(doc.text)
    for (const f of doc.lint) {
      out.push({
        range: table.range(f.s, f.e), severity: f.severity === 'warning' ? 2 : 4, code: f.rule, source: 'blood lint',
        message: f.suggestion ? `${f.message}\n${f.suggestion}` : f.message, tags: /^unused|^dead|unreachable/.test(f.rule) ? [1] : undefined,
        data: { fixable: f.fixable },
      })
    }
  }
  editor.notify('textDocument/publishDiagnostics', { uri: uriOf(p), diagnostics: out })
}

/** Moves findings along with an edit, and drops the ones it touches. */
function shift(doc, s, e, length) {
  if (!doc.lint.length) return
  const by = length - (e - s)
  doc.lint = doc.lint.filter(f => f.e < s || f.s > e || (f.s === e && s !== e)).map(f => (f.s >= e ? { ...f, s: f.s + by, e: f.e + by } : f))
}

/** Lints one saved file, unless it has errors or unsaved edits. */
async function lint(p) {
  const doc = docs.get(p)
  if (!settings.lint || !doc || ws.files.get(p)?.manifest) return
  if (doc.linting) {
    doc.again = true
    return
  }
  doc.linting = true
  try {
    do {
      doc.again = false
      const text = doc.text
      const { stdout } = await run(bin, ['lint', '--json', p], path.dirname(p))
      let findings
      try {
        findings = JSON.parse(stdout).findings
      } catch {
        findings = []
      }
      if (doc.text !== text || docs.get(p) !== doc) break
      doc.lint = (findings ?? []).map(f => locate(f, p, text)).filter(Boolean)
      publish(p)
    } while (doc.again)
  } finally {
    doc.linting = false
  }
}

/** Gives a finding offsets: its own span, or the name of the definition it is about. */
function locate(f, p, text) {
  if (f.span) {
    const bytes = Buffer.from(text)
    const s = bytes.toString('utf8', 0, f.span.byte_lo).length
    return p.endsWith(path.normalize(f.span.file)) ? { ...f, s, e: s + bytes.toString('utf8', f.span.byte_lo, f.span.byte_hi).length } : null
  }
  const d = ws.files.get(p)?.decls.find(d => d.q === f.def_name)
  return d ? { ...f, s: d.ns_, e: d.ne } : null
}

// Requests

const empty = r => r === null || r === undefined || (Array.isArray(r) && !r.length) || (Array.isArray(r.items) && !r.items.length)

/** Asks the native server when it can do this, with its documents up to date. */
async function ask(capability, method, params, ms) {
  if (!native?.capabilities[capability]) return undefined
  const doc = params.textDocument && docs.get(pathOf(params.textDocument.uri))
  if (doc) flush(doc)
  return native.request(method, params, ms)
}

/** The native answer, or ours when it has none. When we have one, a busy server is not waited for. */
async function prefer(capability, method, params, ours) {
  const mine = Promise.resolve().then(ours)
  const theirs = ask(capability, method, params).then(r => (empty(r) ? null : r))
  if (!native?.capabilities[capability]) return mine
  const patience = mine.then(m => (empty(m) ? new Promise(() => {}) : new Promise(r => setTimeout(r, 600, null))))
  return (await Promise.race([theirs, patience])) ?? mine
}

const HANDLERS = {
  async 'textDocument/completion'(params) {
    return prefer('completionProvider', 'textDocument/completion', params, async () => {
      const here = await at(params)
      if (!here) return null
      const snippets = !!client.textDocument?.completion?.completionItem?.snippetSupport
      const { items, isIncomplete, from, to } = complete(ws, here.file, here.offset, snippets)
      if (!items.length) return null
      // The edit ends at the cursor: what follows it is the editor's to keep or replace.
      const range = lines(here.file).range(from, Math.min(to, here.offset))
      return { isIncomplete, items: items.map(({ edit, ...i }) => ({ ...i, textEdit: { range, newText: edit } })) }
    })
  },

  async 'completionItem/resolve'(item) {
    const theirs = native?.capabilities.completionProvider?.resolveProvider && !item.data?.q ? await native.request('completionItem/resolve', item) : null
    if (theirs) return theirs
    const q = item.data?.q
    if (!q || item.documentation) return item
    const d = ws.tables().byQ.get(q)
    const text = d && (await documentation(d))
    return text ? { ...item, documentation: { kind: 'markdown', value: text } } : item
  },

  async 'textDocument/signatureHelp'(params) {
    return prefer('signatureHelpProvider', 'textDocument/signatureHelp', params, async () => {
      const here = await at(params)
      return here && signatureHelp(ws, here.file, here.offset)
    })
  },

  async 'textDocument/hover'(params) {
    const here = await at(params)
    const mine = here && nav.hover(ws, here.file, here.offset)
    const ours = mine && { contents: mine.contents, range: lines(here.file).range(mine.s, mine.e) }
    // The native server has no locals or fields, and answers with the enclosing item instead.
    if (mine?.sure) return ours
    const theirs = await prefer('hoverProvider', 'textDocument/hover', params, async () => {
      if (mine?.sym.decl?.std) return { ...ours, contents: { kind: 'markdown', value: await documentation(mine.sym.decl) } }
      return ours
    })
    if (theirs?.range && here && !mine) {
      const { start, end } = theirs.range
      if (end.line > start.line && start.line !== params.position.line) return null
    }
    return theirs
  },

  async 'textDocument/definition'(params) {
    return prefer('definitionProvider', 'textDocument/definition', params, async () => {
      const here = await at(params)
      return here && nav.definition(ws, here.file, symbolAt(ws, here.file, here.offset)).map(place).filter(Boolean)
    })
  },

  async 'textDocument/typeDefinition'(params) {
    return prefer('typeDefinitionProvider', 'textDocument/typeDefinition', params, async () => {
      const here = await at(params)
      return here && nav.typeDefinition(ws, here.file, here.offset).map(place).filter(Boolean)
    })
  },

  async 'textDocument/implementation'(params) {
    return prefer('implementationProvider', 'textDocument/implementation', params, async () => {
      const here = await at(params)
      return here && nav.implementations(ws, here.file, here.offset).map(place).filter(Boolean)
    })
  },

  async 'textDocument/references'(params) {
    return prefer('referencesProvider', 'textDocument/references', params, async () => {
      const here = await at(params)
      const sym = here && symbolAt(ws, here.file, here.offset)
      if (!sym) return null
      const found = await settle(sym, nav.references(ws, here.file, sym))
      const own = params.context?.includeDeclaration === false ? nav.definition(ws, here.file, sym) : []
      return found.sure.filter(r => !own.some(d => d.path === r.path && d.s === r.s)).map(location)
    })
  },

  async 'textDocument/documentHighlight'(params) {
    return prefer('documentHighlightProvider', 'textDocument/documentHighlight', params, async () => {
      const here = await at(params)
      const sym = here && symbolAt(ws, here.file, here.offset)
      if (!sym) return null
      const only = { files: new Map([[here.file.path, here.file]]), tables: () => ws.tables() }
      Object.setPrototypeOf(only, ws)
      return nav.references(only, here.file, sym).sure.map(r => ({ range: lines(here.file).range(r.s, r.e), kind: 1 }))
    })
  },

  async 'textDocument/prepareRename'(params) {
    const theirs = await ask('renameProvider', 'textDocument/prepareRename', params)
    if (theirs) return theirs
    const here = await at(params)
    const sym = here && symbolAt(ws, here.file, here.offset)
    const refusal = nav.renamable(sym)
    if (refusal) throw fail(refusal)
    return { range: lines(here.file).range(sym.s, sym.e), placeholder: sym.name }
  },

  async 'textDocument/rename'(params) {
    const theirs = await ask('renameProvider', 'textDocument/rename', params)
    if (theirs) return theirs
    const here = await at(params)
    const sym = here && symbolAt(ws, here.file, here.offset)
    const refusal = nav.renamable(sym)
    if (refusal) throw fail(refusal)
    const found = await settle(sym, nav.references(ws, here.file, sym))
    const { edits, error } = nav.rename(ws, here.file, sym, params.newName, found)
    if (error) throw fail(error)
    return workspaceEdit(edits)
  },

  async 'textDocument/documentSymbol'(params) {
    return prefer('documentSymbolProvider', 'textDocument/documentSymbol', params, async () => {
      const here = await at(params)
      return here && nav.documentSymbols(here.file, lines(here.file))
    })
  },

  async 'workspace/symbol'(params) {
    return prefer('workspaceSymbolProvider', 'workspace/symbol', params, async () => {
      await ready
      return nav.workspaceSymbols(ws, params.query ?? '').map(({ path: p, s, e, ...x }) => ({ ...x, location: location({ path: p, s, e }) }))
    })
  },

  async 'textDocument/foldingRange'(params) {
    return prefer('foldingRangeProvider', 'textDocument/foldingRange', params, async () => {
      const here = await at(params)
      return here && nav.folds(here.file, lines(here.file))
    })
  },

  async 'textDocument/inlayHint'(params) {
    return prefer('inlayHintProvider', 'textDocument/inlayHint', params, async () => {
      const here = await at(params)
      const want = settings.inlay_hints
      if (!here || (!want.types && !want.arguments)) return null
      const table = lines(here.file)
      return inlayHints(ws, here.file, table.offset(params.range.start), table.offset(params.range.end), want).map(h => {
        const position = table.position(h.at)
        return {
          position, label: h.label, kind: h.kind, tooltip: h.tooltip, paddingRight: h.right || undefined,
          textEdits: h.insert ? [{ range: { start: position, end: position }, newText: `: ${h.insert}` }] : undefined,
        }
      })
    })
  },

  async 'textDocument/formatting'(params) {
    return (await ask('documentFormattingProvider', 'textDocument/formatting', params)) ?? formatted(params, () => true)
  },

  async 'textDocument/rangeFormatting'(params) {
    const { start, end } = params.range
    const touches = r => r.start.line <= end.line && (r.end.line > start.line || (r.end.line === start.line && r.end.character > 0))
    return (await ask('documentRangeFormattingProvider', 'textDocument/rangeFormatting', params)) ?? formatted(params, touches)
  },

  async 'textDocument/codeAction'(params) {
    const theirs = (await ask('codeActionProvider', 'textDocument/codeAction', params)) ?? []
    const here = await at(params)
    if (!here || here.file.manifest) return theirs
    const table = lines(here.file)
    const p = here.file.path
    const diagnostics = params.context.diagnostics.map(raw => ({
      raw, code: String(raw.code ?? ''), message: raw.message, s: table.offset(raw.range.start), e: table.offset(raw.range.end), fixable: raw.data?.fixable,
    }))
    const actions = codeActions(ws, here.file, table.offset(params.range.start), table.offset(params.range.end), diagnostics)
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

  async 'workspace/executeCommand'(params) {
    if (params.command !== 'blood.lintFix') return native.request('workspace/executeCommand', params)
    const p = pathOf(params.arguments[0])
    const doc = docs.get(p)
    if (doc && fs.readFileSync(p, 'utf8') !== doc.text) throw fail('Save the file first: `blood lint --fix` works on the saved one')
    const { ok, stderr, stdout } = await run(bin, ['lint', '--fix', p], path.dirname(p))
    if (!ok) throw fail((stderr || stdout).trim().split('\n').at(-1) || '`blood lint --fix` failed')
    return null
  },
}

/** The edits that format a document, one per run of changed lines, of which `keep` picks some. */
async function formatted(params, keep) {
  const here = await at(params)
  if (!here || !settings.format) return null
  const { text } = here.file
  const unit = params.options?.insertSpaces === false ? 4 : (params.options?.tabSize ?? 4)
  const next = format(text, ' '.repeat(unit))
  if (next === null || next === text) return null
  const table = lines(here.file)
  return lineEdits(text, next).map(([s, e, newText]) => ({ range: table.range(s, e), newText })).filter(e => keep(e.range))
}

/** Splits same-named identifiers we could not place into uses and strangers, by asking the compiler where each is defined. */
async function settle(sym, found) {
  if (!found.unsure.length || !native?.up || !native.capabilities.definitionProvider || found.unsure.length > 400) return found
  const targets = nav.definition(ws, { path: sym.local ? found.sure[0]?.path : '' }, sym)
  const rest = []
  await Promise.all(
    found.unsure.map(async u => {
      const f = ws.files.get(u.path)
      const reply = await ask('definitionProvider', 'textDocument/definition', { textDocument: { uri: uriOf(u.path) }, position: lines(f).position(u.s) }, 3000)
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
  return { sure: found.sure, unsure: rest }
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
    const table = lines(ws.files.get(p))
    changes[uriOf(p)] = list.map(([s, e, newText]) => ({ range: table.range(s, e), newText }))
  }
  return { changes }
}

async function onRequest(method, params) {
  if (method === 'initialize') return initialize(params)
  if (method === 'shutdown') return null
  if (HANDLERS[method]) return HANDLERS[method](params)
  const doc = params.textDocument && docs.get(pathOf(params.textDocument.uri))
  if (doc) flush(doc)
  if (!native?.up) return null
  const reply = await native.rpc.request(method, params)
  if (reply.error) throw Object.assign(new Error(reply.error.message), { code: reply.error.code })
  return reply.result
}
