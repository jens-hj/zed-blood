// Declarations and types, read from tokens. Tolerates half-typed code: an item that does not parse is
// skipped and the next one still counts.
import { code, lex, skip, skipAngles } from './lexer.mjs'

/**
 * @typedef {{p?: string, a?: Type[], tuple?: Type[], slice?: Type, fn?: {params: Type[], ret: Type|null}, mode?: string}} Type
 *   `p` is a dotted path as written.
 * @typedef {{name: string, type: Type|null, mode: string, s: number, e: number, text: string}} Param
 * @typedef {{kind: string, name: string, ns: string, q: string, owner: string, short: string, file?: string,
 *   s: number, e: number, ns_: number, ne: number, sig: string, doc: string, vis: string, params: Param[],
 *   tparams: {name: string, bounds: string[]}[], ret: Type|null, type: Type|null, fields: any[], variants: any[],
 *   derives: string[], body: [number, number]|null, trait?: string, target?: Type|null, std?: boolean}} Decl
 */

const ITEM = new Set(['fn', 'struct', 'enum', 'const', 'type', 'trait', 'impl', 'service', 'layer', 'bundle', 'test', 'prop', 'namespace'])
const MODIFIER = new Set(['pub', 'priv', 'linear', 'shareable', 'extern'])

/** Real code nests types 10 deep and items 2: what goes on much further is not worth a stack overflow. */
const MAX_DEPTH = 64

/** Parses one type at `i`. Returns the type (null when unreadable) and the index after it, at most `end`. */
export function parseType(ts, i, end = ts.length, depth = 0) {
  if (depth > MAX_DEPTH) return { type: null, i: end }
  const r = typeAt(ts, i, end, depth + 1)
  return r.i <= end ? r : { type: r.type, i: end }
}

function typeAt(ts, i, end, depth) {
  let mode = ''
  while (i < end && ts[i].k === 'id' && ['mut', 'move', 'view', 'dyn'].includes(ts[i].t)) mode = ts[i++].t
  const t = ts[i]
  if (!t || i >= end) return { type: null, i }
  let type = null
  if (t.t === '(') {
    const close = skip(ts, i, end)
    const parts = typeList(ts, i + 1, close - 1, depth)
    i = close
    if (ts[i]?.t === '->' && i < end) return arrow(ts, i, end, parts, mode, depth)
    type = parts.length === 1 && ts[close - 2]?.t !== ',' ? parts[0] : { tuple: parts }
  } else if (t.t === '[') {
    const close = skip(ts, i, end)
    type = { slice: parseType(ts, i + 1, close - 1, depth).type }
    i = close
  } else if (t.t === '|' || t.t === '||') {
    let j = i + 1
    if (t.t === '|') {
      while (j < end && ts[j].t !== '|') j++
      if (j >= end) return { type: null, i: end }
    }
    const parts = t.t === '|' ? typeList(ts, i + 1, j, depth) : []
    i = t.t === '|' ? j + 1 : j
    if (ts[i]?.t === '->') return arrow(ts, i, end, parts, mode, depth)
    return { type: { fn: { params: parts, ret: { tuple: [] } }, mode }, i }
  } else if (t.k === 'id' && t.t === 'fn' && ts[i + 1]?.t === '(') {
    return parseType(ts, i + 1, end, depth)
  } else if (t.k === 'id') {
    let p = t.t
    i++
    while (i + 1 < end && ts[i].t === '.' && ts[i + 1].k === 'id' && !ts[i].nl) {
      p += '.' + ts[i + 1].t
      i += 2
    }
    type = { p, a: [] }
    if (i < end && ts[i].t === '<') {
      const close = skipAngles(ts, i, end)
      if (close > 0) {
        type.a = typeList(ts, i + 1, close - 1, depth)
        i = close
      }
    }
  } else return { type: null, i: i + 1 }
  if (type && mode) type = { ...type, mode }
  if (i < end && ts[i].t === '->' && type) return arrow(ts, i, end, [type], '', depth)
  return { type, i }
}

function arrow(ts, i, end, params, mode, depth) {
  const ret = parseType(ts, i + 1, end, depth)
  i = ret.i
  while (i < end && ts[i].k === 'id' && (ts[i].t === 'from' || ts[i].t === 'fails')) {
    i = ts[i + 1]?.t === '{' ? skip(ts, i + 1, end) : parseType(ts, i + 1, end, depth).i
  }
  return { type: { fn: { params, ret: ret.type }, mode }, i }
}

