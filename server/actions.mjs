// Quick fixes for the compiler's diagnostics, and a few edits offered wherever they apply.
import { skip, skipAngles } from './lexer.mjs'
import { Infer } from './infer.mjs'
import { known, parseType, show } from './syntax.mjs'
import { enclosing, literalAt, Point, visible, wanted } from './resolve.mjs'
import { missingOps, spelled } from './complete.mjs'
import { typeText } from './render.mjs'
import { indentAt, indentUnit } from './text.mjs'

/**
 * @typedef {{title: string, edits?: [number, number, string][], diagnostic?: any, preferred?: boolean, kind?: string, lintFix?: boolean}} Action
 * @param {{code: string, message: string, s: number, e: number, raw: any, fixable?: boolean}[]} diagnostics
 * @returns {Action[]}
 */
export function codeActions(ws, file, s, e, diagnostics) {
  const out = []
  const add = (title, edits, extra = {}) => {
    const same = a => a.title === title || (extra.kind && JSON.stringify(a.edits) === JSON.stringify(edits))
    if (edits?.length && !out.some(same)) out.push({ title, edits, kind: 'quickfix', ...extra })
  }
  for (const d of diagnostics) {
    if (d.fixable && !out.some(a => a.lintFix)) out.push({ title: 'Fix all in this file (`blood lint --fix`)', lintFix: true, kind: 'quickfix', diagnostic: d.raw })
    const fix = FIX[d.code]
    if (fix) fix({ ws, file, d, text: file.text, infer: new Infer(ws, file), add: (title, edits, extra) => add(title, edits, { diagnostic: d.raw, preferred: true, ...extra }) })
  }
  assists(ws, file, s, e, add)
  return out
}

