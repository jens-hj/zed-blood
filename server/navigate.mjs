import { collision } from './collide.mjs'
import { KEYWORDS, identifiers } from './lexer.mjs'
import { Infer } from './infer.mjs'
import { enclosing, keyOf, Point, symbolAt, symbolOf } from './resolve.mjs'
import { block, signature, typeText } from './render.mjs'

const word = /^(r#)?[A-Za-z_]\w*$/

/** What our own index can say about the name at `offset`. `sure` means it beats the compiler's answer. */
export function hover(ws, file, offset) {
  const sym = symbolAt(ws, file, offset)
  if (!sym) return null
  const at = value => ({ contents: value, s: sym.s, e: sym.e, sym })
  if (sym.kind === 'local' || sym.kind === 'param') {
    const l = sym.local
    const mode = l.mode && l.mode !== 'view' ? l.mode + ' ' : ''
    const type = l.type ? `: ${typeText(l.type.mode === l.mode ? { ...l.type, mode: '' } : l.type)}` : ''
    return { ...at(block(`${l.param ? mode : 'let '}${sym.name}${type}`, l.param ? 'Parameter' : '')), sure: true }
  }
  if (sym.kind === 'field') {
    const f = sym.field
    const owner = sym.owner.q + (sym.variant ? '.' + sym.variant.name : '')
    const text = f.text?.includes(':') ? f.text.replace(/\s*\n\s*/g, ' ') : `${f.name}: ${typeText(f.type)}`
    const generic = sym.type && f.type && typeText(sym.type) !== typeText(f.type) && /<|^[A-Z]\w?$/.test(typeText(f.type)) ? `Here: \`${typeText(sym.type)}\`` : ''
    return { ...at(block(text, [`Field of \`${owner}\``, generic, f.doc].filter(Boolean).join('\n\n'))), sure: true }
  }
  if (sym.kind === 'variant') return { ...at(block(`${sym.owner.q}.${sym.variant.text}`, sym.variant.doc)), sure: true }
  if (sym.kind === 'namespace') return { ...at(block(`namespace ${sym.q}`)), sure: true }
  if (sym.kind === 'builtin') {
    if (sym.tparam) return { ...at(block(`<${sym.name}${sym.tparam.bounds.length ? `: ${sym.tparam.bounds.join(' + ')}` : ''}>`, 'Type parameter')), sure: true }
    return at(block(`${sym.name}: ${typeText(sym.type)}`))
  }
  return at(block(signature(sym.decl), sym.decl.doc))
}

/** Places a symbol is declared, as `{path, s, e}`; library items carry the line of the signature list instead. */
export function definition(ws, file, sym) {
  if (!sym) return []
  if (sym.kind === 'local') return [{ path: file.path, s: sym.local.s, e: sym.local.e }]
  if (sym.kind === 'param') return [{ path: sym.decl.file, s: sym.local.s, e: sym.local.e, decl: sym.decl }]
  if (sym.kind === 'field') return place(sym.owner, sym.field)
  if (sym.kind === 'variant') return place(sym.owner, sym.variant)
  if (sym.kind === 'decl') return place(sym.decl, { s: sym.decl.ns_, e: sym.decl.ne })
  if (sym.kind === 'namespace') {
    const out = []
    const within = q => q === sym.q || q.startsWith(sym.q + '.')
    for (const f of ws.files.values()) {
      const first = f.decls.find(d => within(d.ns) || within(d.owner))
      if (first) out.push({ path: f.path, s: first.ns_, e: first.ne })
    }
    return out.slice(0, 50)
  }
  return []
}

function place(d, { s, e }) {
  if (d.std) return [{ sig: d.sigFile, line: d.sigLine }]
  return d.file && s !== undefined ? [{ path: d.file, s, e }] : []
}

/** The declaration of the type the name has. */
export function typeDefinition(ws, file, offset) {
  const p = new Point(ws, file, offset)
  const sym = symbolAt(ws, file, offset, p)
  if (!sym) return []
  const t = sym.type ?? (sym.kind === 'decl' ? sym.decl.ret ?? sym.decl.type : null) ?? (sym.kind === 'variant' ? { p: sym.owner.q, a: [] } : null)
  const from = sym.kind === 'decl' ? sym.decl : sym.kind === 'field' && !sym.type?.p?.includes('.') ? sym.owner : p.cx
  // `Option<Line>` and `[Line]` lead to `Line`.
  const inner = x => {
    const d = p.infer.typeDecl(x, from) ?? p.infer.typeDecl(x, p.cx)
    if (d && !d.std) return d
    for (const a of [...(x?.a ?? []), ...(x?.tuple ?? []), x?.slice].filter(Boolean)) {
      const r = inner(a)
      if (r && !r.std) return r
    }
    return d
  }
  const d = inner(t)
  return d ? place(d, { s: d.ns_, e: d.ne }) : []
}

/** Impls of a trait, layers of a service, or one function's bodies in them. */
export function implementations(ws, file, offset) {
  const sym = symbolAt(ws, file, offset)
  if (sym?.kind !== 'decl') return []
  const d = sym.decl
  const owner = d.kind === 'trait' || d.kind === 'service' ? d : ws.tables().byQ.get(d.owner)
  const op = owner === d ? '' : d.short
  const out = []
  for (const f of ws.files.values()) {
    for (const x of f.decls) {
      const names = x.kind === 'impl' ? [x.trait] : x.kind === 'layer' ? x.services : []
      const type = !op && x.kind === 'impl' && (d.kind === 'struct' || d.kind === 'enum') && ws.head(x.target, x) === d.q
      if (!type && (!owner || !names.some(n => ws.resolveFrom(n, x) === owner))) continue
      if (!op || type) out.push({ path: f.path, s: x.ns_, e: x.kind === 'impl' ? x.ns_ + 4 : x.ne })
      else for (const m of f.decls) if (m.parent === x && m.short === op) out.push({ path: f.path, s: m.ns_, e: m.ne })
    }
  }
  return out
}

/**
 * Every use of `sym`. `unsure` holds same-named identifiers our index cannot place; the caller may ask the compiler.
 * @returns {{sure: {path: string, s: number, e: number, sym: any}[], unsure: {path: string, s: number, e: number}[]}}
 */
export function references(ws, file, sym) {
  const sure = []
  const unsure = []
  const key = keyOf(sym, file)
  if (!key) return { sure, unsure }
  const name = sym.name.replace(/^r#/, '')
  const local = inOneFile(sym)
  // A parameter is seen from outside only where a call names it: `f(count: 1)`.
  const home = sym.kind === 'param' ? sym.decl.file : sym.kind === 'local' ? file.path : null
  const fn = sym.kind === 'param' ? sym.decl : sym.local?.param ? file.decls.find(d => d.params.some(p => p.s === sym.local.s)) : null
  const named = home && new RegExp(`\\b${name}\\s*:`)
  for (const f of local ? [ws.files.get(file.path) ?? file] : ws.files.values()) {
    if (f.manifest || !f.text.includes(name)) continue
    const outside = home && f.path !== home
    if (outside && !named.test(f.text)) continue
    const within = local ? new Infer(ws, f).declAt(sym.local.s) : null
    for (const t of identifiers(f.all)) {
      if (t.t !== name && t.t !== 'r#' + name) continue
      if (outside && !/^\s*:/.test(f.text.slice(t.e, t.e + 20))) continue
      if (within && (t.s < within.s || t.e > within.e)) continue
      const p = new Point(ws, f, t.s + 1)
      if (p.inString) continue
      const i = p.name()
      const s = i < 0 ? null : symbolOf(p, i)
      if (s && keyOf(s, f) === key) sure.push({ path: f.path, s: t.s, e: t.e, sym: s })
      else if (s && (s.kind === 'field' || s.kind === 'local') && s.local && s.field && keyOf({ ...s, kind: s.kind === 'field' ? 'local' : 'field' }, f) === key) {
        // `Line { id }`: one word, two meanings.
        sure.push({ path: f.path, s: t.s, e: t.e, sym: s, shorthand: true })
      } else if (!s && !KEYWORDS.has(t.t) && plausible(p, i, sym, fn)) unsure.push({ path: f.path, s: t.s, e: t.e })
    }
  }
  return { sure, unsure }
}

/** Whether a symbol is known only where it is declared. A parameter is not: calls may name it. */
export const inOneFile = sym => sym?.kind === 'local' && !sym.local.param

/** Whether an unplaced name could still be the symbol, judging by what stands around it. `fn` is whose parameter it is. */
function plausible(p, i, sym, fn) {
  const dotted = p.ts[i - 1]?.t === '.'
  if (sym.kind === 'local' || sym.kind === 'param') {
    if (p.ts[i + 1]?.t !== ':') return !dotted && (!fn || (p.file.path === fn.file && fn.s <= p.ts[i].s && p.ts[i].e <= fn.e))
    // A field, unless it is an argument by name.
    const b = enclosing(p.ts, i)
    return !!fn && b > 0 && p.ts[b].t === '(' && p.ts[b - 1].t === fn.short
  }
  if (sym.kind === 'field') return dotted || p.ts[i + 1]?.t === ':' || p.ts[i - 1]?.t === '{' || p.ts[i - 1]?.t === ','
  if (sym.kind === 'variant') return true
  return true
}

/** Text edits for a rename, or a message saying why it is refused. */
export function rename(ws, file, sym, to, found) {
  if (!word.test(to) || (KEYWORDS.has(to) && !to.startsWith('r#'))) return { error: `\`${to}\` is not a valid name` }
  const refusal = renamable(sym)
  if (refusal) return { error: refusal }
  const where = ({ path, s }) => `${path.split(/[\\/]/).at(-1)}:${ws.files.get(path).text.slice(0, s).split('\n').length}`
  if (found.unsure.length) {
    return { error: `Cannot rename safely: \`${sym.name}\` at ${where(found.unsure[0])}${found.unsure.length > 1 ? ` and ${found.unsure.length - 1} more` : ''} may or may not be the same thing` }
  }
  const edits = new Map()
  for (const r of found.sure) {
    const f = ws.files.get(r.path)
    const list = edits.get(r.path) ?? (edits.set(r.path, []), edits.get(r.path))
    const old = f.text.slice(r.s, r.e)
    // A shorthand names a field and a local at once: spell out the one that stays.
    const both = r.shorthand || (r.sym.field && r.sym.local)
    const text = !both ? to : sym.kind === 'local' ? `${old}: ${to}` : `${to}: ${old}`
    if (!list.some(e => e[0] === r.s)) list.push([r.s, r.e, text])
  }
  const clash = collision(ws, file, sym, to, edits, found.sure)
  if (clash?.taken) return { error: `\`${to}\` already exists here (${where(clash)})` }
  if (clash) return { error: `Cannot rename safely: \`${sym.name}\` at ${where(clash)} would not be found as \`${to}\`` }
  if (sym.kind === 'decl') entries(ws, sym.decl, to, edits)
  return { edits }
}

/** Manifests name the function that `blood run` starts by its full name. */
function entries(ws, d, to, edits) {
  for (const f of ws.files.values()) {
    if (!f.manifest) continue
    f.ts.forEach((t, i) => {
      if (t.k === 'str' && f.ts[i - 1]?.t === ':' && f.ts[i - 2]?.t === 'entry' && t.t.slice(1, -1) === d.q) edits.set(f.path, [[t.s + 1, t.e - 1, d.owner ? `${d.owner}.${to}` : to]])
    })
  }
}

export function renamable(sym) {
  if (!sym) return 'Nothing to rename here'
  const d = sym.decl ?? sym.owner
  if (d?.std) return `\`${sym.name}\` belongs to the standard library`
  if (d?.generated) return `\`${sym.name}\` is generated by \`@derive\``
  if (d?.kind === 'fn' && d.name === 'main' && !d.params.length) return '`main` is what `blood run` starts and cannot have another name'
  if (sym.kind === 'namespace') return 'Renaming a namespace is not supported'
  if (sym.kind === 'builtin') return `\`${sym.name}\` cannot be renamed`
  return ''
}

const SYMBOL_KIND = { fn: 12, struct: 23, enum: 10, trait: 11, service: 11, layer: 5, bundle: 4, const: 14, type: 26, impl: 19, test: 24, prop: 24 }

export function documentSymbols(file, lines) {
  const node = d => ({
    name: d.name, detail: d.kind === 'fn' ? `(${d.params.map(p => p.name).join(', ')})` : d.kind, kind: SYMBOL_KIND[d.kind] ?? 13,
    range: lines.range(d.s, d.e), selectionRange: lines.range(d.ns_, Math.min(d.ne, d.e)), children: [
      ...d.fields.map(f => leaf(f, 8)),
      ...d.variants.map(v => leaf(v, 22)),
    ],
  })
  const leaf = (f, kind) => ({ name: f.name, detail: f.type ? typeText(f.type) : '', kind, range: lines.range(f.s, f.e), selectionRange: lines.range(f.s, f.e) })
  const out = []
  const nodes = new Map()
  for (const d of [...file.decls].sort((a, b) => a.s - b.s)) {
    const n = node(d)
    nodes.set(d, n)
    const parent = d.parent && nodes.get(d.parent)
    ;(parent ? parent.children : out).push(n)
  }
  return out
}

export function workspaceSymbols(files, query) {
  const q = query.toLowerCase()
  const out = []
  for (const f of files) {
    for (const d of f.decls) {
      if (d.kind === 'impl') continue
      const score = rank(d.short.toLowerCase(), d.q.toLowerCase(), q)
      if (score >= 0) out.push([score, d, f])
    }
  }
  out.sort((a, b) => a[0] - b[0] || a[1].q.length - b[1].q.length)
  return out.slice(0, 200).map(([, d, f]) => ({ name: d.name, kind: SYMBOL_KIND[d.kind] ?? 13, containerName: d.ns, path: f.path, s: d.ns_, e: d.ne }))
}

function rank(short, full, q) {
  if (!q) return 3
  if (short === q) return 0
  if (short.startsWith(q)) return 1
  if (short.includes(q)) return 2
  if (full.includes(q)) return 3
  let i = 0
  for (const c of full) if (c === q[i]) i++
  return i === q.length ? 4 : -1
}

export function folds(file, lines) {
  const out = []
  const open = []
  for (const t of file.ts) {
    if (t.k === 'str') {
      const a = lines.position(t.s).line
      const b = lines.position(t.e).line
      if (b > a) out.push({ startLine: a, endLine: b })
    }
    if (t.k !== 'p') continue
    if ('([{'.includes(t.t)) open.push(lines.position(t.s).line)
    else if (')]}'.includes(t.t) && open.length) {
      const a = open.pop()
      const b = lines.position(t.s).line
      if (b > a + 1) out.push({ startLine: a, endLine: b - 1 })
    }
  }
  let run = null
  for (const t of file.all) {
    if (t.k !== 'com' && t.k !== 'doc') continue
    const line = lines.position(t.s).line
    if (run && line === run.endLine + 1) run.endLine = line
    else {
      if (run && run.endLine > run.startLine) out.push(run)
      run = { startLine: line, endLine: line, kind: 'comment' }
    }
  }
  if (run && run.endLine > run.startLine) out.push(run)
  return out
}

