// Call hierarchy: who calls a function, and what it calls. Every mention of a function in a body counts, called or
// handed on (`list.map(parse)`), in both directions, so that the two agree.
import { Infer } from './infer.mjs'
import { identifiers } from './lexer.mjs'
import { implementing } from './navigate.mjs'
import { pointsAt, symbolAt, symbolOf } from './resolve.mjs'

/** What holds code, and so can call. */
const HOLDER = new Set(['fn', 'test', 'prop', 'const'])

/** The function named at `offset`, else the function, test or constant around it. */
export function prepare(ws, file, offset) {
  const sym = symbolAt(ws, file, offset)
  if (sym?.kind === 'decl' && sym.decl.kind === 'fn') return sym.decl
  const d = new Infer(ws, file).declAt(offset)
  return HOLDER.has(d?.kind) ? d : null
}

/**
 * The callers of `d`, each with the places where it names `d`.
 * @param {{path: string, s: number, e: number}[]} uses of `d`
 * @returns {Map<any, {s: number, e: number}[]>}
 */
export function incoming(ws, d, uses) {
  const out = new Map()
  for (const { path, s, e } of uses) {
    const file = ws.files.get(path)
    const by = file && new Infer(ws, file).declAt(s)
    if (HOLDER.has(by?.kind) && s !== by.ns_) add(out, by, { s, e })
  }
  // Calls go to the operation of the trait or service, and from there to those that carry it out.
  const op = operation(ws, d)
  if (op && !op.body && !op.std) add(out, op, { s: op.ns_, e: op.ne })
  return out
}

/** What `d` calls, each with the places in `d` that name it. @returns {Map<any, {s: number, e: number}[]>} */
export function outgoing(ws, d) {
  const out = new Map()
  const file = ws.files.get(d.file)
  if (!file) return out
  const ends = new Map()
  for (const t of identifiers(file.all)) if (t.s >= d.ne && t.e <= d.e) ends.set(t.s + 1, t.e)
  for (const p of pointsAt(ws, file, ends.keys())) {
    const i = p.inString ? -1 : p.name()
    const sym = i < 0 ? null : symbolOf(p, i)
    if (sym?.kind === 'decl' && sym.decl.kind === 'fn') add(out, sym.decl, { s: p.offset - 1, e: ends.get(p.offset) })
  }
  if (d.kind === 'fn' && !d.body) for (const x of implementing(ws, d)) add(out, x, { s: d.ns_, e: d.ne })
  return out
}

function add(map, d, range) {
  if (!map.has(d)) map.set(d, [])
  map.get(d).push(range)
}

/** The operation of a trait or service that `d` carries out in an `impl` or a `layer`. */
function operation(ws, d) {
  const block = d.parent
  for (const name of block?.kind === 'impl' ? [block.trait] : block?.kind === 'layer' ? block.services : []) {
    const op = ws.tables().byQ.get(`${ws.resolveFrom(name, block)?.q}.${d.short}`)
    if (op) return op
  }
  return null
}