function typeList(ts, i, end, depth = 0) {
  const out = []
  while (i < end) {
    if (ts[i].t === ',' || ts[i].t === ';') {
      i++
      continue
    }
    // `name: T` inside a closure type.
    if (ts[i].k === 'id' && ts[i + 1]?.t === ':' && i + 1 < end) i += 2
    const r = parseType(ts, i, end, depth)
    out.push(r.type)
    i = Math.max(r.i, i + 1)
    while (i < end && ts[i].t !== ',') i++
  }
  return out
}

export function show(t) {
  if (!t) return '_'
  const mode = t.mode ? t.mode + ' ' : ''
  if (t.fn) {
    const ps = t.fn.params.map(show)
    return `${mode}${ps.length === 1 && !t.fn.params[0]?.mode && !t.fn.params[0]?.tuple ? ps[0] : `(${ps.join(', ')})`} -> ${show(t.fn.ret)}`
  }
  if (t.tuple) return `${mode}(${t.tuple.map(show).join(', ')})`
  if (t.slice !== undefined) return `${mode}[${show(t.slice)}]`
  return mode + t.p + (t.a?.length ? `<${t.a.map(show).join(', ')}>` : '')
}

/** Whether every part of the type is known. */
export function known(t) {
  if (!t) return false
  if (t.fn) return t.fn.params.every(known) && known(t.fn.ret)
  if (t.tuple) return t.tuple.every(known)
  if (t.slice !== undefined) return known(t.slice)
  return t.p !== '_' && (t.a ?? []).every(known)
}

function parseTparams(ts, i) {
  const out = []
  if (ts[i]?.t !== '<') return { tparams: out, i }
  const close = skipAngles(ts, i, ts.length, true)
  if (close < 0) return { tparams: out, i }
  for (let j = i + 1; j < close - 1; j++) {
    if (ts[j].k !== 'id') continue
    const tp = { name: ts[j].t, bounds: [] }
    out.push(tp)
    j++
    if (ts[j]?.t === ':') {
      j++
      while (j < close - 1 && ts[j].t !== ',') {
        if (ts[j].t === '+' || ts[j].t === '?') {
          j++
          continue
        }
        const r = parseType(ts, j, close - 1)
        if (r.type?.p) tp.bounds.push(r.type.p)
        j = Math.max(r.i, j + 1)
      }
    } else while (j < close - 1 && ts[j].t !== ',') j++
  }
  return { tparams: out, i: close }
}

/** `name: Type = default` entries between brackets; commas are optional. */
function parseSlots(text, ts, i, end, docs) {
  const out = []
  while (i < end) {
    const start = i
    let mode = ''
    let vis = ''
    while (ts[i]?.t === '@' && i < end) i = attributeEnd(ts, i, end)
    while (i < end && ts[i].k === 'id' && ts[i + 1]?.k === 'id') {
      if (ts[i].t === 'pub' || ts[i].t === 'priv') vis = ts[i].t
      else mode = ts[i].t
      i++
    }
    if (ts[i]?.t === '...') i++
    if (i < end && ts[i].k === 'id' && ts[i + 1]?.t === ':') {
      const name = ts[i]
      const r = parseType(ts, i + 2, end)
      i = Math.max(r.i, i + 2)
      let hasDefault = false
      if (i < end && ts[i].t === '=') {
        hasDefault = true
        i++
        while (i < end && ts[i].t !== ',' && !(ts[i].k === 'id' && slotStart(ts, i) && (ts[i].nl || ts[i - 1].k !== 'p' || ')]}'.includes(ts[i - 1].t)))) {
          i = '([{'.includes(ts[i].t) && ts[i].k === 'p' ? skip(ts, i, end) : i + 1
        }
      }
      out.push({
        name: name.t, type: r.type, mode, vis, hasDefault, s: name.s, e: name.e,
        text: text.slice(ts[start].s, ts[i - 1].e), doc: docs?.(ts[start].s) ?? '',
      })
    } else if (i < end) i = '([{'.includes(ts[i].t) && ts[i].k === 'p' ? skip(ts, i, end) : i + 1
    if (ts[i]?.t === ',') i++
  }
  return out
}

function slotStart(ts, i) {
  while (ts[i]?.k === 'id' && ts[i + 1]?.k === 'id') i++
  return ts[i + 1]?.t === ':'
}

