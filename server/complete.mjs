import { KEYWORDS, RESERVED, skip } from './lexer.mjs'
import { argIndex, callAt, enclosing, enums, expected, literalAt, namespacesOf, Point, subjectOf, visible } from './resolve.mjs'
import { block, paramText, signature, typeText } from './render.mjs'
import { PRELUDE } from './workspace.mjs'

const KIND = { fn: 3, method: 2, field: 5, local: 6, namespace: 9, struct: 22, enum: 13, trait: 8, service: 8, layer: 7, bundle: 9, const: 21, type: 7, variant: 20, keyword: 14, attribute: 10, tparam: 25 }
const PRIMITIVES = 'bool str u8 u16 u32 u64 i8 i16 i32 i64 f32 f64 buf'.split(' ')
const TYPES = new Set(['struct', 'enum', 'type', 'trait', 'service'])
const ITEMS = 'fn pub priv struct enum const type trait impl service layer bundle test prop namespace linear extern'.split(' ')
const STATEMENTS = 'let if match for while loop return break continue fail try provide defer errdefer assert move mut true false scope fork'.split(' ')
const ATTRIBUTES = {
  derive: ['derive($1)', 'Write trait implementations for this type'],
  inline: ['inline', 'Hint that calls should be inlined; `@inline(always)` and `@inline(never)` insist'],
  cold: ['cold', 'Rarely taken: keep it out of the hot path'],
  overflow: ['overflow(${1:wrap})', 'Integer overflow in this body wraps or traps'],
  budget: ['budget(max_heap_allocs: ${1:0})', 'Trap when a run exceeds `max_heap_allocs`, `max_steps` or `max_buffer_copies`'],
  timeout: ['timeout(ms: ${1:1000})', 'Fail the test when it runs longer'],
  skip: ['skip("$1")', 'Leave this test out, with the reason'],
  trials: ['trials(${1:1000})', 'How many cases a `prop` tries'],
  seed: ['seed(${1:1})', 'Fix the random seed of a `prop`'],
  target: ['target(os: "${1:linux}")', 'Only on this target'],
  repr: ['repr(${1:C})', 'Memory layout: `C`, `transparent` or an integer type'],
  align: ['align(${1:64})', 'Minimum alignment in bytes'],
  export: ['export("$1")', 'Export under a C symbol'],
  std: ['std', ''],
}
const DERIVES = 'Copy Eq Ord Hash Show Default std.Json std.JsonSchema std.Draw std.SoA std.BitFlags cli.Command cli.Value http.Api sql.Table sql.Row sql.Patch bind.Pack config.Config abi.C'.split(' ')
const MANIFEST = {
  Package: { name: '"$1"', entry: '"${1:app.main}"', deps: '[$1]', test_deps: '[$1]', grants: '[$1]', caps: '[$1]', test_caps: '[$1]', ffi: 'true', trust: '[$1]', version: '"${1:0.1.0}"', src: '["$1"]', batches: '[$1]', unloaded: '[$1]', toolchain: '"$1"' },
  Workspace: { members: '["$1"]', grants: '[$1]', toolchain: '"$1"', default: '"$1"' },
  Dep: { name: '"$1"', source: '.Path { path: "$1" }', caps: '[$1]', allow_ffi: 'true', allow_callbacks: '["$1"]' },
  Grant: { via: '"$1"', caps: '[$1]' },
  Batch: { name: '"$1"', marks: '[$1]', include: '["$1"]', exclude: '["$1"]' },
  Git: { url: '"$1"', tag: '"$1"', branch: '"$1"', rev: '"$1"', path: '"$1"' },
  Path: { path: '"$1"' },
}
const CAPS = 'Fs Net Process Env Stdio Tty Clock Random Db Scheduler'.split(' ')