const ticks = m => [...m.matchAll(/`([^`]+)`/g)].map(x => x[1])

const FIX = {
  unhandled_failure({ ws, file, d, text, infer, add }) {
    const raises = /raises (.+?), which (?:is|are) not handled/.exec(d.message)
    const names = raises ? ticks(raises[1]) : ticks(d.message).slice(0, 1)
    const fn = infer.declAt(d.s)
    const mark = raises && text[d.e] !== '?' ? [[d.e, d.e, '?']] : []
    if (!names.length || !fn) return
    if (fn.kind !== 'fn') return add('Add `?`', mark)
    const short = names.map(n => near(ws, n, fn.ns))
    const have = new Set((fn.fails ?? []).map(n => ws.resolveFrom(n, fn)?.q ?? n))
    const missing = short.filter((_, i) => !have.has(names[i]))
    if (!missing.length) add('Add `?` to pass the failure on', mark)
    else add(`Add ${missing.map(n => `\`${n}\``).join(', ')} to \`fails\``, clause(file, fn, 'fails', missing)?.concat(mark))
    const [from, to] = [infer.indexAt(d.s), infer.indexAt(d.e - 1) + 1]
    const cx = infer.context(d.s)
    const { value } = armValue(ws, infer, from, to, infer.expr(from, to, cx).type, cx)
    const arms = short.map(n => `${n} { .. } => ${value}`).join(', ')
    add('Handle it with `try` … `catch`', [[d.s, d.e, `try { ${text.slice(d.s, d.e)}${mark.length ? '?' : ''} } catch { ${arms} }`]], { preferred: false })
  },

  service_wiring({ ws, file, d, infer, add }) {
    const name = /needs `([\w.]+)`/.exec(d.message)?.[1]
    const fn = infer.declAt(d.s)
    if (!name || !fn) return
    const short = near(ws, name, fn.ns)
    if (fn.kind === 'fn') add(`Add \`${short}\` to \`needs\``, clause(file, fn, 'needs', [short]))
    const layers = [...ws.tables().byQ.values()].filter(l => l.kind === 'layer' && l.owner === name && l.short !== 'Live').slice(0, 3)
    if (fn.kind !== 'fn' && fn.body) for (const l of layers) {
      const [open, close] = [infer.ts[fn.body[0]], infer.ts[fn.body[1] - 1]]
      const path = near(ws, l.q, fn.ns)
      const before = infer.ts[fn.body[0] - 1]
      const provided = before?.t === '}' ? before : null
      if (provided) add(`Provide \`${path}\``, [insertInList(file.text, provided.s, [path])], { preferred: false })
      else if (open && close) add(`Provide \`${path}\``, [[open.s, open.s, `provide { ${path} } `]], { preferred: false })
    }
  },

  missing_struct_field({ ws, file, d, infer, add }) {
    const b = braceIn(infer, d.s, d.e)
    if (b >= 0) add('Fill in the missing fields', fillFields(ws, file, infer, b))
  },

  non_exhaustive_match({ ws, file, d, infer, add }) {
    const names = ticks(d.message.split(';')[0])
    const arms = fillArms(ws, file, infer, infer.indexAt(d.s), names)
    add(`Add the missing arm${names.length > 1 ? 's' : ''}`, arms?.edits, { preferred: arms?.sure })
  },

  unbound_name({ ws, file, d, text, infer, add }) {
    const name = /unbound_name: ([\w.#]+)/.exec('unbound_name: ' + d.message.replace(/^.*unbound_name: /, ''))?.[1]
    if (!name) return
    const at = text.indexOf(name, d.s)
    if (at < 0 || at > d.e) return
    const cx = infer.context(d.s)
    const { ns, locals } = cx
    // The compiler names what it cannot place. The words after it say more: `text.starts_with` can only be in `std.text`.
    const hole = text[at - 1] === '$'
    const given = name.split('.')
    const words = hole ? given : /^[\w#]+(\.[\w#]+)*/.exec(text.slice(at, at + 500))[0].split('.')
    const start = n => words.slice(0, n).join('.')
    let found = []
    for (let n = words.length; n >= given.length && !found.length; n--) {
      const tail = `.${start(n)}`.replaceAll('r#', '')
      found = (ws.tables().byShort.get(words[n - 1]) ?? [])
        .filter(x => x !== cx.decl && `.${x.q}`.endsWith(tail) && visible(ws, x, cx, 'name') && (n === words.length || leads(ws, x.q, words[n])))
        .sort((x, y) => rank(ws, x) - rank(ws, y)).map(x => [spelled(ws, x, ns, locals), n])
    }
    const suggested = (/did you mean (.+?)\?/.exec(d.message)?.[1].split(/, | or /) ?? []).map(q => q.replaceAll('`', ''))
      .filter(q => words.length === given.length || leads(ws, q, words[given.length]))
      .map(q => [near(ws, q, ns), given.length])
    const foreign = ([p]) => (ws.resolve(p, ns)?.file ? 0 : 1)
    const whole = ([p, n]) => [p, ...words.slice(n)].join('.')
    const all = [...found, ...suggested].filter((x, i, a) => whole(x) !== start(words.length) && a.findIndex(y => whole(y) === whole(x)) === i)
      .sort((x, y) => foreign(x) - foreign(y)).slice(0, 6)
    for (const [p, n] of all) add(`Use \`${p}\``, [[at, at + start(n).length, hole && /\W/.test(p) ? `{${p}}` : p]], { preferred: all.length === 1 })
  },

  unknown_field({ ws, file, d, text, add }) {
    const [wrong] = ticks(d.message)
    const right = /did you mean `([^`]+)`/.exec(d.message)?.[1]
    const at = text.lastIndexOf(wrong, d.e)
    if (at < d.s) return
    if (right) add(`Change to \`${right}\``, [[at, at + wrong.length, right]])
    // `v.len` for `v.len()`
    const p = new Point(ws, file, at + 1)
    const i = p.name()
    const type = i > 1 ? p.infer.expr(p.infer.chainStart(i + 1), i - 1, p.cx).type : null
    const method = type && ws.methods(type, p.cx).find(m => m.short === wrong)
    const called = method ? method.params.slice(1).every(q => q.hasDefault) : new RegExp(`\\b[xv]\\.${wrong}\\(\\)`).test(d.message)
    if (called) add(`Call \`${wrong}()\``, [[at + wrong.length, at + wrong.length, '()']])
  },

  dot_call({ ws, file, d, text, add }) {
    const wrong = /no method `\.(\w+)`/.exec(d.message)?.[1]
    const at = wrong ? text.indexOf(`.${wrong}`, d.s) + 1 : 0
    if (!at || at > d.e) return
    const p = new Point(ws, file, at)
    const start = p.infer.chainStart(p.i)
    const type = p.infer.expr(p.infer.chainStart(p.i - 1), p.i - 1, p.cx).type ?? p.infer.expr(start, p.i - 1, p.cx).type
    if (!type) return
    const names = [...ws.methods(type, p.cx).map(m => m.short), ...(p.infer.typeDecl(type, p.cx)?.fields.map(f => f.name) ?? [])]
    const close = names.map(n => [distance(wrong, n), n]).filter(([k, n]) => k <= Math.max(2, n.length / 3)).sort((a, b) => a[0] - b[0])
    close.slice(0, 3).forEach(([, n], i) => add(`Change to \`.${n}\``, [[at, at + wrong.length, n]], { preferred: i === 0 }))
  },

  convention_mismatch({ d, add }) {
    const mode = /write `(mut|move)` at the call/.exec(d.message)?.[1]
    if (mode) add(`Pass it with \`${mode}\``, [[d.s, d.s, mode + ' ']])
  },

  old_syntax({ d, text, add }) {
    if (/`let mut` was removed/.test(d.message)) {
      const at = text.slice(d.s, d.e) === 'mut' ? d.s : text.indexOf('mut', d.s)
      if (at >= d.s && at <= d.e) return add('Remove `mut`', [[at, at + /^mut\s*/.exec(text.slice(at))[0].length, '']])
    }
    const m = /`([^`]+)` (?:was|is) .*?(?:write|use) `([^`]+)`/.exec(d.message)
    if (m && text.slice(d.s, d.e) === m[1]) add(`Change to \`${m[2]}\``, [[d.s, d.e, m[2]]])
  },

  syntax_error({ ws, file, d, text, infer, add }) {
    const cast = /no `as` cast operator; use `(\.\w+\(\))`/.exec(d.message)?.[1]
    if (cast) {
      const { ts } = infer
      const i = infer.indexAt(d.s)
      if (ts[i]?.t !== 'as' || i === 0) return
      const [s, e] = [ts[i - 1].e, ts[parseType(ts, i + 1).i - 1].e]
      // `n + m as u64`: only the writer knows whether the sum was meant.
      const from = infer.chainStart(i)
      const all = sumStart(infer, from)
      add(`Convert with \`${cast}\``, [[s, e, cast]], { preferred: all === from })
      if (all < from) add(`Convert all of it with \`${cast}\``, [[ts[all].s, ts[all].s, '('], [s, e, ')' + cast]], { preferred: false })
      return
    }
    if (/^a path uses dots|^type arguments follow the name directly/.test(d.message)) {
      const { ts, i } = new Point(ws, file, d.s + 1)
      const path = ts[i]?.t === '::' ? dotted(ts, i, text) : null
      if (path) add(`Change to \`${path.text}\``, [[path.s, path.e, path.text]])
      return
    }
    const raw = /use `(r#\w+)` to name it/.exec(d.message)?.[1]
    if (raw && text.slice(d.s, d.e) === raw.slice(2)) add(`Change to \`${raw}\``, [[d.s, d.e, raw]])
  },

  type_mismatch({ ws, file, d, text, infer, add }) {
    const value = text.slice(d.s, d.e).trimEnd()
    const end = d.s + value.length
    const simple = infer.chainStart(infer.indexAt(end - 1) + 1) <= infer.indexAt(d.s)
    const convert = /convert it with `(\.\w+\(\))`/.exec(d.message)?.[1]
    if (convert) return add(`Convert with \`${convert}\``, simple ? [[end, end, convert]] : [[d.s, d.s, '('], [end, end, ')' + convert]])
    const [want, got] = ticks(d.message)
    if (want === `std.Option<${got}>`) add('Wrap in `.Some`', [[d.s, d.s, '.Some('], [end, end, ')']])
    if (/^std\.Result<.+>$/.test(want ?? '') && want.startsWith(`std.Result<${got},`)) add('Wrap in `.Ok`', [[d.s, d.s, '.Ok('], [end, end, ')']])
  },

  cannot_mutate_immutable_borrow({ d, text, infer, add }) {
    const fn = infer.declAt(d.s)
    const name = /^\w+/.exec(text.slice(d.s, d.e))?.[0]
    const p = fn?.params.find(p => p.name === name && !p.mode)
    if (p) add(`Take \`${p.name}\` by \`mut\``, [[p.s, p.s, 'mut ']])
  },
}