function attributeEnd(ts, i, end) {
  i++
  while (i < end && (ts[i].k === 'id' || ts[i].t === '.') && !(ts[i].nl && ts[i].k === 'id' && ts[i - 1].k === 'id')) {
    if (ts[i].k === 'id' && ts[i - 1].k === 'id') break
    i++
  }
  if (ts[i]?.t === '(' && !ts[i].nl) i = skip(ts, i, end)
  return i
}

/** Parses a file. `ts` holds code tokens; `all` also has comments. */
export function parse(text) {
  const all = lex(text)
  const ts = code(all)
  // Doc comments, keyed by the offset of the token they sit above.
  const docAt = new Map()
  let doc = []
  for (const t of all) {
    if (t.k === 'doc') doc.push(t.t.replace(/^\/\/\/ ?/, ''))
    else if (t.k !== 'com') {
      if (doc.length) docAt.set(t.s, doc.join('\n'))
      doc = []
    }
  }
  const docs = s => docAt.get(s) ?? ''
  const decls = []
  const manifest = manifestOf(ts)
  if (!manifest) items(text, ts, 0, ts.length, '', null, decls, docs)
  const types = new Set(decls.filter(d => TYPES.has(d.kind) && !d.parent).map(d => inside(d.ns, d.name)))
  for (const d of decls) if (!d.q) fullName(d, q => types.has(q))
  return { text, all, ts, decls, manifest }
}

/** What `package.blood` or `workspace.blood` says. Null for code: a module may be called `workspace.blood` too. */
function manifestOf(ts) {
  const first = ts[0]?.t === '.' ? 1 : 0
  const kind = ts[first]?.t
  if (kind !== 'Package' && kind !== 'Workspace') return null
  const out = { kind, name: '', src: '.', toolchain: '', deps: [], members: [] }
  const string = i => (ts[i]?.k === 'str' ? ts[i].t.slice(1, -1) : null)
  let depth = 0
  // The field we are in. What `test_deps` lists are `deps` too.
  let list = ''
  for (let i = first + 1; i < ts.length; i++) {
    const { t } = ts[i]
    if (t === '{' || t === '[') depth++
    else if (t === '}' || t === ']') depth--
    if (ts[i + 1]?.t !== ':') {
      if (t === 'Dep') list = 'deps'
    } else if (depth === 1) {
      list = t
      if (/^(name|src|toolchain)$/.test(t)) out[t] = string(i + 2) ?? out[t]
    } else if (depth === 3 && t === 'name' && list === 'deps' && string(i + 2)) out.deps.push(string(i + 2))
    if (depth === 2 && list === 'members' && string(i)) out.members.push(string(i))
  }
  return out
}

export const TYPES = new Set(['struct', 'enum', 'type', 'trait', 'service'])

/**
 * Sets the full name of a declaration. `fn Line.total` belongs to this namespace's `Line`. A dotted name that starts
 * with a small letter is a full path, as `fn std.text.trim` inside `namespace std`, unless the namespace has a type of
 * that name. The type may stand in another file: `host` remembers whose it would be.
 * @param {(q: string) => boolean} isType
 */
export function fullName(d, isType) {
  const { parent } = d
  if (parent?.kind !== 'impl' && parent) fullName(parent, isType)
  const first = d.name.split('.')[0]
  const path = !parent && first !== d.name && !/^[A-Z]/.test(first)
  d.host = parent ? parent.host : path ? inside(d.ns, first) : ''
  const scope = parent ? parent.q : path && !isType(d.host) ? '' : d.ns
  d.q = inside(scope, d.name)
  d.owner = d.q.slice(0, -d.short.replace('r#', '').length - 1)
}

const inside = (scope, name) => (scope ? `${scope}.${name}` : name).replaceAll('r#', '')

