// What the name at a point means.
import { KEYWORDS, skip } from './lexer.mjs'
import { holeFile, Infer } from './infer.mjs'
import { parseType, show } from './syntax.mjs'

/**
 * @typedef {{kind: 'local'|'decl'|'field'|'variant'|'namespace'|'param'|'builtin', name: string, s: number, e: number,
 *   local?: any, decl?: any, field?: any, variant?: any, owner?: any, type?: any, q?: string, token: any,
 *   guess?: boolean}} Symbol `guess`: only the name speaks for it
 */

/** A cursor in a file: the tokens around it (a string's `${...}` counts as code) and what is in scope. */
export class Point {
  /** `cx` is what `Infer.context` says there, when it is known already. */
  constructor(ws, file, offset, cx) {
    this.ws = ws
    this.file = file
    this.offset = offset
    let infer = new Infer(ws, file)
    this.cx = cx ?? infer.context(offset)
    let i = infer.indexAt(offset)
    for (let n = 0; n < 8; n++) {
      const t = infer.ts[i]?.s < offset ? infer.ts[i] : null
      if (!t || t.k !== 'str') break
      this.inString = true
      const inner = new Infer(ws, holeFile(file, t.sub ?? []))
      const j = inner.indexAt(offset)
      if (!inHole(file.text, t, offset, inner.ts)) break
      this.inString = false
      this.hole = true
      infer = inner
      i = j
    }
    this.infer = infer
    this.ts = infer.ts
    this.i = i
  }

  /** The identifier under or just before the cursor. */
  name() {
    for (const i of [this.i, this.i - 1]) {
      const t = this.ts[i]
      if (t?.k === 'id' && t.s <= this.offset && this.offset <= t.e) return i
    }
    return -1
  }
}

/** Points at many offsets of a file. Each declaration around them is walked once, not once for each. */
export function* pointsAt(ws, file, offsets) {
  const infer = new Infer(ws, file)
  const groups = new Map()
  for (const o of offsets) {
    const d = infer.declAt(o)
    if (groups.has(d)) groups.get(d).push(o)
    else groups.set(d, [o])
  }
  for (const [d, list] of groups) {
    const known = infer.contexts(list, d)
    for (const o of list) yield new Point(ws, file, o, known.get(o))
  }
}

/** Whether `offset` lies inside one of the string's `${...}` or `$name` holes. */
function inHole(text, t, offset, sub) {
  for (const x of sub) if (x.hole && x.s <= offset && offset <= x.e) return true
  // The nearest `${` before the cursor that has not closed yet.
  for (let i = t.s; i < offset; i++) {
    if (text[i] === '\\') i++
    else if (text[i] === '$' && text[i + 1] === '$') i++
    else if (text[i] === '$' && text[i + 1] === '{') {
      let depth = 0
      let j = i + 2
      for (; j < offset; j++) {
        if (text[j] === '{') depth++
        else if (text[j] === '}' && depth-- === 0) break
        else if (text[j] === '"') {
          const close = sub.find(x => x.k === 'str' && x.s === j)?.e
          if (close > j) j = close - 1
          if (j >= offset) return true
        }
      }
      if (j >= offset) return true
      i = j
    }
  }
  return false
}

/** Index of the bracket that encloses token `i`, or -1. */
export function enclosing(ts, i) {
  let depth = 0
  for (let j = i - 1; j >= 0; j--) {
    if (ts[j].k !== 'p') continue
    const t = ts[j].t
    if (t === ')' || t === ']' || t === '}') depth++
    else if ((t === '(' || t === '[' || t === '{') && depth-- === 0) return j
  }
  return -1
}