/** Adds names to a function's `needs` or `fails`, writing the clause when there is none. */
function clause(file, d, kind, names) {
  if (d[kind]) return d[kind + 'At'] >= 0 ? [insertInList(file.text, d[kind + 'At'], names)] : null
  const { ts } = file
  let i = ts.findIndex(t => t.s >= d.ne)
  while (ts[i] && ts[i].t !== '(') i++
  if (!ts[i]) return null
  i = skip(ts, i)
  const later = kind === 'needs' ? ['fails', 'requires', 'ensures'] : ['requires', 'ensures']
  for (; ts[i] && ts[i].s < d.headEnd; i = '([{'.includes(ts[i].t) ? skip(ts, i) : i + 1) {
    if (ts[i].k === 'id' && later.includes(ts[i].t)) return [[ts[i].s, ts[i].s, `${kind} { ${names.join(', ')} } `]]
  }
  return [[d.headEnd, d.headEnd, ` ${kind} { ${names.join(', ')} }`]]
}

/** An insertion of `names` before the `}` at `close`. */
function insertInList(text, close, names) {
  let at = close
  while (/\s/.test(text[at - 1])) at--
  const sep = text[at - 1] === '{' ? ' ' : text[at - 1] === ',' ? ' ' : ', '
  return [at, at, sep + names.join(', ') + (at === close ? ' ' : '')]
}