function items(text, ts, i, end, ns, parent, decls, docs, depth = 0) {
  if (depth > MAX_DEPTH) return
  while (i < end) {
    const start = i
    const derives = []
    let vis = ''
    let mods = ''
    while (i < end) {
      if (ts[i].t === '@') {
        const e = attributeEnd(ts, i, end)
        if (ts[i + 1]?.t === 'derive') {
          for (let j = i + 3; j < e - 1; j++) {
            const r = parseType(ts, j, e - 1)
            if (r.type?.p) derives.push(r.type.p)
            j = Math.max(r.i, j)
          }
        }
        i = Math.max(e, i + 1)
      } else if (MODIFIER.has(ts[i].t) && ts[i + 1]?.k === 'id') {
        if (ts[i].t === 'pub' || ts[i].t === 'priv') vis = ts[i].t
        else mods += ts[i].t + ' '
        i++
      } else break
    }
    if (i >= end) return
    const kw = ts[i]
    if (kw.k !== 'id' || !ITEM.has(kw.t) || (i > start && ts[i - 1].t === '.')) {
      i = kw.k === 'p' && '([{'.includes(kw.t) ? skip(ts, i, end) : i + 1
      continue
    }
    if (kw.t === 'namespace') {
      const r = parseType(ts, i + 1, end)
      ns = r.type?.p?.replaceAll('r#', '') ?? ns
      i = Math.max(r.i, i + 1)
      continue
    }
    const d = {
      kind: kw.t, mods, name: '', ns, q: '', owner: '', short: '', s: ts[start].s, e: kw.e, ns_: kw.s, ne: kw.e, sig: '',
      doc: docs(ts[start].s), vis, params: [], tparams: [], ret: null, type: null, fields: [], variants: [], derives,
      body: null, services: [],
    }
    i = item(text, ts, i, end, d, parent, decls, docs, depth + 1)
    d.e = ts[Math.max(i - 1, 0)].e
    if (d.name) decls.push(d)
  }
}