/** The struct or variant whose fields the `{` at `b` lists, in a literal or a pattern. */
export function literalAt(infer, b, cx) {
  const ts = infer.ts
  if (ts[b]?.t !== '{' || b < 1) return null
  let n = b - 1
  if (ts[n].t === '>') {
    let depth = 0
    for (; n >= 0; n--) {
      if (ts[n].t === '>') depth++
      else if (ts[n].t === '<' && --depth === 0) break
    }
    n--
  }
  if (ts[n]?.k !== 'id' || KEYWORDS.has(ts[n].t)) return null
  if (ts[b].nl) return null
  // `fn f() -> Line {` looks the same, but there the parser knows better.
  if (!infer.file.hole && infer.declAt(ts[b].s)?.body?.[0] === b) return null
  let s = n
  while (s > 1 && ts[s - 1].t === '.' && ts[s - 2].k === 'id' && !KEYWORDS.has(ts[s - 2].t) && ts[s - 1].s === ts[s - 2].e) s -= 2
  if (ts[s - 1]?.t === '.') {
    // `.Paid { at }`
    const { owner } = variantOwner(infer, s - 1, ts[s].t, cx)
    const variant = owner?.variants.find(v => v.name === ts[s].t)
    return variant ? { owner, variant, fields: variant.fields } : null
  }
  if (['struct', 'enum', 'trait', 'service', 'layer', 'impl', 'for', 'if', 'match', 'while', 'in', '->'].includes(ts[s - 1]?.t)) return null
  const path = ts.slice(s, n + 1).map(t => t.t).join('')
  const d = path === 'Self' ? infer.typeDecl(cx.self, cx) : infer.typeDecl({ p: path, a: [] }, cx)
  if (d?.kind === 'struct') return { owner: d, fields: d.fields }
  const dot = path.lastIndexOf('.')
  const e = dot > 0 ? infer.typeDecl({ p: path.slice(0, dot), a: [] }, cx) : null
  const variant = e?.variants.find(v => v.name === path.slice(dot + 1))
  return variant ? { owner: e, variant, fields: variant.fields } : null
}

/** The call whose `(` is at `b`. */
export function callAt(infer, b, cx) {
  if (infer.ts[b]?.t !== '(' || infer.ts[b].nl) return null
  const callee = infer.callee(b, cx)
  if (!callee) return null
  if (callee.variant) return { ...callee, params: callee.variant.fields }
  if (callee.decl?.kind === 'fn') {
    const sub = infer.receiverSubst(callee)
    const params = callee.receiver ? callee.decl.params.slice(1) : callee.decl.params
    return { ...callee, params: params.map(p => ({ ...p, type: infer.subst(p.type, sub, callee.decl) ?? p.type })) }
  }
  const fn = (callee.local ?? callee)?.type?.fn
  return fn ? { ...callee, params: fn.params.map((type, i) => ({ name: '', type, mode: type?.mode ?? '', i })), fnType: callee.type } : null
}

/** Position of token `i` among the comma-separated entries after the bracket at `b`. */
export function argIndex(ts, b, i) {
  let n = 0
  i = Math.min(i, ts.length)
  for (let j = b + 1; j < i; ) {
    if (ts[j].t === ',' && ts[j].k === 'p') n++
    j = ts[j].k === 'p' && '([{'.includes(ts[j].t) ? skip(ts, j, i) : j + 1
  }
  return n
}

/** The scrutinee type of the `match` whose `{` is at `b`. */
export function subjectOf(infer, b, cx) {
  const ts = infer.ts
  for (let j = b - 1, n = 0; j >= 0 && n < 80; j--, n++) {
    const t = ts[j]
    if (t.k === 'p' && (t.t === ')' || t.t === ']' || t.t === '}')) {
      const open = enclosing(ts, j)
      if (open < 0) return null
      j = open
      continue
    }
    if (t.k === 'p' && '({[;'.includes(t.t)) return null
    if (t.k === 'id' && t.t === 'match') return infer.expr(j + 1, b, cx, true).type
    if (t.k === 'id' && (t.t === 'catch' || t.t === 'let')) return null
  }
  return null
}

