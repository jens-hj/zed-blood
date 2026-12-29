import { KEYWORDS, skip } from './lexer.mjs'
import { Infer, Locals } from './infer.mjs'
import { known } from './syntax.mjs'
import { typeText } from './render.mjs'

/** Types of unannotated `let`s and names of literal arguments, between two offsets. */
export function inlayHints(ws, file, from, to, want) {
  const out = []
  const infer = new Infer(ws, file)
  for (const d of file.decls) {
    if (!d.body || d.e < from || d.s > to) continue
    const locals = new Locals()
    for (const p of d.params) locals.set(p.name, { ...p, param: true })
    const cx = { ns: d.ns, tparams: [...d.tparams, ...(d.parent?.tparams ?? [])], self: d.parent?.kind === 'impl' ? d.parent.target : null, locals, decl: d }
    infer.walk(d.body[0], d.body[1], to, cx, (l, init) => {
      if (!want.types || l.annotated || l.name.startsWith('_') || l.s < from || !l.type || !known(l.type) || obvious(file.ts, l, init)) return
      const text = typeText({ ...l.type, mode: '' })
      out.push({ at: l.e, label: `: ${text.length > 48 ? text.slice(0, 47) + '…' : text}`, kind: 1, insert: text, tooltip: text.length > 48 ? text : undefined })
    })
    if (want.arguments) argumentNames(infer, file, d, from, to, out)
  }
  return out
}

/** `let line = Line { .. }` and `let n = 3u64` say their type already. */
function obvious(ts, l, init) {
  const t = ts[l.init]
  if (!t) return true
  if (t.k === 'str' && !t.tag && init.i === l.init + 1) return true
  if (t.k === 'num' && /[a-z]\d+$/.test(t.t)) return true
  if (t.t === 'true' || t.t === 'false') return true
  let i = l.init
  while (ts[i]?.k === 'id' && !KEYWORDS.has(ts[i].t) && ts[i + 1]?.t === '.') i += 2
  return /^[A-Z]/.test(ts[i]?.t ?? '') && ts[i + 1]?.t === '{' && skip(ts, i + 1) === init.i
}

function argumentNames(infer, file, d, from, to, out) {
  const { ts } = file
  let cx = null
  for (let i = d.body[0]; i < d.body[1]; i++) {
    const t = ts[i]
    if (t.t !== '(' || t.k !== 'p' || t.nl || t.s < from) continue
    if (t.s > to) return
    if (ts[i - 1].k !== 'id' && ts[i - 1].t !== '>') continue
    const close = skip(ts, i, d.body[1])
    const literals = []
    for (let j = i + 1, n = 0; j < close - 1; n++) {
      const neg = ts[j].t === '-' ? 1 : 0
      const x = ts[j + neg]
      const next = ts[j + neg + 1]
      if ((x?.k === 'num' || (x?.k === 'id' && (x.t === 'true' || x.t === 'false'))) && (next?.t === ',' || next?.t === ')')) literals.push([n, ts[j]])
      while (j < close - 1 && ts[j].t !== ',') j = ts[j].k === 'p' && '([{'.includes(ts[j].t) ? skip(ts, j, close) : j + 1
      j++
    }
    if (!literals.length) continue
    cx = infer.context(t.s)
    const callee = infer.callee(i, cx)
    if (callee?.decl?.kind !== 'fn' || callee.variant) continue
    const params = callee.receiver ? callee.decl.params.slice(1) : callee.decl.params
    if (params.length < 2 && callee.receiver) continue
    for (const [n, x] of literals) if (params[n]?.name.length > 1) out.push({ at: x.s, label: `${params[n].name}:`, kind: 2, right: true })
  }
}