function near(ws, q, ns) {
  const d = ws.tables().byQ.get(q)
  return d ? spelled(ws, d, ns) : q
}

/** The path around the `::` at token `i` as Blood writes it: `Vec::<u64>::new` is `Vec.new<u64>`. */
function dotted(ts, i, text) {
  const joint = t => t?.k === 'p' && (t.t === '::' || t.t === '.')
  let from = i
  for (let depth = 0; from > 0; from--) {
    const [t, next] = [ts[from - 1], ts[from]]
    if (t.t === '>' && (depth || joint(next))) depth++
    else if (t.t === '<' && depth) depth--
    else if (!depth && !(t.k === 'id' ? joint(next) || next.t === '<' : joint(t))) break
  }
  const names = []
  let args = ''
  let j = from
  for (;;) {
    if (ts[j]?.k === 'id') names.push(ts[j++].t)
    const close = ts[j]?.t === '<' && ts[j].s === ts[j - 1].e ? skipAngles(ts, j) : -1
    if (close > 0) {
      args = text.slice(ts[j].s, ts[close - 1].e)
      j = close
    }
    if (!joint(ts[j]) || !(ts[j + 1]?.k === 'id' || ts[j + 1]?.t === '<')) break
    j++
  }
  return names.length ? { s: ts[from].s, e: ts[j - 1].e, text: names.join('.') + args } : null
}

/** Where the arithmetic whose last operand starts at token `i` begins: `n * m + k` at its `n`. */
function sumStart(infer, i) {
  const { ts } = infer
  for (;;) {
    const op = ts[i - 1]
    if (op?.k !== 'p') return i
    // `<<` is two tokens.
    const two = ts[i - 2]?.e === op.s && /^(<<|>>)$/.test(ts[i - 2].t + op.t)
    const end = two ? i - 2 : i - 1
    if ((!two && !/^[-+*\/%&|^]$/.test(op.t)) || ts[end].nl) return i
    const start = infer.chainStart(end)
    if (start >= end) return i
    i = start
  }
}

/** Own code before the library, functions of a namespace before those of a type. */
function rank(ws, d) {
  return (d.std ? 2 : 0) + (ws.tables().byQ.has(d.owner) ? 1 : 0)
}

/** Whether `next` can stand behind the full name `q`. */
function leads(ws, q, next) {
  const d = ws.tables().byQ.get(q)
  if (d?.kind === 'const' || ws.tables().children.get(q)?.has(next)) return true
  return !!d && (d.variants.some(v => v.name === next) || ws.methods({ p: q, a: [] }).some(m => m.short === next))
}

/** The first `{` between two offsets. */
function braceIn(infer, s, e) {
  const { ts } = infer
  for (let i = infer.indexAt(s); ts[i] && ts[i].s < e; i++) if (ts[i].t === '{') return i
  return -1
}

