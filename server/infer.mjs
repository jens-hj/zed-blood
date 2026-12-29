// Types of expressions and the names in scope at a point. A best effort: anything unclear is `null`, never a guess.
import { KEYWORDS, code, skip, skipAngles } from './lexer.mjs'
import { parseType } from './syntax.mjs'
import { PRELUDE_NAMES } from './workspace.mjs'

/** @typedef {import('./syntax.mjs').Type} Type */
/** @typedef {{name: string, type: Type|null, s: number, e: number, mode?: string, param?: boolean, annotated?: boolean, init?: number}} Local */

const P = (p, ...a) => ({ p, a })
const BOOL = P('bool')
const U64 = P('u64')
const STR = P('str')
const COMPARE = new Set(['==', '!=', '<', '>', '<=', '>=', '&&', '||', 'is'])
const ARITH = new Set(['+', '-', '*', '/', '%', '&', '|', '^'])
const ASSIGN = new Set(['=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<='])
/** Nesting beyond this is no code anybody wrote. */
const MAX_DEPTH = 64
const STOP = new Set([',', ';', ')', ']', '}', '=>', ':', ...ASSIGN])

/** A scope. `all` is shared by every scope copied from it and records each binding made. */
export class Locals extends Map {
  constructor(from = [], all = from.all ?? []) {
    super(from)
    this.all = all
  }

  set(name, local) {
    this.all?.push(local)
    return super.set(name, local)
  }
}

/** Offsets that one walk passes, in order. A walk to a single offset may skip what it does not need; this one may not. */
class Stops {
  #next = 0
  /** Bindings whose scope begins further on. */
  #later = []

  /** @param {number[]} offsets sorted @param {(offset: number, locals: Locals) => void} visit */
  constructor(offsets, visit) {
    Object.assign(this, { offsets, visit })
  }

  /** Whether one is after `s` and not after `e`. */
  within(s, e) {
    let n = this.#next
    while (this.offsets[n] <= s) n++
    return this.offsets[n] <= e
  }

  later(end, bind) {
    this.#later.push({ end, bind })
  }

  /** The walk has come to `at`: whoever waits up to there hears what is in scope. */
  reach(at, locals) {
    for (; this.offsets[this.#next] <= at; this.#next++) {
      const o = this.offsets[this.#next]
      this.#bind(l => l.end < o)
      this.visit(o, locals)
    }
    this.#bind(l => l.end <= at)
  }

  #bind(due) {
    if (!this.#later.length) return
    const now = this.#later.filter(due)
    this.#later = this.#later.filter(l => !now.includes(l))
    for (const { bind } of now) bind()
  }
}

export class Infer {
  /** @param {import('./workspace.mjs').Workspace} ws */
  constructor(ws, file) {
    this.ws = ws
    this.file = file
    this.ts = file.ts
  }

  /** The innermost function, test or const holding `offset`. */
  declAt(offset) {
    let best = null
    for (const d of this.file.decls) if (d.s <= offset && offset <= d.e && (!best || d.s >= best.s)) best = d
    return best
  }

  indexAt(offset) {
    const ts = this.ts
    let lo = 0
    let hi = ts.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (ts[mid].e <= offset) lo = mid + 1
      else hi = mid
    }
    return lo
  }

  /** Every local visible at `offset`, innermost last. */
  scope(offset, d = this.declAt(offset)) {
    const cx = this.#enter(d)
    if (d?.body && offset > this.ts[d.body[0]].s) this.walk(d.body[0], d.body[1], offset, cx)
    return cx.locals
  }

  /** What is known at the start of a declaration's body. */
  #enter(d) {
    const locals = new Locals()
    if (!d) return { locals }
    for (const p of d.params) locals.set(p.name, { name: p.name, type: p.type, s: p.s, e: p.e, mode: p.mode, param: true, annotated: true })
    return { ns: d.ns, tparams: [...d.tparams, ...(d.parent?.tparams ?? [])], self: d.parent?.kind === 'impl' ? d.parent.target : null, locals, decl: d }
  }

  /** Every local a declaration binds, keyed by where its name starts. */
  binders(d) {
    const out = new Map()
    const { all } = this.scope(Infinity, d)
    for (const l of all) if (!out.get(l.s)?.type) out.set(l.s, l)
    return out
  }

  context(offset, d = this.declAt(offset), locals = this.scope(offset, d)) {
    return {
      ns: d?.ns ?? this.file.decls.at(-1)?.ns ?? '',
      file: this.file.path,
      pkg: this.ws.packageOf(this.file.path),
      tparams: [...(d?.tparams ?? []), ...(d?.parent?.tparams ?? [])],
      self: d?.parent?.kind === 'impl' ? d.parent.target : null,
      locals,
      decl: d,
    }
  }

  /** `context` at each of some offsets in one declaration, which walks its body once. */
  contexts(offsets, d) {
    const out = new Map()
    const visit = (o, locals) => out.set(o, this.context(o, d, new Locals(locals)))
    const cx = this.#enter(d)
    const start = d?.body ? this.ts[d.body[0]].s : Infinity
    const sorted = [...offsets].sort((a, b) => a - b)
    for (const o of sorted) if (o <= start) visit(o, cx.locals)
    const inside = sorted.filter(o => o > start)
    if (inside.length) this.walk(d.body[0], d.body[1], inside.at(-1), cx, undefined, new Stops(inside, visit))
    return out
  }