/** @returns {{isIncomplete: boolean, items: any[]}} */
export function complete(ws, file, offset, snippets) {
  const none = { isIncomplete: false, items: [] }
  const p = new Point(ws, file, offset)
  if (p.inString || inComment(file, offset)) return none
  const { infer, cx } = p
  const { ts } = infer
  // `i` is the word being typed, or where the next one goes.
  let i = p.name()
  const typing = i >= 0
  if (!typing) i = ts[p.i]?.s < offset ? p.i + 1 : p.i
  const word = typing ? file.text.slice(ts[i].s, offset) : ''
  if (/^\d/.test(word) || (!typing && ts[i - 1]?.k === 'num' && ts[i - 1].e === offset)) return none
  const from = typing ? ts[i].s : offset
  const after = file.text.slice(typing ? ts[i].e : offset).match(/^\s*./)?.[0] ?? ''
  const list = new List(file, from, typing ? ts[i].e : offset, snippets, after, word)
  // Without a word under the cursor, token `i` belongs to what follows: hide it from the lookups.
  const prev = ts[i - 1]

  if (file.manifest) return manifest(ts, i, list)
  // `$name` in a string is one name, whatever stands in the holes before it.
  if (typing && ts[i].hole) {
    list.hole = true
    values(p, list, null)
    return list.done(true)
  }
  if (prev?.t === '@') {
    for (const [name, [text, doc]] of Object.entries(ATTRIBUTES)) list.add({ label: name, kind: KIND.attribute, detail: doc, insert: text })
    return list.done()
  }
  if (prev?.t === '.' && prev.k === 'p') {
    const before = ts[i - 2]
    const value = before && (before.k === 'p' ? ')]}?>'.includes(before.t) : !KEYWORDS.has(before.t) || /^[sS]elf$/.test(before.t))
    if (value && (before.e === prev.s || (prev.nl && !/^[A-Z]/.test(word)))) members(p, infer.chainStart(i - 1), i, list)
    else implicit(p, i - 1, list)
    return list.done()
  }
  if (prev?.k === 'id' && ['let', 'fn', 'struct', 'enum', 'trait', 'service', 'const', 'type', 'namespace', 'bundle'].includes(prev.t)) {
    if (prev.t === 'fn') owners(ws, cx, list)
    if (prev.t === 'namespace') namespaces(ws, list)
    return list.done()
  }

  const b = enclosing(ts, i)
  const header = b > 0 ? headerList(ts, b) : ''
  if (header === 'derive') {
    for (const name of DERIVES) list.add({ label: name, kind: KIND.trait, insert: name })
    return list.done()
  }
  if (header) {
    clause(p, header, list)
    return list.done()
  }
  if (typePosition(ts, i, cx)) {
    types(p, list, 0)
    return list.done()
  }

  const outside = !cx.decl || (!cx.decl.body && offset > cx.decl.e) || (cx.decl.body && offset > ts[cx.decl.body[1] - 1]?.e)
  if ((outside || cx.decl.kind === 'impl' || cx.decl.kind === 'layer' || cx.decl.kind === 'service' || cx.decl.kind === 'trait') && !p.hole) {
    for (const k of ITEMS) list.add({ label: k, kind: KIND.keyword })
    if (cx.decl?.kind === 'impl' || cx.decl?.kind === 'layer') missing(ws, cx.decl, list)
    return list.done()
  }

  const lit = b >= 0 ? literalAt(infer, b, cx) : null
  const slot = prev?.t === '{' || prev?.t === ',' || (typing ? ts[i].nl > 0 : lineStart(file.text, offset))
  if (lit && slot) {
    // One field out of reach, and the whole literal or pattern is refused.
    if (!lit.variant && lit.fields.some(f => !visible(ws, f, cx, 'write', lit.owner))) return list.done()
    const used = new Set(fieldsUsed(ts, b, i))
    for (const f of lit.fields) {
      if (used.has(f.name)) continue
      const same = cx.locals.has(f.name)
      list.add({
        label: f.name, kind: KIND.field, detail: typeText(f.type), doc: f.doc, sort: f.hasDefault ? '1' : '0',
        insert: same || after.trim() === ':' ? f.name : `${f.name}: $1`, plain: same || after.trim() === ':' ? f.name : `${f.name}: `,
      })
    }
    return list.done()
  }
  const call = b >= 0 ? callAt(infer, b, cx) : null
  if (call && (prev.t === '(' || prev.t === ',')) {
    const at = argIndex(ts, b, i)
    call.params.slice(at).forEach(q => q.name && list.add({ label: `${q.name}:`, kind: KIND.field, detail: typeText(q.type), insert: `${q.name}: `, sort: '7', filter: q.name }))
  }
  const want = expected(infer, i, cx)
  const subject = b >= 0 && ts[b].t === '{' && (prev.t === '{' || (typing ? ts[i].nl : true)) ? subjectOf(infer, b, cx) : null
  const wanted = infer.typeDecl(subject ?? want, cx)
  if (wanted?.kind === 'enum' && (subject || prev?.k === 'p')) variants(wanted, list, '.', '0', !!subject)
  values(p, list, want)
  return list.done(true)
}