/** The type the slot starting at token `i` wants, when the code around it says so. */
export function expected(infer, i, cx) {
  const ts = infer.ts
  const p = ts[i - 1]
  if (!p) return null
  const operand = end => infer.expr(infer.chainStart(end), end, cx).type
  if (p.k === 'p') {
    if (p.t === '==' || p.t === '!=') return operand(i - 1)
    if (p.t === '??') return infer.unwrap(operand(i - 1))
    if (p.t === '=') {
      for (let j = i - 2, n = 0; j >= 0 && n < 40; j--, n++) {
        if (ts[j].t === ':') return parseType(ts, j + 1, i - 1).type
        if (ts[j].t === 'let' || ts[j].t === ';' || ts[j].t === '{' || ts[j].t === '}') break
      }
      return operand(i - 1)
    }
    const b = enclosing(ts, i)
    if (p.t === ':') {
      const name = ts[i - 2]?.t
      const lit = b >= 0 ? literalAt(infer, b, cx) : null
      const slots = lit?.fields ?? (b >= 0 ? callAt(infer, b, cx)?.params : null)
      const f = slots?.find(f => f.name === name)
      return f ? infer.subst(f.type, new Map(), lit?.owner) ?? f.type : null
    }
    if ((p.t === '(' || p.t === ',') && ts[b]?.t === '(') {
      const call = callAt(infer, b, cx)
      if (call) return call.params[argIndex(ts, b, i)]?.type ?? null
      // `.Err(.Closed)`: the payload of a variant.
      const s = infer.chainStart(b)
      if (ts[s]?.t === '.' && s === b - 2) {
        const outer = expected(infer, s, cx)
        const owner = infer.typeDecl(outer, cx)
        const f = owner?.variants.find(v => v.name === ts[b - 1].t)?.fields[argIndex(ts, b, i)]
        return f ? infer.subst(f.type, infer.bindParams(owner, outer), owner) : null
      }
    }
    if ((p.t === '[' || p.t === ',') && ts[b]?.t === '[') {
      const before = ts[b - 1]
      const index = before && !ts[b].nl && (before.k === 'id' ? !KEYWORDS.has(before.t) : before.k === 'str' || ')]}'.includes(before.t))
      if (index) return null
      const list = expected(infer, b, cx)
      return list?.slice ?? list?.a?.[0] ?? null
    }
    if (p.t === '|' || p.t === '{' || p.t === ',' || p.t === '}') {
      const subject = b >= 0 ? subjectOf(infer, b, cx) : null
      if (subject) return subject
    }
    if (p.t === '|') {
      for (let j = i - 2; j > 0 && i - j < 40; j--) if (ts[j].k === 'id' && ts[j].t === 'is') return operand(j)
    }
  } else if (p.k === 'id') {
    if (p.t === 'is') return operand(i - 1)
    if (p.t === 'let') {
      const eq = infer.find(i, ts.length, '=')
      return ts[eq]?.t === '=' ? infer.expr(eq + 1, ts.length, cx).type : null
    }
    if (p.t === 'return') return cx.decl?.ret ?? null
  }
  const b = enclosing(ts, i)
  const subject = ts[i]?.nl && b >= 0 ? subjectOf(infer, b, cx) : null
  return subject ?? cx.decl?.ret ?? null
}

/**
 * What the expression in tokens [i, end) has to give: null when nothing reads it, else `{ type }`, whose type may
 * be unknown. Unlike `expected` it knows which branch, arm or body the expression is the last thing of.
 */
export function wanted(infer, i, end, cx) {
  const { ts } = infer
  const prev = ts[i - 1]
  const b = enclosing(ts, i)
  if (prev?.t === '=>') return b < 0 ? { type: null } : blockGives(infer, b, cx)
  if (prev && !ts[i]?.nl && !['{', '}', ';'].includes(prev.t)) return { type: expected(infer, i, cx) }
  return b < 0 || end !== skip(ts, b) - 1 ? null : blockGives(infer, b, cx)
}

/** The same for the block that opens at `b`: a body gives what its function returns, a branch what the whole `if` or `match` gives. */
function blockGives(infer, b, cx) {
  const { ts } = infer
  const d = cx.decl
  const unit = t => !t || (t.tuple && !t.tuple.length)
  if (d?.body?.[0] === b) return d.kind === 'fn' && !unit(d.ret) ? { type: d.ret } : null
  // The keyword this brace belongs to: back over the head, past whole brackets.
  let k = b - 1
  for (; k >= 0; k--) {
    const t = ts[k]
    if (t.k === 'p' && ')]}'.includes(t.t)) k = enclosing(ts, k)
    else if (t.k === 'id' && ['if', 'match', 'else', 'try', 'catch', 'for', 'while', 'loop'].includes(t.t)) break
    else if (t.k === 'p' && (t.t === '=>' || '({[;'.includes(t.t))) break
  }
  const outer = i => (i < 0 ? { type: null } : blockGives(infer, i, cx))
  switch (ts[k]?.t) {
    case 'for': case 'while': case 'loop': return null
    case '=>': return outer(enclosing(ts, k))
    case 'else': case 'catch': return outer(ts[k - 1]?.t === '}' ? enclosing(ts, k - 1) : -1)
    case 'if': case 'match': case 'try':
      return ts[k - 1]?.t === 'else' ? outer(enclosing(ts, k - 2)) : wanted(infer, k, infer.expr(k, ts.length, cx).i, cx)
  }
  return { type: null }
}

/** The enum that `.name` at the dot token `i` belongs to, and whether that is a guess: no other has such a variant. */
export function variantOwner(infer, i, name, cx) {
  const has = d => (d?.variants.some(v => v.name === name) ? d : null)
  const owner = has(infer.typeDecl(expected(infer, i, cx), cx)) ?? has(infer.typeDecl(cx.decl?.ret, cx))
  if (owner) return { owner, guess: false }
  const [only, other] = infer.ws.tables().enums.filter(has)
  // `.Some` is Option's wherever it stands.
  return other ? { owner: null, guess: false } : { owner: only ?? null, guess: !only?.std }
}