  /** Walks a body up to `offset`, leaving the visible locals in `cx.locals`. `stops` hears of them on the way. */
  walk(from, to, offset, cx, onLet, stops) {
    const ts = this.ts
    const stack = []
    let pending = null
    for (let i = from; i < to && ts[i].s < offset; i++) {
      const t = ts[i]
      stops?.reach(t.s, cx.locals)
      if (t.k === 'p') {
        if (t.t === '{') {
          const kind = pending?.at === i ? pending : { kind: 'block' }
          stack.push({ locals: cx.locals, kind: kind.kind, subject: kind.subject, open: '{' })
          cx.locals = new Locals(cx.locals)
          for (const l of kind.binds ?? []) cx.locals.set(l.name, l)
          if (pending?.at === i) pending = null
          else {
            const header = this.closureHeader(i, to)
            if (header) {
              const params = this.closureParams(i, cx)
              header.names.forEach((n, k) => cx.locals.set(n.name, { ...n, type: n.type ?? params?.[k] ?? null }))
              if (header.end < to && ts[header.end].s < offset && !stops?.within(t.s, ts[header.end].s)) i = header.end
            }
          }
        } else if (t.t === '(' || t.t === '[') {
          stack.push({ locals: cx.locals, kind: 'group', open: t.t })
          cx.locals = new Locals(cx.locals)
          if (t.t === '[') this.comprehension(i, to, cx)
        } else if (t.t === '}' || t.t === ')' || t.t === ']') {
          const top = stack.pop()
          if (top) cx.locals = top.locals
        } else if (t.t === '=>' && stack.at(-1)?.kind === 'match') {
          const top = stack.at(-1)
          cx.locals = new Locals(top.locals)
          let a = i - 1
          let depth = 0
          for (; a > from; a--) {
            const x = ts[a].t
            if (ts[a].k === 'p') {
              if (x === ')' || x === ']' || x === '}') {
                if (depth === 0 && x === '}' && a < i - 1 && ts[a + 1].nl) break
                depth++
              } else if (x === '(' || x === '[' || x === '{') {
                if (depth-- === 0) break
              } else if (x === ',' && depth === 0) break
            }
            if (ts[a].nl && depth === 0) {
              a--
              break
            }
          }
          this.pattern(a + 1, i, top.subject, cx)
        } else if (t.t === '|' && this.pipeClosure(i, to)) {
          const close = this.pipeClosure(i, to)
          for (let j = i + 1; j < close; j++) {
            if (ts[j].k !== 'id' || ts[j].t === 'mut' || ts[j].t === 'move') continue
            let type = null
            const s = ts[j]
            if (ts[j + 1]?.t === ':') {
              const r = parseType(ts, j + 2, close)
              type = r.type
              j = r.i
            }
            cx.locals.set(s.t, { name: s.t, type, s: s.s, e: s.e })
            while (j < close && ts[j].t !== ',') j++
          }
          i = close
        }
        continue
      }
      if (t.k !== 'id' || ts[i - 1]?.t === '.') continue
      if (t.t === 'let') {
        const eq = this.find(i + 1, to, '=')
        if (eq < 0) continue
        const colon = this.find(i + 1, eq, ':')
        const patEnd = colon < 0 ? eq : colon
        const annotated = colon >= 0
        const init = this.expr(eq + 1, to, cx)
        const type = annotated ? parseType(ts, colon + 1, eq).type : init.type
        const last = ts[Math.min(init.i, to) - 1]
        // What a `let` binds is not known in its own value.
        const inside = stops ? stops.within(ts[eq].s, last.e) : offset <= last.e && offset > ts[eq].s
        let p = i + 1
        while (ts[p]?.t === 'mut' || ts[p]?.t === 'assert') p++
        const single = patEnd === p + 1 && ts[p].k === 'id'
        const l = single && { name: ts[p].t, type, s: ts[p].s, e: ts[p].e, annotated, init: eq + 1 }
        if (l) onLet?.(l, init)
        const bind = cx => {
          if (!l) this.pattern(p, patEnd, type, cx)
          else if (l.name !== '_') cx.locals.set(l.name, l)
        }
        if (!inside) bind(cx)
        else if (stops) {
          const own = { ...cx, locals: new Locals(cx.locals) }
          bind(own)
          stops.reach(ts[eq].s, own.locals)
          stops.later(last.e, () => bind(cx))
        }
        i = eq
      } else if (t.t === 'for') {
        const kw = this.find(i + 1, to, 'in')
        if (kw < 0) continue
        const colon = this.find(i + 1, kw, ':')
        let e = kw + 1
        if (ts[e]?.t === 'mut' || ts[e]?.t === 'move') e++
        const src = this.expr(e, to, cx, true)
        const item = colon >= 0 ? parseType(ts, colon + 1, kw).type : this.itemOf(src.type)
        const inner = { ...cx, locals: new Locals([], cx.locals.all) }
        this.pattern(i + 1, colon < 0 ? kw : colon, item, inner)
        const at = this.find(src.i, to, '{')
        if (at >= 0) pending = { at, kind: 'block', binds: [...inner.locals.values()] }
        i = kw
      } else if (t.t === 'match') {
        const s = ts[i + 1]?.t === 'move' || ts[i + 1]?.t === 'mut' ? i + 2 : i + 1
        const src = this.expr(s, to, cx, true)
        const at = ts[src.i]?.t === '{' ? src.i : this.find(src.i, to, '{')
        if (at >= 0 && pending?.at !== at) pending = { at, kind: 'match', subject: src.type }
      } else if (t.t === 'catch' && ts[i + 1]?.t === '{') pending = { at: i + 1, kind: 'match', subject: null }
      else if (t.t === 'provide' && ts[i + 1]?.t === '{') pending = { at: i + 1, kind: 'block' }
      else if (t.t === 'is') {
        const start = this.chainStart(i)
        const subject = start < i ? this.expr(start, i, cx).type : null
        const end = this.patternEnd(i + 1, to)
        this.pattern(i + 1, end, subject, cx)
        i = end - 1
      } else if (t.t === 'loop' && ts[i + 1]?.t === '(') {
        const close = skip(ts, i + 1, to)
        const binds = []
        for (let j = i + 2; j < close - 1; j++) {
          if (ts[j].k !== 'id') continue
          const s = ts[j]
          let type = null
          j++
          if (ts[j]?.t === ':') {
            const r = parseType(ts, j + 1, close - 1)
            type = r.type
            j = r.i
          }
          if (ts[j]?.t === '=') {
            const r = this.expr(j + 1, close - 1, cx)
            type ??= r.type
            j = r.i
          }
          binds.push({ name: s.t, type, s: s.s, e: s.e })
          while (j < close - 1 && ts[j].t !== ',') j++
        }
        const body = { at: close, kind: 'block', binds }
        pending = body
        if (stops?.within(t.s, ts[close - 1].s)) stops.later(ts[close - 1].e, () => (pending = body))
        else if (offset > ts[close - 1].s) i = close - 1
      }
    }
    stops?.reach(offset, cx.locals)
  }