class List {
  constructor(file, from, to, snippets, after, word) {
    Object.assign(this, { file, from, to, snippets, after: after.trim(), word: word.toLowerCase(), items: [], seen: new Set(), more: false })
  }

  add({ label, kind, detail, desc, doc, insert = label, plain, sort = '5', q, filter, edits }) {
    const key = `${label}/${q ?? ''}`
    if (this.seen.has(key)) return
    if (this.word && !subsequence(this.word, (filter ?? label).toLowerCase())) return
    this.seen.add(key)
    const snippet = this.snippets && /\$[\d{]/.test(insert)
    const text = snippet ? insert : (plain ?? insert.replace(/\$\{\d+:([^}]*)\}|\$\d+/g, '$1'))
    this.items.push({
      label, kind, sortText: sort + label, filterText: filter, insertTextFormat: snippet ? 2 : 1,
      labelDetails: detail || desc ? { detail, description: desc } : undefined,
      documentation: doc ? { kind: 'markdown', value: doc } : undefined,
      edit: text, additionalTextEdits: edits, data: q ? { q } : undefined,
    })
  }

  done(incomplete = false) {
    if (this.items.length > 1500) this.items.length = 1500
    // The `$` is there already: anything but a plain name needs braces.
    if (this.hole) for (const i of this.items) if (!/^\w+$/.test(i.edit)) i.edit = `{${i.edit}}`
    return { isIncomplete: incomplete || this.more, items: this.items, from: this.from, to: this.to }
  }
}

/** Fuzzy enough for the editor to do its own ranking. */
function subsequence(word, label) {
  let i = 0
  for (const c of label) if (c === word[i]) i++
  return i >= word.length
}

function inComment(file, offset) {
  for (const t of file.all) {
    if (t.s >= offset) return false
    if ((t.k === 'com' || t.k === 'doc') && offset <= t.e) return true
  }
  return false
}

function lineStart(text, offset) {
  return /^\s*$/.test(text.slice(text.lastIndexOf('\n', offset - 1) + 1, offset))
}

/** `derive`, `needs`, `fails` or `provide` when `b` opens that list. */
function headerList(ts, b) {
  const t = ts[b - 1]
  if (ts[b].t === '(' && t.t === 'derive' && ts[b - 2]?.t === '@') return 'derive'
  return ts[b].t === '{' && t.k === 'id' && ['needs', 'fails', 'provide'].includes(t.t) ? t.t : ''
}

function typePosition(ts, i, cx) {
  const p = ts[i - 1]
  if (!p) return false
  if (p.t === '->') return true
  if (p.k === 'id' && (p.t === 'for' || p.t === 'impl') && !cx.decl?.body) return true
  if (p.t === 'mut' || p.t === 'view' || p.t === 'move' || p.t === '?') return ts[i - 2]?.t === ':' || ts[i - 2]?.t === '->' || ts[i - 2]?.t === '<'
  if (p.t === ':') {
    const b = enclosing(ts, i)
    // A parameter, a struct field or a `let`; a literal's `name:` wants a value.
    if (ts[i - 3]?.t === 'let' || ts[i - 3]?.t === 'mut') return true
    if (b < 0) return true
    const inBody = cx.decl?.body && b >= cx.decl.body[0]
    return !inBody
  }
  if (p.t === '[' && i > 1) return typePosition(ts, i - 1, cx)
  if (p.t === '(' || p.t === ',') {
    const b = enclosing(ts, i)
    if (ts[b]?.t === '(' && b > 0 && ts[b - 1].k === 'p' && typePosition(ts, b, cx)) return true
  }
  if (p.t === '<' || p.t === ',') {
    let depth = 0
    for (let j = i - 1; j >= 0 && i - j < 60; j--) {
      const t = ts[j]
      if (t.t === '>') depth++
      else if (t.t === '<') {
        if (depth-- === 0) return j > 0 && ts[j - 1].k === 'id' && ts[j - 1].e === t.s
      } else if (t.k === 'p' && !',.|:+?->()[]'.includes(t.t)) return false
      else if (t.t === '(' && depth === 0) return false
    }
  }
  return false
}