/**
 * Whether code at `from` may use `x`, a declaration or a field of `owner`. `use` says how: a declaration by its bare
 * `name` or by a longer `path`, a field by `read`ing it or, in a literal, a pattern or an assignment, to `write` it.
 * @param {{ns: string, pkg: string, file: string}} from
 */
export function visible(ws, x, from, use = 'name', owner = x) {
  if (x?.vis !== 'priv') return true
  if (owner.std) return false
  if (owner === x && x.file === from.file) return true
  if (ws.packageOf(owner.file) !== from.pkg) return false
  if (use === 'read') return true
  // `priv fn Line.secret` and `priv layer Db.Fake` never leave their file, and no path leads to any private item.
  return owner.ns === from.ns && (use === 'write' || (use === 'name' && !x.name.includes('.')))
}

/** Every namespace `path` can name inside `ns`: `ui` in `app` is both `app.ui` and the package `ui`. */
export function namespacesOf(ws, path, ns) {
  path = path.replaceAll('r#', '')
  const out = []
  if (ns && ws.isNamespace(`${ns}.${path}`)) out.push(`${ns}.${path}`)
  if (ws.isNamespace(path) && !out.includes(path)) out.push(path)
  return out
}

/** The nearest of them, or ''. */
export function namespaceOf(ws, path, ns) {
  return namespacesOf(ws, path, ns)[0] ?? ''
}

/** @returns {Symbol|null} */
export function symbolAt(ws, file, offset, point = new Point(ws, file, offset)) {
  if (point.inString) return null
  const i = point.name()
  return i < 0 ? null : symbolOf(point, i)
}

export function symbolOf(point, i) {
  const { ws, file, infer, cx } = point
  const ts = infer.ts
  const t = ts[i]
  const at = { name: t.t, s: t.s, e: t.e, token: t }
  const ofDecl = decl => ({ kind: 'decl', decl: canonical(ws, decl), here: decl, ...at })

  if (!point.hole) {
    const own = declared(file, t.s)
    if (own) return { ...own, ...at }
  }
  const d = cx.decl
  if (d) {
    const l = cx.locals.get(t.t)
    const binder = bindersOf(ws, file, d)
    const own = binder.get(t.s) ?? [...binder.values()].find(l => l.also?.includes(t.s))
    if (own && !l?.param) {
      const lit = own.shorthand && ts[i + 1]?.t !== ':' ? literalAt(infer, enclosing(ts, i), cx) : null
      return { kind: 'local', local: own, type: own.type, field: lit?.fields.find(f => f.name === t.t), owner: lit?.owner, variant: lit?.variant, ...at }
    }
  }

  const dot = ts[i - 1]?.t === '.' && ts[i - 1].k === 'p' ? i - 1 : -1
  if (dot >= 0) {
    const start = infer.chainStart(i + 1)
    if (start >= dot) {
      const { owner, guess } = variantOwner(infer, dot, t.t, cx)
      const variant = owner?.variants.find(v => v.name === t.t)
      return variant ? { kind: 'variant', variant, owner, guess, ...at } : null
    }
    const m = infer.member(start, i, cx)
    if (m?.variant) return { kind: 'variant', variant: m.variant, owner: m.decl, ...at }
    if (m?.field) return { kind: 'field', field: m.field, owner: m.owner, type: m.type, ...at }
    if (m?.decl) return { ...ofDecl(m.decl), receiver: m.receiver }
    if (m?.builtin) return { kind: 'builtin', type: m.type, receiver: m.receiver, ...at }
    if (m?.type) return { kind: 'builtin', type: m.type, receiver: m.receiver, ...at }
    if (ts.slice(start, i).every((x, n) => (n % 2 ? x.t === '.' : x.k === 'id'))) {
      const q = namespaceOf(ws, ts.slice(start, i + 1).map(x => x.t).join(''), cx.ns)
      if (q && !cx.locals.has(ts[start].t)) return { kind: 'namespace', q, ...at }
    }
    return null
  }

  // `name:` in a struct literal, a pattern or a call.
  const b = enclosing(ts, i)
  const slot = ts[i - 1]?.t === '{' || ts[i - 1]?.t === ',' || ts[i - 1]?.t === '(' || t.nl > 0
  if (b >= 0 && slot && (ts[i + 1]?.t === ':' || ts[b].t === '{')) {
    const lit = literalAt(infer, b, cx)
    const field = lit?.fields.find(f => f.name === t.t)
    if (field) {
      const local = ts[i + 1]?.t === ':' ? null : cx.locals.get(t.t)
      return { kind: 'field', field, owner: lit.owner, variant: lit.variant, type: field.type, local, ...at }
    }
    if (ts[i + 1]?.t === ':') {
      const call = callAt(infer, b, cx)
      const param = call?.decl?.params.find(p => p.name === t.t)
      if (param) return { kind: 'param', local: param, decl: call.decl, type: param.type, ...at }
    }
  }

  const local = cx.locals.get(t.t)
  if (local) return { kind: 'local', local, type: local.type, ...at }
  if (KEYWORDS.has(t.t)) return t.t === 'Self' && cx.self ? wrap(infer.typeDecl(cx.self, cx)) : null
  if (cx.tparams.some(p => p.name === t.t)) return { kind: 'builtin', type: { p: t.t, a: [] }, tparam: cx.tparams.find(p => p.name === t.t), ...at }
  const decl = ws.resolve(t.t, cx.ns)
  if (decl) return ofDecl(decl)
  const q = namespaceOf(ws, t.t, cx.ns)
  if (q) return { kind: 'namespace', q, ...at }
  // `Some(v)` in a pattern.
  if (/^[A-Z]/.test(t.t)) {
    const { owner, guess } = variantOwner(infer, i, t.t, cx)
    const variant = owner?.variants.find(v => v.name === t.t)
    if (variant) return { kind: 'variant', variant, owner, guess, ...at }
  }
  return null

  function wrap(decl) {
    return decl ? ofDecl(decl) : null
  }
}