  /** Index of the first `what` at this bracket depth, stopping at a statement end. */
  find(i, end, what) {
    const ts = this.ts
    for (let n = 0; i < end && n < 400; n++) {
      const t = ts[i]
      if (t.t === what && t.k !== 'str') return i
      if (t.k === 'p') {
        if (t.t === ')' || t.t === ']' || t.t === '}' || t.t === ';') return -1
        if (t.t === '(' || t.t === '[' || t.t === '{') {
          i = skip(ts, i, end)
          continue
        }
      }
      if (t.t === 'let' && n) return -1
      i++
    }
    return -1
  }

  pipeClosure(i, to) {
    const ts = this.ts
    const prev = ts[i - 1]
    if (prev && !'(,={'.includes(prev.t) && prev.t !== '=>' && !(prev.t === ')' && ts[i + 2]?.t === ':')) return 0
    for (let j = i + 1; j < to && j < i + 30; j++) if (ts[j].t === '|') return j
    return 0
  }

  /** The binders of a `{ a, b => ... }` block, or null when `i` opens anything else. */
  closureHeader(i, to) {
    const ts = this.ts
    const names = []
    let j = i + 1
    if (ts[j]?.t === '=>') return { names, end: j }
    let close = 0
    if (ts[j]?.t === '(') {
      close = skip(ts, j, to)
      if (ts[close]?.t !== '->') return null
      j++
    }
    for (let n = 0; j < to && n < 40; n++) {
      if (close && j >= close - 1) {
        const r = parseType(ts, close + 1, to)
        return ts[r.i]?.t === '=>' ? { names, end: r.i } : null
      }
      while (ts[j]?.t === 'mut' || ts[j]?.t === 'move') j++
      if (ts[j]?.k !== 'id') return null
      const l = { name: ts[j].t, type: null, s: ts[j].s, e: ts[j].e }
      j++
      if (ts[j]?.t === ':') {
        // A type here must not swallow the closure's own `=>`.
        const r = parseType(ts, j + 1, to)
        l.type = r.type
        l.annotated = true
        j = r.i
      }
      names.push(l)
      if (ts[j]?.t === '=>') return { names, end: j }
      if (ts[j]?.t === ',') j++
      else if (!close || j < close - 1) return null
    }
    return null
  }

  /** Parameter types the callee gives the closure that opens at `i`. */
  closureParams(i, cx) {
    const ts = this.ts
    let callEnd = i
    let arg = -1
    if (ts[i - 1]?.t === '(' || ts[i - 1]?.t === ',') {
      // An argument: walk back to the call's `(`, counting commas.
      let depth = 0
      arg = 0
      for (let j = i - 1; j >= 0; j--) {
        const x = ts[j]
        if (x.k !== 'p') continue
        if (x.t === ')' || x.t === ']' || x.t === '}') depth++
        else if (x.t === '(' || x.t === '[' || x.t === '{') {
          if (depth-- === 0) {
            if (x.t !== '(') return null
            callEnd = j
            break
          }
        } else if (x.t === ',' && depth === 0) arg++
      }
    } else if (ts[i - 1]?.t === ')') {
      let depth = 0
      for (let j = i - 1; j >= 0; j--) {
        if (ts[j].t === ')') depth++
        else if (ts[j].t === '(' && --depth === 0) {
          callEnd = j
          break
        }
      }
    }
    const callee = this.callee(callEnd, cx)
    if (!callee?.decl) return null
    const ps = callee.decl.params
    const p = arg < 0 ? ps.at(-1) : ps[arg + (callee.receiver ? 1 : 0)]
    if (!p?.type?.fn) return null
    const sub = this.receiverSubst(callee)
    if (callee.decl.tparams.length && ts[callEnd]?.t === '(') {
      // Arguments before the closure fix the type parameters.
      const params = callee.receiver ? ps.slice(1) : ps
      const stop = arg < 0 ? skip(ts, callEnd) - 1 : i
      for (let j = callEnd + 1, n = 0; j < stop && (arg < 0 || n < arg); n++) {
        if (ts[j].k === 'id' && ts[j + 1]?.t === ':') j += 2
        if (params[n] && !params[n].type?.fn) this.unify(params[n].type, this.expr(j, stop, cx).type, callee.decl, sub)
        while (j < stop && ts[j].t !== ',') j = '([{'.includes(ts[j].t) && ts[j].k === 'p' ? skip(ts, j, stop) : j + 1
        j++
      }
    }
    return p.type.fn.params.map(x => this.subst(x, sub, callee.decl))
  }

  /** What is called by the tokens ending just before `end` (the `(` or the trailing `{`). */
  callee(end, cx) {
    const ts = this.ts
    let i = end - 1
    if (ts[i]?.t === '>') {
      let depth = 0
      for (; i >= 0; i--) {
        if (ts[i].t === '>') depth++
        else if (ts[i].t === '<' && --depth === 0) break
      }
      i--
    }
    if (ts[i]?.k !== 'id' || KEYWORDS.has(ts[i].t)) return null
    const start = this.chainStart(i + 1)
    return this.member(start, i, cx)
  }

  /** Resolves the name at `i`, the end of the postfix chain that begins at `start`. */
  member(start, i, cx) {
    const ts = this.ts
    const name = ts[i].t
    if (start === i) {
      const local = cx.locals.get(name)
      if (local) return { local, type: local.type }
      const decl = this.ws.resolve(name, cx.ns)
      return decl ? { decl } : null
    }
    // `a.b.C.d`: a plain path unless its head is a local.
    let plain = true
    for (let j = start; j <= i; j++) if (ts[j].k !== (j - start) % 2 ? 'p' : 'id') plain = plain && ((j - start) % 2 ? ts[j].t === '.' : ts[j].k === 'id')
    if (plain && !cx.locals.has(ts[start].t)) {
      const path = ts.slice(start, i + 1).map(t => t.t).join('')
      const decl = this.ws.resolve(path, cx.ns)
      if (decl) return { decl }
      const owner = this.ws.resolve(path.slice(0, path.lastIndexOf('.')), cx.ns)
      const variant = owner?.variants.find(v => v.name === name)
      if (variant) return { decl: owner, variant }
      if (owner && owner.kind !== 'const') {
        // A trait's function called on the type that implements it.
        const m = this.ws.methods(P(owner.q), owner).find(m => m.short === name)
        if (m) return { decl: m, static: true, self: P(owner.q) }
      }
      if (!owner || owner.kind !== 'const') return null
    }
    const receiver = this.expr(start, i - 1, cx).type
    if (!receiver) return null
    return this.memberOf(receiver, name, cx)
  }