function fieldsUsed(ts, b, i) {
  const out = []
  const end = skip(ts, b)
  for (let j = b + 1; j < end - 1; j++) {
    if (j !== i && ts[j].k === 'id' && (ts[j - 1].t === '{' || ts[j - 1].t === ',' || ts[j].nl)) out.push(ts[j].t)
    if (ts[j].k === 'p' && '([{'.includes(ts[j].t)) j = skip(ts, j, end) - 1
  }
  return out
}

function fnItem(d, list, { receiver = false, label = d.short, sort, q = d.q, detail } = {}) {
  const params = receiver ? d.params.slice(1) : d.params
  const slots = params.filter(p => !p.hasDefault)
  const trailing = slots.at(-1)?.type?.fn ? slots.at(-1) : null
  const plainArgs = trailing ? slots.slice(0, -1) : slots
  let n = 0
  const args = plainArgs.map(p => `${p.mode === 'mut' || p.mode === 'move' ? p.mode + ' ' : ''}\${${++n}:${p.name}}`).join(', ')
  const names = trailing?.type.fn.params ?? []
  const closure = trailing ? ` { ${names.map((t, k) => `${t?.mode === 'mut' ? 'mut ' : ''}\${${++n}:${names.length > 1 ? 'x' + (k + 1) : 'x'}}`).join(', ')}${names.length ? ' ' : ''}=> $0 }` : ''
  const call = args || !trailing ? `(${args})` : ''
  const bare = list.after.startsWith('(') || list.after.startsWith('{')
  list.add({
    label, kind: receiver ? KIND.method : KIND.fn, sort, q,
    detail: detail ?? `(${params.map(paramText).join(', ')})`,
    desc: `${unit(d.ret) ? '' : '-> ' + typeText(d.ret)}${d.fails?.length ? ` fails ${d.fails.join(', ')}` : ''}`.trim() || undefined,
    doc: d.std ? undefined : docOf(d),
    insert: bare ? label : label + call + closure, plain: bare || params.length ? label : `${label}()`,
  })
}

const unit = t => !t || (t.tuple && !t.tuple.length)
const docOf = d => block(signature(d), d.doc).value

function declItem(d, list, o = {}) {
  if (d.kind === 'fn') return fnItem(d, list, o)
  if (d.kind === 'impl' || d.kind === 'test' || d.kind === 'prop') return
  list.add({ label: o.label ?? d.short, kind: KIND[d.kind] ?? 6, sort: o.sort, q: o.q ?? d.q, detail: d.kind === 'const' ? `: ${typeText(d.type)}` : o.detail, desc: d.kind === 'const' ? undefined : d.kind, doc: d.std ? undefined : docOf(d), insert: o.insert })
}

function members(p, start, i, list) {
  const { ws, infer, cx } = p
  const { ts } = infer
  const words = ts.slice(start, i - 1)
  const plain = words.length % 2 === 1 && words.every((t, n) => (n % 2 ? t.t === '.' : t.k === 'id')) && !cx.locals.has(words[0].t)
  if (plain) {
    const path = words.map(t => t.t).join('')
    const d = path === 'Self' ? infer.typeDecl(cx.self, cx) : ws.resolve(path, cx.ns)
    const all = d?.kind === 'const' ? [] : d ? [infer.typeDecl({ p: path, a: [] }, cx)?.q ?? d.q] : namespacesOf(ws, path, cx.ns)
    for (const q of all) {
      if (d?.kind === 'enum') variants(d, list, '', '0')
      for (const m of d ? ws.methods({ p: q, a: [] }) : []) if (!ws.tables().children.get(q)?.has(m.short) && visible(ws, m, cx)) fnItem(m, list, { sort: '6' })
      for (const [name, c] of ws.tables().children.get(q) ?? []) {
        if (!visible(ws, c, cx, 'path') || (c && !d && ws.resolve(`${path}.${name}`, cx.ns) !== c)) continue
        if (c) declItem(c, list, { sort: d && /^(new|from|with|open)/.test(name) ? '1' : undefined })
        else list.add({ label: name, kind: KIND.namespace, sort: '4' })
      }
    }
    if (all.length) return
  }
  const type = infer.expr(start, i - 1, cx).type
  if (!type) return
  const owner = infer.typeDecl(type, cx)
  const sub = owner ? infer.bindParams(owner, type) : null
  const use = /^([-+*\/%&|^]|<<)?=$/.test(ts[list.to > list.from ? i + 1 : i]?.t) ? 'write' : 'read'
  if (owner?.kind === 'struct') for (const f of owner.fields) if (visible(ws, f, cx, use, owner)) list.add({ label: f.name, kind: KIND.field, sort: '0', detail: `: ${typeText(infer.subst(f.type, sub, owner) ?? f.type)}`, doc: f.doc })
  type.tuple?.forEach((t, n) => list.add({ label: String(n), kind: KIND.field, sort: '0', detail: `: ${typeText(t)}` }))
  for (const m of ws.methods(type, cx)) if (visible(ws, m, cx)) fnItem(m, list, { receiver: true, sort: '2' })
  const bound = cx.tparams.find(t => t.name === type.p)
  for (const b of bound?.bounds ?? []) for (const m of ws.tables().byOwner.get(ws.resolve(b, cx.ns)?.q) ?? []) if (m.kind === 'fn') fnItem(m, list, { receiver: true, sort: '2' })
  if (!list.seen.has('clone/')) list.add({ label: 'clone', kind: KIND.method, sort: '4', detail: '()', desc: `-> ${typeText({ ...type, mode: '' })}`, insert: 'clone()' })
}