/** What each declaration of a file binds, for as long as its text is at hand. */
const bound = new WeakMap()
function bindersOf(ws, file, d) {
  const { content } = file
  if (!bound.has(content)) bound.set(content, new Map())
  const known = bound.get(content)
  if (!known.has(d)) known.set(d, new Infer(ws, file).binders(d))
  return known.get(d)
}

/** The declaration, field, variant or parameter whose own name starts at `s`. */
function declared(file, s) {
  for (const d of file.decls) {
    if (s < d.s || s > d.e) continue
    if (d.ns_ === s && d.kind !== 'impl' && d.kind !== 'test' && d.kind !== 'prop') return { kind: 'decl', decl: canonical(null, d), here: d }
    const f = d.fields.find(f => f.s === s)
    if (f) return { kind: 'field', field: f, owner: d, type: f.type }
    for (const v of d.variants) {
      if (v.s === s) return { kind: 'variant', variant: v, owner: d }
      const vf = v.fields.find(f => f.s === s)
      if (vf) return { kind: 'field', field: vf, owner: d, variant: v, type: vf.type }
    }
    const p = d.params.find(p => p.s === s)
    if (p) return { kind: 'local', local: { ...p, param: true }, type: p.type }
  }
  return null
}

/** An impl's or layer's function stands for the trait's or service's own. */
export function canonical(ws, d) {
  const parent = d.parent
  if (!ws || !parent || (parent.kind !== 'impl' && parent.kind !== 'layer')) return d
  for (const name of parent.kind === 'impl' ? [parent.trait] : parent.services) {
    const owner = ws.resolveFrom(name, parent)
    const op = owner ? ws.tables().byQ.get(`${owner.q}.${d.short}`) : null
    if (op) return op
  }
  return d
}

/** The operation of a trait or service that `d` carries out in an `impl` or a `layer`. */
export function operation(ws, d) {
  const block = d?.parent
  for (const name of block?.kind === 'impl' ? [block.trait] : block?.kind === 'layer' ? block.services : []) {
    const op = ws.tables().byQ.get(`${ws.resolveFrom(name, block)?.q}.${d.short}`)
    if (op) return op
  }
  return null
}

/** The symbol that uses and renames are about: what carries out an operation goes by the operation's name. */
export function shared(ws, sym) {
  const decl = sym?.kind === 'decl' && operation(ws, sym.decl)
  return decl ? { ...sym, decl } : sym
}

/** Equal keys mean the same thing. */
export function keyOf(sym, file) {
  if (!sym) return ''
  if (sym.kind === 'local') return `local ${file.path}:${sym.local.s}`
  if (sym.kind === 'param') return `local ${sym.decl.file}:${sym.local.s}`
  if (sym.kind === 'field') return `field ${sym.owner.q}/${sym.variant?.name ?? ''}/${sym.field.name}`
  if (sym.kind === 'variant') return `variant ${sym.owner.q}/${sym.variant.name}`
  if (sym.kind === 'decl') return `decl ${sym.decl.kind} ${sym.decl.parent?.kind === 'impl' ? sym.decl.parent.q + '/' : ''}${sym.decl.q}`
  if (sym.kind === 'namespace') return `namespace ${sym.q}`
  return ''
}

export { show }