  /** A field or method of a type. */
  memberOf(receiver, name, cx) {
    if (receiver.tuple && /^\d+$/.test(name)) return { type: receiver.tuple[+name] ?? null, receiver }
    const owner = this.typeDecl(receiver, cx)
    const field = owner?.fields.find(f => f.name === name)
    if (field) return { field, decl: null, owner, receiver, type: this.subst(field.type, this.bindParams(owner, receiver), owner) }
    if (name === 'clone' || name === 'to_owned') return { builtin: true, receiver, type: { ...receiver, mode: '' } }
    const bound = cx?.tparams?.find(t => t.name === receiver.p)
    const decl =
      this.ws.methods(receiver, cx).find(m => m.short === name) ??
      bound?.bounds.flatMap(b => this.ws.tables().byOwner.get(this.ws.resolve(b, cx.ns)?.q) ?? []).find(m => m.short === name)
    return decl ? { decl, receiver } : null
  }

  typeDecl(t, from) {
    if (!t?.p) return null
    let d = this.ws.resolveFrom(t.p, from)
    for (let n = 0; d?.kind === 'type' && d.type?.p && n < 5; n++) d = this.ws.resolveFrom(d.type.p, d)
    return d && (d.kind === 'struct' || d.kind === 'enum' || d.kind === 'service' || d.kind === 'trait') ? d : null
  }

  bindParams(owner, t) {
    const sub = new Map()
    owner?.tparams.forEach((tp, i) => sub.set(tp.name, t.a?.[i] ?? null))
    return sub
  }

  receiverSubst({ decl, receiver, self }) {
    const sub = new Map()
    if (receiver && decl.params[0]) this.unify(decl.params[0].type, receiver, decl, sub)
    if (receiver ?? self) sub.set('Self', receiver ?? self)
    return sub
  }

  /** Matches a signature's type against a real one, filling type parameters. */
  unify(want, got, decl, sub) {
    if (!want || !got) return
    if (want.p && !want.a?.length && decl.tparams.some(t => t.name === want.p)) {
      if (!sub.get(want.p)) sub.set(want.p, { ...got, mode: '' })
      return
    }
    if (want.slice !== undefined) this.unify(want.slice, got.slice !== undefined ? got.slice : got.a?.[0], decl, sub)
    else if (want.tuple) want.tuple.forEach((w, i) => this.unify(w, got.tuple?.[i], decl, sub))
    else if (want.fn && got.fn) {
      want.fn.params.forEach((w, i) => this.unify(w, got.fn.params[i], decl, sub))
      this.unify(want.fn.ret, got.fn.ret, decl, sub)
    } else want.a?.forEach((w, i) => this.unify(w, got.a?.[i], decl, sub))
  }

  /** Fills type parameters, and spells names so they resolve outside the signature's own namespace. */
  subst(t, sub, decl) {
    if (!t) return null
    if (t.fn) return { fn: { params: t.fn.params.map(x => this.subst(x, sub, decl)), ret: this.subst(t.fn.ret, sub, decl) }, mode: t.mode }
    if (t.tuple) return { tuple: t.tuple.map(x => this.subst(x, sub, decl)), mode: t.mode }
    if (t.slice !== undefined) return { slice: this.subst(t.slice, sub, decl), mode: t.mode }
    if (sub.has(t.p)) {
      const real = sub.get(t.p)
      return real && t.mode === 'view' ? { ...real, mode: 'view' } : real
    }
    if (decl?.tparams.some(tp => tp.name === t.p)) return null
    const a = (t.a ?? []).map(x => this.subst(x, sub, decl))
    const target = decl ? this.ws.resolveFrom(t.p, decl) : null
    return { p: target ? shortName(target.q) : t.p, a, mode: t.mode }
  }

  /** What `for x in value` binds. */
  itemOf(t) {
    if (!t) return null
    if (t.range) return t.range
    if (t.slice !== undefined) return t.slice
    const head = this.ws.head(t)
    if (head === 'std.Vec' || head === 'buf' || head === 'std.Set') return t.a?.[0] ?? null
    if (head === 'std.Map') return { tuple: t.a ?? [] }
    return null
  }

  /** Walks back from `end` over one postfix chain: `a.b(c)[d]?.e`. */
  chainStart(end) {
    const ts = this.ts
    let i = end - 1
    for (;;) {
      const t = ts[i]
      if (!t) return i + 1
      if (t.t === '?' && t.k === 'p') {
        i--
        continue
      }
      if (t.k === 'p' && (t.t === ')' || t.t === ']' || t.t === '}' || t.t === '>')) {
        const open = { ')': '(', ']': '[', '}': '{', '>': '<' }[t.t]
        let depth = 0
        let j = i
        for (; j >= 0; j--) {
          if (ts[j].k !== 'p') continue
          if (ts[j].t === t.t) depth++
          else if (ts[j].t === open && --depth === 0) break
        }
        if (j < 0) return i
        const before = ts[j - 1]
        const attached = before && !ts[j].nl && (before.k === 'id' ? !KEYWORDS.has(before.t) || before.t === 'self' : t.t !== '}' ? ')]>?'.includes(before.t) || before.k === 'str' : before.t === ')' || before.t === '>')
        if (!attached) return t.t === '>' ? end - 1 : j
        i = j - 1
        continue
      }
      if (t.k === 'id' || t.k === 'num' || t.k === 'str' || t.k === 'char') {
        if (t.tag) {
          i--
          continue
        }
        if (ts[i - 1]?.t === '.' && ts[i - 1].k === 'p') {
          const b = ts[i - 2]
          const spaced = b && b.e < ts[i - 1].s && (ts[i - 1].nl === 0 || /^[A-Z]/.test(t.t))
          if (b && !spaced && (b.k === 'id' ? !KEYWORDS.has(b.t) || b.t === 'self' || b.t === 'Self' : b.k !== 'p' || ')]}?>'.includes(b.t))) {
            i -= 2
            continue
          }
          return i - 1
        }
        return i
      }
      return i + 1
    }
  }