function variants(d, list, dot, sort, pattern = false) {
  for (const v of d.variants) {
    const one = v.fields.length === 1 || v.positional
    const names = v.fields.map((f, n) => (/^\d/.test(f.name) ? 'xyzw'[n] ?? 'x' + n : f.name))
    let text = dot + v.name
    if (v.fields.length) {
      text += one
        ? `(${names.map((f, n) => `\${${n + 1}:${f}}`).join(', ')})`
        : pattern ? ` { ${names.map((f, n) => `\${${n + 1}:${f}}`).join(', ')} }` : ` { ${names.map((f, n) => `${f}: \${${n + 1}:${f}}`).join(', ')} }`
    }
    if (pattern && list.after !== '=>') text += ' => $0'
    list.add({ label: dot + v.name, kind: KIND.variant, sort, detail: v.text.slice(v.name.length), desc: d.q, doc: v.doc, insert: text, filter: v.name })
  }
}

function implicit(p, dot, list) {
  const { infer, cx, ws } = p
  const b = enclosing(infer.ts, dot)
  const pattern = b >= 0 && infer.ts[b].t === '{' && !!subjectOf(infer, b, cx)
  const d = infer.typeDecl(expected(infer, dot, cx), cx)
  if (d?.kind === 'enum') return variants(d, list, '', '0', pattern)
  for (const e of enums(ws)) if (visible(ws, e, cx)) variants(e, list, '', '5', pattern)
}

function clause(p, header, list) {
  const { ws, cx } = p
  const want = header === 'needs' ? ['service', 'bundle'] : header === 'provide' ? ['layer', 'bundle'] : null
  const errors = header === 'fails' ? failures(ws) : null
  for (const d of ws.tables().byQ.values()) {
    if (want ? !want.includes(d.kind) : !(errors.has(d.q) || (list.word && !d.std && (d.kind === 'struct' || d.kind === 'enum')))) continue
    if (!visible(ws, d, cx)) continue
    const name = spelled(ws, d, cx.ns)
    list.add({ label: name, kind: KIND[d.kind], sort: d.std ? '3' : errors?.has(d.q) ? '0' : '1', desc: d.kind, q: d.q, doc: d.std ? undefined : docOf(d) })
  }
  if (!want) list.add({ label: 'NotFound', kind: KIND.struct, sort: '2', q: 'std.NotFound' })
}

/** Types that some function already fails with. */
function failures(ws) {
  const t = ws.tables()
  if (!t.failures) {
    t.failures = new Set()
    for (const d of t.byQ.values()) for (const e of d.fails ?? []) {
      const r = ws.resolveFrom(e, d)
      if (r) t.failures.add(r.q)
    }
  }
  return t.failures
}

/** The shortest path that means `d` inside `ns`, where a local hides whatever starts with its name. */
export function spelled(ws, d, ns, locals) {
  const parts = d.q.split('.')
  for (let n = parts.length - 1; n > 0; n--) {
    if (!locals?.has(parts[n]) && ws.resolve(parts.slice(n).join('.'), ns) === d) return written(parts.slice(n).join('.'))
  }
  return written(d.q)
}

/** A path as code: `r#match.arm`. */
const written = path => (RESERVED.has(path.split('.')[0]) ? `r#${path}` : path)