export function fillFields(ws, file, infer, b) {
  const { ts } = file
  const cx = infer.context(ts[b].s)
  const lit = literalAt(infer, b, cx)
  if (!lit) return null
  const close = skip(ts, b) - 1
  const used = new Set()
  for (let j = b + 1; j < close; j = ts[j].k === 'p' && '([{'.includes(ts[j].t) ? skip(ts, j) : j + 1) {
    if (ts[j].t === '..') return null
    if (ts[j].k === 'id' && (j === b + 1 || ts[j - 1].t === ',' || ts[j].nl)) used.add(ts[j].t)
  }
  const missing = lit.fields.filter(f => !f.hasDefault && !used.has(f.name))
  if (!missing.length) return null
  const items = missing.map(f => (cx.locals.has(f.name) ? f.name : `${f.name}: ${placeholder(ws, f.type, lit.owner)}`))
  return [append(file.text, ts, b, close, items, missing.length > 3)]
}

/** Adds entries at the end of a braced list in the style it is already written in. */
function append(text, ts, b, close, items, long = false) {
  const empty = close === b + 1
  const lines = ts[close].nl > 0 || (empty && long)
  const last = ts[close - 1]
  if (!lines) return [last.e, empty ? ts[close].s : last.e, `${empty ? ' ' : last.t === ',' ? ' ' : ', '}${items.join(', ')}${empty ? ' ' : ''}`]
  const outer = indentAt(text, ts[b].s)
  const inner = !empty && ts[b + 1].nl ? indentAt(text, ts[b + 1].s) : outer + indentUnit(text)
  const comma = !empty && last.t !== ',' && ts.slice(b, close).some((t, i, a) => t.t === ',' && a[i + 1]?.nl)
  const body = items.map(x => `\n${inner}${x}${comma ? ',' : ''}`).join('')
  return empty ? [last.e, ts[close].s, `${body}\n${outer}`] : [last.e, last.e, `${comma ? ',' : ''}${body}`]
}

function placeholder(ws, t, owner) {
  const head = ws.head(t, owner)
  if (/^[ui]\d+$/.test(head)) return '0'
  if (/^f\d+$/.test(head)) return '0.0'
  if (head === 'bool') return 'false'
  if (head === 'str') return '""'
  if (head === 'std.Vec' || head === 'std.Map' || head === 'std.Set') return '[]'
  if (head === 'std.Option') return '.None'
  const d = ws.tables().byQ.get(head)
  if (d?.kind === 'enum') {
    const unit = d.variants.find(v => !v.fields.length)
    if (unit) return `.${unit.name}`
  }
  if (d?.kind === 'struct') return d.fields.every(f => f.hasDefault) ? `${show(t)} {}` : `${show(t)} { }`
  return '()'
}

/** What to write behind an arm's `=>`, and whether that is likely to compile. `type` is what the other arms give, `number` one of them that is a bare literal. */
function armValue(ws, infer, i, end, type, cx, number) {
  const want = wanted(infer, i, end, cx)
  if (!want) return { value: '{}', sure: true }
  const unit = t => !!t?.tuple && !t.tuple.length
  const t = known(type) && !unit(type) ? type : want.type ?? (number && { p: number.includes('.') ? 'f64' : 'u64', a: [] })
  const value = placeholder(ws, t, cx)
  return value === '()' ? { value: '{}', sure: unit(t) } : { value, sure: !value.endsWith('{ }') }
}