  comprehension(i, to, cx) {
    const ts = this.ts
    const close = skip(ts, i, to)
    for (let j = i + 1; j < close - 1; j++) {
      const t = ts[j]
      if (t.k === 'p') {
        if ('([{'.includes(t.t)) j = skip(ts, j, close) - 1
      } else if (t.t === 'for') {
        const kw = this.find(j + 1, close, 'in')
        if (kw < 0) return
        const src = this.expr(kw + 1, close - 1, cx)
        this.pattern(j + 1, kw, this.itemOf(src.type), cx)
        return
      }
    }
  }

  patternEnd(i, to) {
    const ts = this.ts
    let first = true
    while (i < to) {
      const t = ts[i]
      if (t.k === 'p') {
        if (t.t === '{' && !(ts[i - 1].k === 'id' && this.looksLikeFields(i, to))) return i
        if (t.t === '(' || t.t === '{' || t.t === '[') {
          i = skip(ts, i, to)
          first = false
          continue
        }
        if (t.t !== '.' && t.t !== '|' && t.t !== '..') return i
      } else if (t.nl && !first && ts[i - 1].t !== '|') return i
      else if (t.t === 'else' || t.t === 'is') return i
      first = false
      i++
    }
    return i
  }

  /** `{ a, b: c, .. }` directly followed by more header is a pattern's fields, not the block. */
  looksLikeFields(i, to) {
    const close = skip(this.ts, i, to)
    const next = this.ts[close]
    for (let j = i + 1; j < close - 1; j++) {
      const t = this.ts[j]
      if (!(t.k === 'id' && !KEYWORDS.has(t.t)) && !(t.k === 'p' && ',:|().{}'.includes(t.t)) && t.t !== '..' && t.k !== 'num' && t.k !== 'str') return false
    }
    return !!next && (next.t === '{' || next.t === '&&' || next.t === '||' || next.t === ')' || next.t === '|')
  }

  /** Binds the names a pattern introduces. */
  pattern(i, end, type, cx, depth = 0) {
    if (depth > MAX_DEPTH) return
    // `.A(x) | .B(x)` binds one `x`: the first spelling stands for all of them.
    const names = cx.names ?? new Map()
    if (!cx.names) cx = { ...cx, names }
    const bind = l => {
      const first = names.get(l.name)
      if (first && first.s !== l.s) {
        first.also = [...(first.also ?? []), l.s]
        return
      }
      names.set(l.name, l)
      cx.locals.set(l.name, l)
    }
    const ts = this.ts
    while (i < end) {
      const t = ts[i]
      if (t.k !== 'id' && t.t !== '.' && t.t !== '(') {
        i++
        continue
      }
      if (t.t === 'if') return
      if (t.t === 'mut' || t.t === 'move' || t.t === 'view') {
        i++
        continue
      }
      if (t.t === '(') {
        const close = skip(ts, i, end)
        let n = 0
        for (let j = i + 1; j < close - 1; n++) {
          let e = j
          while (e < close - 1 && ts[e].t !== ',') e = '([{'.includes(ts[e].t) && ts[e].k === 'p' ? skip(ts, e, close - 1) : e + 1
          this.pattern(j, e, type?.tuple?.[n] ?? null, cx, depth + 1)
          j = e + 1
        }
        i = close
        continue
      }
      // A path: `.Some`, `Option.Some`, `demo.Bad`, or a lone name that binds.
      let j = i
      let path = ''
      while (j < end && (ts[j].k === 'id' || ts[j].t === '.') && !(ts[j].k === 'id' && j > i && ts[j - 1].k === 'id')) path += ts[j++].t
      const next = ts[j]
      const opens = j < end && (next.t === '(' || next.t === '{')
      if (!opens) {
        if (/^[a-z_]\w*$/.test(path) && path !== '_' && !KEYWORDS.has(path)) bind({ name: path, type, s: t.s, e: t.e })
        i = Math.max(j, i + 1)
        continue
      }
      const close = skip(ts, j, end)
      const name = path.split('.').at(-1)
      const written = path.startsWith('.') ? null : this.ws.resolve(path, cx.ns)
      const owner = (written?.kind === 'struct' ? written : null) ?? this.typeDecl(type, cx) ??
        (path.includes('.', 1) ? this.ws.resolve(path.slice(0, path.lastIndexOf('.')), cx.ns) : null)
      const fields = owner?.kind === 'struct' ? owner.fields : owner?.variants.find(v => v.name === name)?.fields ?? []
      const sub = owner && type ? this.bindParams(owner, type) : new Map()
      const fieldType = f => (f ? this.subst(f.type, sub, owner) : null)
      let n = 0
      for (let k = j + 1; k < close - 1; ) {
        let e = k
        while (e < close - 1 && ts[e].t !== ',') e = '([{'.includes(ts[e].t) && ts[e].k === 'p' ? skip(ts, e, close - 1) : e + 1
        if (next.t === '(') this.pattern(k, e, fieldType(fields[n++]), cx, depth + 1)
        else if (ts[k].k === 'id') {
          const f = fieldType(fields.find(f => f.name === ts[k].t))
          if (ts[k + 1]?.t === ':' && k + 1 < e) this.pattern(k + 2, e, f, cx, depth + 1)
          else if (!KEYWORDS.has(ts[k].t)) bind({ name: ts[k].t, type: f, s: ts[k].s, e: ts[k].e, shorthand: true })
        }
        k = Math.max(e, k) + 1
      }
      i = close
    }
  }

