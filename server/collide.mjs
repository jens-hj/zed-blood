// Whether every name still means what it meant after a rename. The index is shown the edited files for a moment, and
// each use of the old name and of the new one is looked up again.
import { identifiers } from './lexer.mjs'
import { keyOf, Point, symbolOf } from './resolve.mjs'
import { applyEdits } from './text.mjs'

const NAMELESS = new Set(['impl', 'test', 'prop'])
const LOCAL = new Set(['local', 'param'])

/**
 * The first place where a rename would change what a name means, or null. `taken` says that the new name is already
 * something there; without it, the renamed use would be lost.
 * @param {Map<string, [number, number, string][]>} edits
 * @param {{path: string, s: number}[]} sites the uses that get the new name
 * @returns {{path: string, s: number, taken: boolean}|null}
 */
export function collision(ws, file, sym, to, edits, sites) {
  const name = to.replace(/^r#/, '')
  const twin = declaredTwice(ws, file, sym, name)
  if (twin) return { ...twin, taken: true }

  // What already has the new name, and what it means. A local is seen in its file alone.
  const others = []
  for (const path of LOCAL.has(sym.kind) ? edits.keys() : ws.files.keys()) {
    const f = ws.files.get(path)
    if (f.manifest || !f.text.includes(name)) continue
    for (const t of identifiers(f.all)) if (t.t === name || t.t === `r#${name}`) others.push({ path, s: t.s, key: keyAt(ws, path, t.s) })
  }

  const old = sym.kind === 'decl' ? sym.decl.q : null
  /** What a key should have become: offsets move, and an enum may be renamed around the variant of that name. */
  const after = key => {
    const local = /^local (.*):(\d+)$/.exec(key)
    if (local) return `local ${local[1]}:${moved(edits, local[1], +local[2])}`
    return old ? key.replace(/[\w.]+/g, q => (q === old || q.startsWith(`${old}.`) ? fullName(sym, name) + q.slice(old.length) : q)) : key
  }
  const texts = new Map([...edits].map(([path, list]) => [path, applyEdits(ws.files.get(path).text, list)]))
  return ws.imagine(texts, () => {
    let mine = ''
    for (const { path, s } of sites) {
      const [, , text] = edits.get(path).find(e => e[0] === s)
      // `Line { id }` becomes `Line { id: number }`, where the new name comes last.
      const key = keyAt(ws, path, moved(edits, path, s) + (text.endsWith(`: ${to}`) ? text.length - to.length : 0))
      mine ||= key
      if (!key || key !== mine) return { path, s, taken: !!key }
    }
    const { path, s } = others.find(o => after(o.key) !== keyAt(ws, o.path, moved(edits, o.path, o.s))) ?? {}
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

/** What the name at `s` means, '' when nobody knows. */
function keyAt(ws, path, s) {
  const file = ws.files.get(path)
  const p = new Point(ws, file, s + 1)
  if (p.inString) return 'text'
  const i = p.name()
  return i < 0 ? '' : keyOf(symbolOf(p, i), file)
}