function types(p, list) {
  const { ws, cx } = p
  for (const t of PRIMITIVES) list.add({ label: t, kind: KIND.keyword, sort: '3' })
  for (const t of cx.tparams) list.add({ label: t.name, kind: KIND.tparam, sort: '0' })
  if (cx.self) list.add({ label: 'Self', kind: KIND.keyword, sort: '1', detail: typeText(cx.self) })
  for (const k of ['view', 'mut', 'move']) list.add({ label: k, kind: KIND.keyword, sort: '6' })
  reach(p, list, d => TYPES.has(d.kind))
}

function values(p, list, want) {
  const { cx, ws } = p
  const head = want ? ws.head(want, cx) : ''
  for (const l of cx.locals.values()) {
    if (l.name === '_') continue
    const fits = head && l.type && ws.head(l.type, cx) === head
    list.add({ label: l.name, kind: KIND.local, sort: fits ? '0' : '1', detail: l.type ? `: ${typeText(l.type)}` : undefined })
  }
  if (!list.hole) for (const k of STATEMENTS) list.add({ label: k, kind: KIND.keyword, sort: '6' })
  reach(p, list, d => d.kind !== 'trait' || !d.std)
}

/** Names usable as they are, then anything else in the workspace by its full path: a parent namespace is no scope. */
function reach({ ws, cx }, list, keep) {
  const { children, byShort, byQ } = ws.tables()
  const means = (name, d) => !cx.locals.has(name) && ws.resolve(name, cx.ns) === d
  for (const scope of new Set([cx.ns, ''])) {
    for (const [name, d] of children.get(scope) ?? []) {
      if (cx.locals.has(name) || !visible(ws, d, cx)) continue
      if (!d) list.add({ label: written(name), kind: KIND.namespace, sort: '4' })
      else if (!means(name, d)) continue
      else if (keep(d)) declItem(d, list, { sort: scope ? '2' : '3' })
      else if (children.has(d.q)) declItem(d, list, { sort: '6' })
    }
  }
  for (const [name, q] of PRELUDE) {
    const d = byQ.get(q)
    if (d && keep(d) && means(name, d)) declItem(d, list, { sort: '4' })
  }
  // The rest has to wait for a word that narrows it down.
  list.more = true
  if (list.word.length < 2) return
  for (const [short, ds] of byShort) {
    if (!short.toLowerCase().includes(list.word)) continue
    for (const d of ds) {
      if (!keep(d) || byQ.get(d.q) !== d || !visible(ws, d, cx) || means(short, d)) continue
      const owner = byQ.get(d.owner)
      // Methods are found through a value; list only what a bare path would call.
      if (d.std && owner && short.toLowerCase().indexOf(list.word) !== 0) continue
      const path = spelled(ws, d, cx.ns, cx.locals)
      if (cx.locals.has(path.split('.')[0])) continue
      if (d.kind === 'fn') fnItem(d, list, { label: path, sort: d.std ? '8' : '7' })
      else declItem(d, list, { label: path, sort: d.std ? '8' : '7' })
    }
  }
}

function owners(ws, cx, list) {
  for (const [name, d] of ws.tables().children.get(cx.ns) ?? []) if (d && TYPES.has(d.kind) && visible(ws, d, cx)) list.add({ label: name, kind: KIND[d.kind], insert: `${name}.`, sort: '1' })
}

function namespaces(ws, list) {
  const seen = new Set()
  for (const f of ws.files.values()) for (const d of f.decls) seen.add(d.ns)
  for (const ns of seen) if (ns) list.add({ label: ns, kind: KIND.namespace })
}

/** Functions a trait or service asks for that this block lacks. */
export function missingOps(ws, d) {
  const names = d.kind === 'impl' ? [d.trait] : d.services
  const file = ws.files.get(d.file)
  const have = new Set(file?.decls.filter(x => x.parent === d || (x.parent?.s === d.s && x.parent.kind === d.kind)).map(x => x.short))
  return names.flatMap(n => {
    const owner = ws.resolveFrom(n, d)
    return owner ? (ws.tables().byOwner.get(owner.q) ?? []).filter(m => m.kind === 'fn' && !have.has(m.short)).map(m => ({ owner, op: m })) : []
  })
}

function missing(ws, d, list) {
  for (const { op } of missingOps(ws, d)) {
    const sig = op.sig.replace(/^pub /, '').replace(`fn ${op.name}`, `fn ${op.short}`)
    list.add({ label: `fn ${op.short}`, kind: KIND.method, sort: '0', detail: sig.slice(3 + op.short.length), insert: `${sig.replace(/\$/g, '\\$')} {\n    $0\n}`, plain: sig, filter: op.short, q: op.q })
  }
}