  /**
   * The type of the expression at `i` and the index after it. `header` marks an `if`/`match`/`for` head,
   * where `{` opens the body.
   */
  expr(i, end, cx, header = false, depth = 0) {
    const ts = this.ts
    if (depth > 24) return { type: null, i: end }
    let left = this.unary(i, end, cx, header, depth)
    for (;;) {
      const t = ts[left.i]
      if (!t || left.i >= end || (t.k !== 'p' && t.t !== 'is')) return left
      if (STOP.has(t.t) || t.t === '{') return left
      if (t.nl && (t.t === '-' || t.t === '|' || t.t === '.')) return left
      if (t.t === 'is') return { type: BOOL, i: this.patternEnd(left.i + 1, end) }
      if (t.t === '..' || t.t === '..=') {
        const r = this.unary(left.i + 1, end, cx, header, depth + 1)
        const item = left.type ?? r.type ?? U64
        left = { type: { range: item, p: '_' }, i: r.i }
        continue
      }
      let op = t.t
      let next = left.i + 1
      if (op === '<' || op === '>') if (ts[next]?.t === op && ts[next].s === t.e) next++, (op = '+')
      if (op !== '??' && !COMPARE.has(op) && !ARITH.has(op)) return left
      const r = this.unary(next, end, cx, header, depth + 1)
      if (COMPARE.has(op)) left = { type: BOOL, i: r.i }
      else if (op === '??') left = { type: this.handled(left.type, left.fails) ?? r.type, i: r.i }
      else left = { type: left.type ?? r.type, i: r.i }
      if (r.i <= next - 1) return { type: left.type, i: next }
    }
  }

  /** `tag"..."` runs `tag.begin(..)`, then the builder's `finish`. */
  tagged(tag, cx) {
    const begin = this.ws.resolve(`${tag}.begin`, cx.ns)
    const builder = begin ? this.subst(begin.ret, new Map(), begin) : null
    const finish = builder ? this.ws.methods(builder, cx).find(m => m.short === 'finish') : null
    return finish ? this.subst(finish.ret, new Map(), finish) : null
  }

  unwrap(t) {
    const head = this.ws.head(t)
    return head === 'std.Option' || head === 'std.Result' ? t.a?.[0] ?? null : t
  }

  /** What `?`, `??` or `catch` leaves: a failing call keeps its `Option`, anything else is opened. */
  handled(t, fails) {
    if (fails === true) return t
    const inner = this.unwrap(t)
    return fails && inner !== t ? null : inner
  }

  /** Whether a call can fail. `fails E`, where no type is called `E`, depends on the closure passed. */
  failure(callee) {
    const d = callee?.decl
    if (!d?.fails?.length) return false
    return d.fails.every(e => /^[A-Z]\d?$/.test(e) && !this.ws.resolveFrom(e, d)) ? 'maybe' : true
  }

  /** `try f()` is a `Result` of what `f` gives and the one error it fails with. */
  tried({ type, i, errors }) {
    return { type: type ? P('Result', type, errors?.length === 1 ? errors[0] : null) : null, i }
  }

  unary(i, end, cx, header, depth) {
    const ts = this.ts
    const t = ts[i]
    if (!t || i >= end || depth > MAX_DEPTH) return { type: null, i: end }
    if (t.k === 'p' && (t.t === '-' || t.t === '~')) return this.unary(i + 1, end, cx, header, depth + 1)
    if (t.t === '!') return { type: BOOL, i: this.unary(i + 1, end, cx, header, depth + 1).i }
    if (t.k === 'id' && (t.t === 'move' || t.t === 'mut' || t.t === 'view')) return this.unary(i + 1, end, cx, header, depth + 1)
    if (t.t === 'try' && t.k === 'id' && ts[i + 1]?.t !== '{') return this.tried(this.unary(i + 1, end, cx, header, depth + 1))
    return this.postfix(this.primary(i, end, cx, header, depth), end, cx, header, depth, i)
  }