function item(text, ts, i, end, d, parent, decls, docs, depth) {
  const kwIndex = i
  const headEnd = j => {
    d.sig = (d.vis ? d.vis + ' ' : '') + d.mods + text.slice(ts[kwIndex].s, ts[Math.max(j - 1, kwIndex)].e).replace(/\s*\n\s*/g, ' ')
  }
  i++
  if (d.kind === 'test' || d.kind === 'prop') {
    if (ts[i]?.k !== 'str') return i
    d.name = text.slice(ts[i].s + 1, ts[i].e - 1)
    d.ns_ = ts[i].s
    d.ne = ts[i].e
    i++
    if (ts[i]?.t === '(') {
      const close = skip(ts, i, end)
      d.params = parseSlots(text, ts, i + 1, close - 1)
      i = close
    }
    while (i < end && ts[i].t !== '{') i++
    // `provide { ... }` sits between the name and the body.
    if (ts[i - 1]?.t === 'provide') i = skip(ts, i, end)
    headEnd(i)
    d.q = d.ns ? `${d.ns}.${d.name}` : d.name
    d.short = d.name
    if (ts[i]?.t === '{') {
      const close = skip(ts, i, end)
      d.body = [i, close]
      return close
    }
    return i
  }
  if (d.kind === 'impl') {
    const tp = parseTparams(ts, i)
    d.tparams = tp.tparams
    const trait = parseType(ts, tp.i, end)
    if (!trait.type || ts[trait.i]?.t !== 'for') return Math.max(trait.i, i)
    const target = parseType(ts, trait.i + 1, end)
    d.trait = trait.type.p
    d.target = target.type
    d.name = `${show(trait.type)} for ${show(target.type)}`
    d.q = d.short = d.name
    i = target.i
    headEnd(i)
    if (ts[i]?.t === '{') {
      const close = skip(ts, i, end)
      items(text, ts, i + 1, close - 1, d.ns, d, decls, docs, depth)
      return close
    }
    return ts[i]?.t === ';' ? i + 1 : i
  }

  // A dotted name; a method's last segment may be a keyword-like word.
  if (ts[i]?.k !== 'id') return i
  let last = ts[i]
  d.name = last.t
  i++
  while (ts[i]?.t === '.' && ts[i + 1]?.k === 'id' && i + 1 < end) {
    last = ts[i + 1]
    d.name += '.' + last.t
    i += 2
  }
  d.ns_ = last.s
  d.ne = last.e
  d.short = last.t
  if (parent) d.parent = parent
  const tp = parseTparams(ts, i)
  d.tparams = tp.tparams
  i = tp.i

  if (d.kind === 'fn') {
    if (ts[i]?.t !== '(') return i
    const close = skip(ts, i, end)
    d.params = parseSlots(text, ts, i + 1, close - 1)
    i = close
    if (ts[i]?.t === '->' && i < end) {
      const r = parseType(ts, i + 1, end)
      d.ret = r.type
      i = r.i
    } else d.ret = { tuple: [] }
    while (i < end) {
      const t = ts[i].t
      if (t === '{' || t === ';' || (ITEM.has(t) && ts[i].k === 'id') || t === '@' || MODIFIER.has(t)) break
      if (t === '=') {
        headEnd(i)
        i++
        if (ts[i]?.t === '@') return attributeEnd(ts, i, end)
        while (i < end && !(ts[i].nl && (ITEM.has(ts[i].t) || MODIFIER.has(ts[i].t) || ts[i].t === '@'))) i++
        return i
      }
      if (t === 'needs' || t === 'fails') {
        const list = ts[i + 1]?.t === '{' ? skip(ts, i + 1, end) : parseType(ts, i + 1, end).i
        d[t] = typeList(ts, ts[i + 1]?.t === '{' ? i + 2 : i + 1, ts[i + 1]?.t === '{' ? list - 1 : list).map(x => x?.p).filter(Boolean)
        d[t + 'At'] = ts[i + 1]?.t === '{' ? ts[list - 1].s : -1
        i = Math.max(list, i + 1)
      } else if (t === 'ensures' || t === 'from') i = ts[i + 1]?.t === '{' ? skip(ts, i + 1, end) : i + 1
      else i++
    }
    headEnd(i)
    d.headEnd = ts[Math.max(i - 1, 0)].e
    if (ts[i]?.t === ';') return i + 1
    if (ts[i]?.t === '{') {
      const closeBody = skip(ts, i, end)
      d.body = [i, closeBody]
      return closeBody
    }
    return i
  }
  if (d.kind === 'const') {
    if (ts[i]?.t === ':') {
      const r = parseType(ts, i + 1, end)
      d.type = r.type
      i = r.i
    }
    headEnd(i)
    const line = ts[i]?.t === '=' ? i + 1 : i
    i = line
    while (i < end && !(i > line && ts[i].nl) && ts[i].t !== ';') i = ts[i].k === 'p' && '([{'.includes(ts[i].t) ? skip(ts, i, end) : i + 1
    if (i > line && ts[i - 1].e - ts[line].s < 80) d.sig += ' = ' + text.slice(ts[line].s, ts[i - 1].e).replace(/\s*\n\s*/g, ' ')
    return i
  }
  if (d.kind === 'type') {
    if (ts[i]?.t === '=') {
      const r = parseType(ts, i + 1, end)
      d.type = r.type
      i = r.i
    }
    while (i < end && !ts[i].nl && ts[i].t !== ';') i++
    headEnd(i)
    return i
  }
  // struct, enum, trait, service, layer, bundle
  if (d.kind === 'layer') {
    if (ts[i]?.t === '(') i = skip(ts, i, end)
    for (let before = ':'; i < end && ts[i].t === before; before = ',') {
      const r = parseType(ts, i + 1, end)
      if (r.type?.p) d.services.push(r.type.p)
      i = Math.max(r.i, i + 1)
    }
  }
  // The braces of `needs { ... }` are not the body.
  while (i < end && ts[i].t !== '{' && !(ts[i].nl && ITEM.has(ts[i].t))) i = (ts[i].t === 'needs' || ts[i].t === 'fails') && ts[i + 1]?.t === '{' ? skip(ts, i + 1, end) : i + 1
  headEnd(ts[i - 1]?.t === '=' ? i - 1 : i)
  if (ts[i]?.t !== '{') return i
  const close = skip(ts, i, end)
  if (d.kind === 'struct') d.fields = parseSlots(text, ts, i + 1, close - 1, docs)
  else if (d.kind === 'enum') d.variants = variants(text, ts, i + 1, close - 1, docs)
  else if (d.kind !== 'bundle') items(text, ts, i + 1, close - 1, d.ns, d, decls, docs, depth)
  return close
}

function variants(text, ts, i, end, docs) {
  const out = []
  while (i < end) {
    const start = i
    while (ts[i]?.t === '@' && i < end) i = attributeEnd(ts, i, end)
    const t = ts[i]
    if (!t || i >= end) break
    if (t.k !== 'id') {
      i++
      continue
    }
    const v = { name: t.t, s: t.s, e: t.e, fields: [], positional: false, doc: docs(ts[start].s), text: t.t }
    i++
    if ((ts[i]?.t === '{' || ts[i]?.t === '(') && i < end) {
      const close = skip(ts, i, end)
      if (ts[i].t === '{') v.fields = parseSlots(text, ts, i + 1, close - 1)
      else {
        v.positional = true
        v.fields = typeList(ts, i + 1, close - 1).map((type, n) => ({ name: String(n), type }))
      }
      i = close
      v.text = text.slice(t.s, ts[i - 1].e).replace(/\s*\n\s*/g, ' ')
    }
    if (ts[i]?.t === ',') i++
    out.push(v)
  }
  return out
}
