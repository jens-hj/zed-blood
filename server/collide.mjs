// Whether every name still means what it meant after a rename. The index is shown the edited files for a moment, and
// each use of the old name and of the new one is looked up again.
import { identifiers } from './lexer.mjs'
import { keyOf, pointsAt, shared, symbolOf } from './resolve.mjs'
import { applyEdits } from './text.mjs'
import { Turns } from './turns.mjs'

const NAMELESS = new Set(['impl', 'test', 'prop'])
const LOCAL = new Set(['local', 'param'])

/**
 * The first place where a rename would change what a name means, or null. `taken` says that the new name is already
 * something there; without it, the renamed use would be lost.
 * @param {Map<string, [number, number, string][]>} edits
 * @param {{path: string, s: number}[]} sites the uses that get the new name
 * @param {{signal?: AbortSignal, until?: number}} [limits] when to stop looking
 * @returns {Promise<{path: string, s: number, taken: boolean}|{gaveUp: true}|null>}
 */
export async function collision(ws, file, sym, to, edits, sites, limits) {
  const name = to.replace(/^r#/, '')
  const twin = declaredTwice(ws, file, sym, name)
  if (twin) return { ...twin, taken: true }

  // What already has the new name, and what it means. A local is seen in its file alone.
  const others = []
  const { changes } = ws
  const turns = new Turns(limits)
  for (const path of LOCAL.has(sym.kind) ? edits.keys() : ws.files.keys()) {
    const f = ws.files.get(path)
    if (turns.due && !(await turns.rest())) return { gaveUp: true }
    if (!f || f.manifest || !f.text.includes(name)) continue
    const at = [...identifiers(f.all)].filter(t => t.t === name || t.t === `r#${name}`).map(t => t.s)
    const keys = keysAt(ws, path, at)
    for (const s of at) others.push({ path, s, key: keys.get(s) })
  }

  // The edits are for what was there before.
  if (ws.changes !== changes) return null

  const old = sym.kind === 'decl' ? sym.decl.q : null
  /** What a key should have become: offsets move, and an enum may be renamed around the variant of that name. */
  const after = key => {
    const local = /^local (.*):(\d+)$/.exec(key)
    if (local) return `local ${local[1]}:${moved(edits, local[1], +local[2])}`
    return old ? key.replace(/[\w.]+/g, q => (q === old || q.startsWith(`${old}.`) ? fullName(sym, name) + q.slice(old.length) : q)) : key
  }
  const texts = new Map([...edits].map(([path, list]) => [path, applyEdits(ws.files.get(path).text, list)]))
  return ws.imagine(texts, () => {
    /** What the names at some places mean now. */
    const now = (places, offset) => {
      const byFile = new Map()
      for (const x of places) byFile.has(x.path) ? byFile.get(x.path).push(offset(x)) : byFile.set(x.path, [offset(x)])
      const keys = new Map([...byFile].map(([path, at]) => [path, keysAt(ws, path, at)]))
      return x => keys.get(x.path).get(offset(x))
    }
    const renamed = now(sites, ({ path, s }) => {
      const [, , text] = edits.get(path).find(e => e[0] === s)
      // `Line { id }` becomes `Line { id: number }`, where the new name comes last.
      return moved(edits, path, s) + (text.endsWith(`: ${to}`) ? text.length - to.length : 0)
    })
    const mine = sites.map(renamed).find(Boolean)
    const lost = sites.find(x => renamed(x) !== mine || !mine)
    if (lost) return { path: lost.path, s: lost.s, taken: !!renamed(lost) }
    const meant = now(others, o => moved(edits, o.path, o.s))
    const { path, s } = others.find(o => after(o.key) !== meant(o)) ?? {}
    return path ? { path, s, taken: true } : null
  })
}

/** The full name a declaration or a variant gets. */
function fullName(sym, name) {
  const owner = sym.kind === 'variant' ? sym.owner.q : sym.decl.owner
  return owner ? `${owner}.${name}` : name
}

/** Where something of the new name stands beside the symbol: two of a kind are an error even when nobody uses them. */
function declaredTwice(ws, file, sym, name) {
  const place = (d, x) => (x ? { path: d.file, s: x.s } : null)
  if (sym.kind === 'field') return place(sym.owner, (sym.variant ?? sym.owner).fields.find(f => f.name === name))
  if (LOCAL.has(sym.kind)) {
    const d = sym.decl ?? file.decls.find(d => d.params.some(p => p.s === sym.local.s))
    return d ? place(d, d.params.find(p => p.name === name)) : null
  }
  // A variant and a function of its enum share one name too.
  const owner = ws.tables().byQ.get(sym.kind === 'variant' ? sym.owner.q : sym.decl.owner)
  const variant = owner?.variants.find(v => v.name === name)
  if (variant) return place(owner, variant)
  for (const f of ws.files.values()) for (const d of f.decls) {
    if (d.q === fullName(sym, name) && !NAMELESS.has(d.kind) && d.parent?.kind !== 'impl') return { path: f.path, s: d.ns_ }
  }
  return null
}

/** Where an old offset lands. */
function moved(edits, path, offset) {
  let by = 0
  for (const [s, e, text] of edits.get(path) ?? []) if (e <= offset) by += text.length - (e - s)
  return offset + by
}

/** What the names that start at some offsets mean, '' where nobody knows. */
function keysAt(ws, path, starts) {
  const file = ws.files.get(path)
  const out = new Map()
  for (const p of pointsAt(ws, file, new Set(starts.map(s => s + 1)))) {
    const i = p.name()
    out.set(p.offset - 1, p.inString ? 'text' : i < 0 ? '' : keyOf(shared(ws, symbolOf(p, i)), file))
  }
  return out
}