  primary(i, end, cx, header, depth) {
    const ts = this.ts
    const t = ts[i]
    if (t.k === 'num') {
      const m = /([ui](?:8|16|32|64)|f(?:16|32|64))$/.exec(t.t)
      return { type: m && !/^0x/i.test(t.t) ? P(m[1]) : null, i: i + 1 }
    }
    if (t.k === 'char') return { type: null, i: i + 1 }
    if (t.k === 'str') {
      const bytes = /^b"/.test(this.file.text.slice(t.s, t.s + 2))
      return { type: bytes ? { slice: P('u8') } : STR, i: i + 1 }
    }
    if (t.t === '(') {
      const close = skip(ts, i, end)
      const parts = []
      for (let j = i + 1; j < close - 1; ) {
        const r = this.expr(j, close - 1, cx, false, depth + 1)
        parts.push(r.type)
        j = Math.max(r.i, j + 1)
        while (j < close - 1 && ts[j].t !== ',') j++
        j++
      }
      const type = close === i + 2 ? { tuple: [] } : parts.length === 1 && ts[close - 2].t !== ',' ? parts[0] : { tuple: parts }
      return { type, i: close }
    }
    if (t.t === '[') {
      const close = skip(ts, i, end)
      if (close === i + 2) return { type: null, i: close }
      const inner = { ...cx, locals: new Locals(cx.locals) }
      this.comprehension(i, close, inner)
      const r = this.expr(i + 1, close - 1, inner, false, depth + 1)
      return { type: r.type ? P('Vec', r.type) : null, i: close }
    }
    if (t.t === '{') return { type: null, i: skip(ts, i, end) }
    if (t.t === '.') {
      let j = i + 2
      if (ts[j]?.t === '(' && !ts[j].nl) j = skip(ts, j, end)
      else if (ts[j]?.t === '{' && !header) j = skip(ts, j, end)
      return { type: null, i: Math.min(j, end) }
    }
    if (t.k !== 'id') return { type: null, i: i + 1 }
    if (t.t === 'true' || t.t === 'false') return { type: BOOL, i: i + 1 }
    if (t.t === 'if' || t.t === 'match') {
      const cond = this.expr(i + 1, end, cx, true, depth + 1)
      let j = this.find(cond.i, end, '{')
      if (j < 0) return { type: null, i: end }
      let type = null
      if (t.t === 'if') {
        const inner = { ...cx, locals: new Locals(cx.locals) }
        const is = this.find(i + 1, j, 'is')
        if (is > 0) this.pattern(is + 1, j, this.expr(this.chainStart(is), is, cx, true, depth + 1).type, inner)
        type = this.blockType(j, end, inner, depth)
      } else type = this.matchType(j, end, cond.type, cx, depth)
      j = skip(ts, j, end)
      while (ts[j]?.t === 'else' && j < end) {
        j++
        if (ts[j]?.t === 'if') {
          const r = this.primary(j, end, cx, header, depth + 1)
          return { type: type ?? r.type, i: r.i }
        }
        type ??= this.blockType(j, end, cx, depth)
        j = skip(ts, j, end)
      }
      return { type, i: j }
    }
    if (['for', 'while', 'loop', 'provide', 'try', 'scope', 'fork', 'all', 'race'].includes(t.t) && ts[i + 1]?.t !== '.') {
      const j = this.find(i + 1, end, '{')
      if (j < 0) return { type: null, i: i + 1 }
      let k = skip(ts, j, end)
      if (t.t === 'provide' && ts[k]?.t === '{') k = skip(ts, k, end)
      if (t.t === 'try' && ts[k]?.t === 'catch') {
        const type = this.blockType(j, end, cx, depth)
        return { type, i: skip(ts, k + 1, end) }
      }
      if (t.t === 'for' && ts[k]?.t === 'else') k = skip(ts, k + 1, end)
      return { type: null, i: k }
    }
    if (['return', 'break', 'fail', 'continue', 'assert'].includes(t.t)) {
      if (!ts[i + 1] || ts[i + 1].nl || STOP.has(ts[i + 1].t)) return { type: null, i: i + 1 }
      return { type: null, i: this.expr(i + 1, end, cx, header, depth + 1).i }
    }
    if (t.t === 'Self' && cx.self) return { type: cx.self, i: i + 1 }
    const local = cx.locals.get(t.t)
    if (local) return { type: local.type, i: i + 1 }
    // The longest path that names a declaration.
    let j = i + 1
    const segs = [t.t]
    while (ts[j]?.t === '.' && !ts[j].nl && ts[j + 1]?.k === 'id' && j + 1 < end) {
      segs.push(ts[j + 1].t)
      j += 2
    }
    if (ts[j]?.tag && j < end) return { type: this.tagged(segs.join('.'), cx), i: j + 1 }
    for (let n = segs.length; n > 0; n--) {
      const d = this.ws.resolve(segs.slice(0, n).join('.'), cx.ns)
      if (!d) continue
      let k = i + n * 2 - 1
      if (d.kind === 'fn') return { type: null, i: k, callee: { decl: d } }
      if (d.kind === 'const') return { type: this.subst(d.type, new Map(), d), i: k }
      if (d.kind !== 'struct' && d.kind !== 'enum' && d.kind !== 'type') return { type: null, i: k }
      let a = []
      if (ts[k]?.t === '<') {
        const close = skipAngles(ts, k, end)
        if (close > 0) {
          a = argTypes(ts, k + 1, close - 1)
          k = close
        }
      }
      const type = P(segs.slice(0, n).join('.'), ...a)
      if (d.kind === 'enum' && ts[k]?.t === '.') {
        const v = d.variants.find(v => v.name === ts[k + 1]?.t)
        if (v) {
          k += 2
          if (ts[k]?.t === '<') k = Math.max(skipAngles(ts, k, end), k)
          const args = ts[k]?.t
          if ((args === '(' || (args === '{' && !header)) && !ts[k].nl) {
            if (!a.length && d.tparams.length) {
              const sub = new Map()
              const close = skip(ts, k, end)
              if (args === '(') this.unify(v.fields[0]?.type, this.expr(k + 1, close - 1, cx, false, depth + 1).type, d, sub)
              type.a = d.tparams.map(tp => sub.get(tp.name) ?? null)
            }
            k = skip(ts, k, end)
          }
          return { type, i: k }
        }
      }
      if (d.kind === 'struct' && ts[k]?.t === '{' && !ts[k].nl && !header) {
        if (d.tparams.length && !a.length) type.a = d.tparams.map(() => null)
        return { type, i: skip(ts, k, end) }
      }
      if (d.kind === 'type' && ts[k]?.t === '(') return { type, i: skip(ts, k, end) }
      const m = ts[k]?.t === '.' && ts[k + 1]?.k === 'id' ? this.ws.methods(type, cx).find(m => m.short === ts[k + 1].t) : null
      if (m) return { type: null, i: k + 2, callee: { decl: m, self: type } }
      return { type: null, i: k }
    }
    return { type: null, i: i + 1 }
  }

  /** The value of a block: the type of its last statement. */
  blockType(i, end, cx, depth) {
    return this.tailType(i, i + 1, skip(this.ts, i, end), cx, depth)
  }

  /** The type of the last statement between `from` and the `}` at `close - 1`, in a block opened at `open`. */
  tailType(open, from, close, cx, depth) {
    const ts = this.ts
    if (depth > 12 || close - 1 <= from) return null
    let last = from
    for (let j = from; j < close - 1; ) {
      const t = ts[j]
      if (j > from && (ts[j - 1].t === ';' || (t.nl && !continues(ts[j - 1], t)))) last = j
      j = t.k === 'p' && '([{'.includes(t.t) ? skip(ts, j, close - 1) : j + 1
    }
    let inner = cx
    if (last > from) {
      inner = { ...cx, locals: new Locals(cx.locals) }
      this.walk(from, close - 1, ts[last].s, inner)
    }
    const r = this.expr(last, close - 1, inner, false, depth + 1)
    return r.i >= close - 1 ? r.type : null
  }

  /** The type of the first arm that has one. */
  matchType(i, end, subject, cx, depth) {
    const ts = this.ts
    const close = skip(ts, i, end)
    let start = i + 1
    for (let j = i + 1; j < close - 1; ) {
      if (ts[j].t !== '=>') {
        j = ts[j].k === 'p' && '([{'.includes(ts[j].t) ? skip(ts, j, close) : j + 1
        continue
      }
      const inner = { ...cx, locals: new Locals(cx.locals) }
      this.pattern(start, j, subject, inner)
      const block = ts[j + 1]?.t === '{' && !this.closureHeader(j + 1, close)
      const r = block
        ? { type: this.blockType(j + 1, close, inner, depth + 1), i: skip(ts, j + 1, close) }
        : this.expr(j + 1, close - 1, inner, false, depth + 1)
      if (r.type) return r.type
      j = Math.max(r.i, j + 1)
      if (ts[j]?.t === ',') j++
      start = j
    }
    return null
  }