function manifest(ts, i, list) {
  const b = enclosing(ts, i)
  let name = ts[b]?.t === '{' ? ts[b - 1]?.t : ''
  const prev = ts[i - 1]
  if (ts[b]?.t === '[' && /caps$/.test(ts[b - 2]?.t ?? '') ) {
    const dot = prev?.t === '.' ? '' : '.'
    for (const c of CAPS) list.add({ label: dot + c, kind: KIND.variant, filter: c })
    return list.done()
  }
  if (ts[b]?.t === '[' && prev && (prev.t === '[' || prev.t === ',')) {
    const field = ts[b - 2]?.t
    const item = { deps: 'Dep', test_deps: 'Dep', grants: 'Grant', batches: 'Batch' }[field]
    if (item) list.add({ label: item, kind: KIND.struct, insert: `${item} { ${item === 'Grant' ? 'via' : 'name'}: "$1"$2 }` })
    return list.done()
  }
  if (prev?.t === ':' && ts[i - 2]?.t === 'source') {
    list.add({ label: '.Blood', kind: KIND.variant, detail: 'A package shipped with the toolchain' })
    list.add({ label: '.Path', kind: KIND.variant, insert: '.Path { path: "$1" }' })
    list.add({ label: '.Git', kind: KIND.variant, insert: '.Git { url: "$1", tag: "$2" }' })
    return list.done()
  }
  if (prev?.t === '.' && ts[i - 2]?.t === ':') {
    list.add({ label: 'Blood', kind: KIND.variant, detail: 'A package shipped with the toolchain' })
    list.add({ label: 'Path', kind: KIND.variant, insert: 'Path { path: "$1" }' })
    list.add({ label: 'Git', kind: KIND.variant, insert: 'Git { url: "$1", tag: "$2" }' })
    return list.done()
  }
  if (prev?.t === ':') return list.done()
  if (!name && b < 0) for (const k of ['Package', 'Workspace']) list.add({ label: k, kind: KIND.struct, insert: k === 'Package' ? 'Package {\n    name: "$1"\n}' : 'Workspace {\n    members: ["$1"]\n}' })
  const used = b >= 0 ? new Set(fieldsUsed(ts, b, i)) : new Set()
  for (const [f, text] of Object.entries(MANIFEST[name] ?? {})) if (!used.has(f)) list.add({ label: f, kind: KIND.field, insert: list.after === ':' ? f : `${f}: ${text}` })
  return list.done()
}

/** The call around the cursor and which argument it is on. */
export function signatureHelp(ws, file, offset) {
  const p = new Point(ws, file, offset)
  const { infer, cx } = p
  const { ts } = infer
  const i = ts[p.i]?.s < offset && ts[p.i].k !== 'p' && !p.inString ? p.i + 1 : p.i
  for (let b = enclosing(ts, i), n = 0; b >= 0 && n < 6; b = enclosing(ts, b), n++) {
    if (ts[b].t === '{') return null
    const call = callAt(infer, b, cx)
    if (!call?.params) continue
    let active = argIndex(ts, b, i)
    // `name: value` picks its own parameter.
    let s = i
    while (s > b + 1 && ts[s - 1].t !== ',' && ts[s - 1].t !== '(') s--
    if (ts[s]?.k === 'id' && ts[s + 1]?.t === ':') {
      const named = call.params.findIndex(q => q.name === ts[s].t)
      if (named >= 0) active = named
    }
    const d = call.decl
    const name = call.variant ? `${d.q}.${call.variant.name}` : d ? d.q : ts[b - 1].t
    let label = `${name}(`
    const parameters = call.params.map((q, n) => {
      if (n) label += ', '
      const s = label.length
      label += paramText(q)
      return { label: [s, label.length] }
    })
    label += ')'
    const ret = d && !call.variant ? d.ret : call.fnType?.fn?.ret
    if (!unit(ret)) label += ` -> ${typeText(ret)}`
    if (d?.needs?.length) label += ` needs { ${d.needs.join(', ')} }`
    if (d?.fails?.length) label += ` fails { ${d.fails.join(', ')} }`
    return { signatures: [{ label, parameters, documentation: d?.doc ? { kind: 'markdown', value: d.doc } : undefined }], activeSignature: 0, activeParameter: active }
  }
  return null
}