/** Arms for the variants a `match` leaves out, as edits. `m` indexes the `match` keyword. */
export function fillArms(ws, file, infer, m, names) {
  const { ts } = file
  if (ts[m]?.t !== 'match') return null
  const cx = infer.context(ts[m].s)
  const src = infer.expr(m + 1, ts.length, cx, true)
  const b = ts[src.i]?.t === '{' ? src.i : infer.find(src.i, ts.length, '{')
  if (b < 0) return null
  const close = skip(ts, b) - 1
  const seen = new Set()
  let written = 'dot'
  let number = ''
  for (let j = b + 1; j < close; ) {
    // One arm: its pattern, then its body.
    const start = j
    while (j < close && ts[j].t !== '=>') j = ts[j].k === 'p' && '([{'.includes(ts[j].t) ? skip(ts, j) : j + 1
    const guard = ts.slice(start, j).some(t => t.k === 'id' && t.t === 'if')
    for (let k = start; k < j; k = ts[k].k === 'p' && '([{'.includes(ts[k].t) ? skip(ts, k) : k + 1) {
      if (ts[k].k !== 'id' || ts[k + 1]?.t === '.') continue
      if (!names && !guard && /^[a-z_]\w*$/.test(ts[k].t) && ts[k - 1].t !== '.') return null
      if (!guard) seen.add(ts[k].t)
      if (ts[k - 1].t === '.' && ts[k - 2]?.k === 'id' && k - 2 >= start) written = ts.slice(start, k).map(t => t.t).join('')
    }
    if (ts[j + 1]?.k === 'num') number = ts[j + 1].t
    const body = ts[j + 1]?.t === '{' ? skip(ts, j + 1) : Math.max(infer.expr(j + 1, close, cx).i, j + 2)
    j = ts[body]?.t === ',' ? body + 1 : body
  }
  const named = names?.map(n => n.replace(/^.*\./, '').replace(/\W.*$/, ''))
  const owner = infer.typeDecl(src.type, cx) ?? (named ? ws.tables().enums.find(e => named.every(n => e.variants.some(v => v.name === n))) : null)
  if (!owner?.variants.length) return null
  const missing = owner.variants.filter(v => (named ? named.includes(v.name) : !seen.has(v.name)))
  if (!missing.length) return null
  const { value, sure } = armValue(ws, infer, m, close + 1, infer.expr(m, ts.length, cx).type, cx, number)
  const arms = missing.map(v => {
    const fields = v.fields.map((f, i) => (/^\d/.test(f.name) ? 'xyzw'[i] ?? `x${i}` : f.name))
    const bind = !fields.length ? '' : v.positional || fields.length === 1 ? `(${fields.join(', ')})` : ` { ${fields.join(', ')} }`
    return `${written === 'dot' ? '.' : written}${v.name}${bind} => ${value}`
  })
  return { edits: [append(file.text, ts, b, close, arms, true)], sure }
}

function assists(ws, file, s, e, add) {
  const infer = new Infer(ws, file)
  const { ts } = file
  const i = infer.indexAt(s)
  const d = infer.declAt(s)
  const extra = { kind: 'refactor.rewrite' }
  const at = ts[i]?.s <= s ? i : -1
  if (at >= 0 && ts[at].t === 'match') add('Add the missing arms', fillArms(ws, file, infer, at)?.edits, extra)
  if (d?.body) {
    const b = ts[at]?.t === '{' ? at : ts[at + 1]?.t === '{' ? at + 1 : enclosing(ts, i)
    if (b >= 0 && ts[b].t === '{') add('Fill in the missing fields', fillFields(ws, file, infer, b), extra)
    const l = infer.binders(d).get(ts[at]?.s)
    if (l && !l.annotated && !l.param && l.init && known(l.type)) add(`Annotate as \`${typeText(l.type)}\``, [[l.e, l.e, `: ${typeText({ ...l.type, mode: '' })}`]], extra)
  }
  const block = file.decls.find(x => (x.kind === 'impl' || x.kind === 'layer') && x.s <= s && s <= x.e && (!d || d === x))
  if (block) {
    const ops = missingOps(ws, block).filter(({ op }) => !op.body)
    let b = ts.findIndex(t => t.s >= block.ne && t.t === '{')
    if (ops.length && b >= 0 && ts[b].s < block.e) {
      const close = skip(ts, b) - 1
      const outer = indentAt(file.text, block.s)
      const pad = outer + indentUnit(file.text)
      const text = ops.map(({ op }) => `\n${pad}${op.sig.replace(/^pub /, '').replace(`fn ${op.name}`, `fn ${op.short}`)} {\n${pad}}`).join('\n')
      const prev = ts[close - 1]
      add(`Add ${ops.length} missing function${ops.length > 1 ? 's' : ''}`, [[prev.e, close === b + 1 ? ts[close].s : prev.e, text + (close === b + 1 ? '\n' + outer : '')]], extra)
    }
  }
}

function distance(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]
    row[0] = i
    for (let j = 1; j <= b.length; j++) {
      const t = row[j]
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1))
      prev = t
    }
  }
  return row[b.length]
}