  postfix(left, end, cx, header, depth, start) {
    const ts = this.ts
    let { type, i, callee } = left
    // A pending failure: the next `?` or `??` handles it and leaves an `Option` alone.
    let fails = false
    let errors = null
    for (;;) {
      const t = ts[i]
      if (!t || i >= end) break
      if (t.t === '.' && t.k === 'p') {
        const name = ts[i + 1]
        if (!name || i + 1 >= end || (name.k !== 'id' && name.k !== 'num')) break
        // ` .Variant` after a space starts a new value.
        if (ts[i - 1].e < t.s && (!t.nl || /^[A-Z]/.test(name.t))) break
        const m = type ? this.memberOf(type, name.t, cx) : null
        callee = m?.decl ? m : m?.builtin ? { builtin: m.type } : m?.type?.fn ? { local: m.type } : null
        type = m?.type ?? null
        i += 2
        continue
      }
      let targs = null
      let j = i
      if (t.t === '<' && !t.nl) {
        const close = skipAngles(ts, i, end)
        if (close > 0 && (ts[close]?.t === '(' || ts[close]?.t === '{')) {
          targs = argTypes(ts, i + 1, close - 1)
          j = close
        }
      }
      if (ts[j]?.t === '(' && !ts[j].nl && j < end) {
        const close = skip(ts, j, end)
        type = this.call(callee, targs, j, close, cx, depth, type)
        fails = this.failure(callee)
        errors = fails === true ? callee.decl.fails.map(e => this.subst(P(e), new Map(), callee.decl)) : null
        callee = null
        i = close
        // A trailing closure may decide the result: `xs.fold(0) { ... }`.
        if (!header && ts[i]?.t === '{' && !ts[i].nl && i < end) i = skip(ts, i, end)
        continue
      }
      if (ts[j]?.t === '{' && !ts[j].nl && !header && callee?.decl && this.closureHeader(j, end)) {
        type = this.call(callee, targs, j, -1, cx, depth, type)
        fails = this.failure(callee)
        callee = null
        i = skip(ts, j, end)
        continue
      }
      if (t.t === '[' && !t.nl && i > start) {
        const close = skip(ts, i, end)
        const range = this.find(i + 1, close, '..') > 0 || this.find(i + 1, close, '..=') > 0
        const item = this.itemOf(type)
        if (range) type = this.ws.head(type) === 'str' ? STR : item ? { slice: item } : null
        else type = this.ws.head(type) === 'str' ? null : item
        i = close
        continue
      }
      if (t.t === '?' && t.k === 'p') {
        type = this.handled(type, fails)
        fails = false
        i++
        continue
      }
      if (t.t === 'catch' && t.k === 'id' && ts[i + 1]?.t === '{') {
        type = this.handled(type, fails)
        i = skip(ts, i + 1, end)
        fails = false
        continue
      }
      break
    }
    return { type, i, fails, errors }
  }

  call(callee, targs, open, close, cx, depth, fnType) {
    if (callee?.builtin) return callee.builtin
    const d = callee?.decl
    if (!d) return (callee?.local ?? fnType)?.fn?.ret ?? null
    if (d.kind !== 'fn') return null
    const sub = this.receiverSubst(callee)
    targs?.forEach((t, k) => d.tparams[k] && sub.set(d.tparams[k].name, t))
    const params = callee.receiver ? d.params.slice(1) : d.params
    const ts = this.ts
    if (d.tparams.length && close > 0) {
      let n = 0
      for (let j = open + 1; j < close - 1; n++) {
        if (ts[j].k === 'id' && ts[j + 1]?.t === ':') j += 2
        const want = params[n]?.type
        if (want?.fn && ts[j]?.t === '{') this.closureResult(want, j, close, cx, sub, d, depth)
        else if (want) this.unify(want, this.expr(j, close - 1, cx, false, depth + 1).type, d, sub)
        while (j < close - 1 && ts[j].t !== ',') j = '([{'.includes(ts[j].t) && ts[j].k === 'p' ? skip(ts, j, close) : j + 1
        j++
      }
    }
    const trailing = close < 0 ? open : ts[close]?.t === '{' && !ts[close].nl ? close : -1
    const last = params.at(-1)?.type
    if (trailing >= 0 && last?.fn && d.tparams.length) this.closureResult(last, trailing, ts.length, cx, sub, d, depth)
    return this.subst(d.ret, sub, d)
  }

  /** Reads `U` off the body of the closure passed for a `T -> U` parameter. */
  closureResult(want, i, end, cx, sub, d, depth) {
    const header = this.closureHeader(i, end)
    if (!header || !want.fn.ret) return
    const inner = { ...cx, locals: new Locals(cx.locals) }
    header.names.forEach((n, k) => inner.locals.set(n.name, { ...n, type: n.type ?? this.subst(want.fn.params[k], sub, d) }))
    const close = skip(this.ts, i, end)
    this.unify(want.fn.ret, this.tailType(i, header.end + 1, close, inner, depth), d, sub)
  }
}

/** Whether `t`, first on its line, carries on the expression that ended with `prev`. */
export function continues(prev, t) {
  if (t.k === 'p' && (t.t === '.' || t.t === '?' || t.t === ')' || t.t === ']' || t.t === '}' || t.t === ',')) return true
  if (t.k === 'p' ? COMPARE.has(t.t) || t.t === '??' || t.t === '+' || t.t === '*' || t.t === '/' : t.t === 'else' || t.t === 'is' || t.t === 'catch') return true
  return prev.k === 'p' && (COMPARE.has(prev.t) || ARITH.has(prev.t) || ASSIGN.has(prev.t) || prev.t === '??' || prev.t === '.' || prev.t === '->')
}

function argTypes(ts, i, end) {
  const out = []
  while (i < end) {
    const r = parseType(ts, i, end)
    out.push(r.type)
    i = Math.max(r.i, i + 1)
    if (ts[i]?.t === ',') i++
  }
  return out
}

/** `std.Vec` prints as `Vec`; names outside the prelude stay qualified. */
export function shortName(q) {
  return PRELUDE_NAMES.get(q) ?? q
}

/** The file as seen from inside one of its strings, so `${x.` completes like code. `d.body` does not index these tokens. */
export function holeFile(file, tokens) {
  const content = { text: file.text, all: file.all, ts: code(tokens) }
  return Object.create(file, { content: { value: content }, hole: { value: true } })
}
