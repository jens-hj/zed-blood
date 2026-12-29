// The source index: every `.blood` file under the workspace roots, plus the toolchain's signature lists.
import fs from 'node:fs'
import path from 'node:path'
import { code, lex } from './lexer.mjs'
import { parse, show } from './syntax.mjs'

const SKIP = new Set(['node_modules', 'target', 'dist', 'build', 'zig-out'])
const MAX_FILES = 8000
const MAX_BYTES = 2_000_000

/** Types written bare that live in `std` under another namespace's functions. */
const MODULES = { str: ['std.text', 'std.str'], bool: ['std.bool'], buf: ['std.buf'] }

export class Workspace {
  parse = parse
  /** Files that could not be parsed, each mentioned once. */
  broken = new Set()

  constructor({ log = () => {} } = {}) {
    this.log = log
    /** @type {Map<string, ReturnType<typeof parse> & {path: string, open: boolean}>} */
    this.files = new Map()
    this.library = []
    this.index = null
  }

  async load(roots) {
    const queue = [...roots]
    const seen = new Set()
    let count = 0
    while (queue.length && count < MAX_FILES) {
      const dir = queue.shift()
      let entries
      try {
        const real = await fs.promises.realpath(dir)
        if (seen.has(real)) continue
        seen.add(real)
        entries = await fs.promises.readdir(dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const e of entries) {
        const p = path.join(dir, e.name)
        if (e.isDirectory()) {
          if (!e.name.startsWith('.') && !SKIP.has(e.name)) queue.push(p)
        } else if (e.isFile() && e.name.endsWith('.blood') && count++ < MAX_FILES) await this.read(p)
      }
    }
  }

  /** Reads a file from disk unless the editor has it open. */
  async read(p) {
    if (this.files.get(p)?.open) return
    try {
      const stat = await fs.promises.stat(p)
      if (stat.size > MAX_BYTES) return
      this.set(p, await fs.promises.readFile(p, 'utf8'), false)
    } catch {
      this.remove(p)
    }
  }

  set(p, text, open) {
    const parsed = this.parsed(p, text)
    for (const d of parsed.decls) d.file = p
    const derived = parsed.decls.flatMap(d => (d.kind === 'struct' && d.derives.includes('sql.Table') ? tableFunctions(d) : []))
    this.files.set(p, Object.assign(parsed, { path: p, open, derived }))
    this.index = null
  }

  /** One file nobody foresaw must not cost the others their index: it keeps the declarations it had. */
  parsed(p, text) {
    try {
      const parsed = this.parse(text)
      this.broken.delete(p)
      return parsed
    } catch (e) {
      if (!this.broken.has(p)) this.log(`cannot read ${p}: ${e.message}`)
      this.broken.add(p)
      const old = this.files.get(p)
      const all = lex(text)
      // Bodies are token ranges of the old text.
      for (const d of old?.decls ?? []) d.body = null
      return { text, all, ts: code(all), decls: old?.decls ?? [], manifest: old?.manifest ?? false }
    }
  }

  remove(p) {
    if (this.files.delete(p)) this.index = null
  }

  /** Loads `std.sig`, and from `pkg.sig` only the packages this workspace depends on. */
  loadLibrary(skillDir) {
    const lib = []
    const add = (name, keep) => {
      let text
      try {
        text = fs.readFileSync(path.join(skillDir, name), 'utf8')
      } catch {
        return
      }
      const sigFile = path.join(skillDir, name)
      const kept = text.split('\n').map((l, n) => [l, n]).filter(([l]) => l && !l.startsWith('#') && keep(l))
      const joined = kept.map(([l]) => l).join('\n')
      let at = 0
      let n = 0
      for (const d of parse(joined).decls.sort((a, b) => a.s - b.s)) {
        // One signature per line: remember which, so `std` names have somewhere to go.
        while (n < kept.length - 1 && at + kept[n][0].length < d.s) at += kept[n++][0].length + 1
        lib.push(Object.assign(d, { std: true, file: undefined, sigFile, sigLine: kept[n][1] }))
      }
    }
    const deps = [...this.dependencies()]
    add('std.sig', () => true)
    if (deps.length) add('pkg.sig', l => deps.some(d => l.includes(` ${d}.`) || l.includes(`${d}.`) && l.startsWith('impl')))
    this.library = lib
    this.index = null
  }

  /** Names in every manifest's `Dep { name: "..." }`. */
  dependencies() {
    const out = new Set()
    for (const f of this.files.values()) {
      if (!f.manifest) continue
      for (const m of f.text.matchAll(/\bDep\s*\{\s*name:\s*"([\w.-]+)"/g)) out.add(m[1])
    }
    return out
  }

  /** Lazily built lookups over the files and the library. */
  tables() {
    if (this.index) return this.index
    const byQ = new Map()
    const byOwner = new Map()
    const children = new Map()
    const byShort = new Map()
    const impls = []
    const at = (map, k) => map.get(k) ?? (map.set(k, []), map.get(k))
    const all = [this.library, ...[...this.files.values()].flatMap(f => [f.derived, f.decls])]
    for (const decls of all) {
      for (const d of decls) {
        if (d.kind === 'impl') {
          impls.push(d)
          continue
        }
        if (d.kind === 'test' || d.kind === 'prop' || d.parent?.kind === 'impl') continue
        const old = byQ.get(d.q)
        if (!old || old.std) byQ.set(d.q, d)
        at(byOwner, d.owner).push(d)
        at(byShort, d.short).push(d)
        let q = d.q
        for (let dot = q.lastIndexOf('.'); ; dot = q.lastIndexOf('.')) {
          const parent = dot < 0 ? '' : q.slice(0, dot)
          const kids = children.get(parent) ?? (children.set(parent, new Map()), children.get(parent))
          const seg = q.slice(dot + 1)
          if (kids.has(seg)) {
            if (q === d.q) kids.set(seg, d)
            break
          }
          kids.set(seg, q === d.q ? d : null)
          if (dot < 0) break
          q = parent
        }
      }
    }
    const implsOf = new Map()
    this.index = { byQ, byOwner, children, byShort, implsOf }
    for (const d of impls) {
      const head = this.head(d.target, d)
      if (head) at(implsOf, head).push(d)
    }
    return this.index
  }

  /** What the dotted `name` means inside namespace `ns`: something of `ns` itself, a full path, or a prelude name. */
  resolve(name, ns = '') {
    const { byQ } = this.tables()
    name = name.replaceAll('r#', '')
    const own = ns && byQ.get(`${ns}.${name}`)
    if (own) return own
    const direct = byQ.get(name)
    if (direct) return direct
    const dot = name.indexOf('.')
    const full = PRELUDE.get(dot < 0 ? name : name.slice(0, dot))
    return (full && byQ.get(dot < 0 ? full : full + name.slice(dot))) ?? null
  }

  /** The same for a declaration's own signature. A library item says who owns it, not which part of that is its namespace. */
  resolveFrom(name, d) {
    if (!d?.std) return this.resolve(name, d?.ns)
    for (let scope = d.owner; scope; scope = scope.slice(0, Math.max(scope.lastIndexOf('.'), 0))) {
      const x = this.tables().byQ.get(`${scope}.${name.replaceAll('r#', '')}`)
      if (x) return x
    }
    return this.resolve(name)
  }

  isNamespace(name) {
    return this.tables().children.has(name)
  }

  /** The directory of the package a file belongs to, or '' for a file on its own. */
  packageOf(p) {
    const t = this.tables()
    t.packages ??= new Set([...this.files.values()].filter(f => f.manifest && f.ts[0].t === 'Package').map(f => path.dirname(f.path)))
    for (let dir = path.dirname(p); ; dir = path.dirname(dir)) {
      if (t.packages.has(dir)) return dir
      if (dir === path.dirname(dir)) return ''
    }
  }

  /** The canonical name of a type's constructor: `std.Vec`, `demo.Line`, `str`, `[]`. */
  head(t, from) {
    if (!t) return ''
    if (t.slice !== undefined) return '[]'
    if (!t.p) return ''
    if (/^([ui](8|16|32|64)|f(16|32|64)|bool|str|buf)$/.test(t.p)) return t.p
    const d = this.resolveFrom(t.p, from)
    return d?.q ?? t.p
  }

  /** Functions callable as `value.name(...)` on a type, with `Self` types already known by the caller. */
  methods(t, from) {
    const { byOwner, implsOf, byQ } = this.tables()
    const head = this.head(t, from)
    if (!head) return []
    const out = []
    const seen = new Set()
    const add = d => {
      if (d.kind !== 'fn' || seen.has(d.short) || !d.params.length) return
      seen.add(d.short)
      out.push(d)
    }
    // `Status.parse(text: str)` belongs to the type but is not called on a value.
    const takesSelf = d => {
      const p = d.params[0]?.type
      return !!p && (p.p === 'Self' || this.head(p, d) === head)
    }
    const fromModule = (module, fits) => {
      for (const d of byOwner.get(module) ?? []) if (d.kind === 'fn' && fits(d.params[0]?.type, d)) add(d)
    }
    const bytes = t.slice?.p === 'u8' || t.a?.[0]?.p === 'u8'
    if (head === '[]') {
      fromModule('std.slice', p => p?.slice !== undefined && fits(p.slice, t.slice))
      if (bytes) fromModule('std.bytes', p => p?.slice?.p === 'u8')
    } else if (head in MODULES) {
      for (const m of MODULES[head]) fromModule(m, p => p?.p === head)
    } else for (const d of byOwner.get(head) ?? []) if (takesSelf(d)) add(d)
    if (/^[uif]\d+$/.test(head)) fromModule(`std.${head}`, p => p?.p === head)
    for (const imp of implsOf.get(head) ?? []) {
      const trait = this.resolveFrom(imp.trait, imp)
      if (trait) for (const d of byOwner.get(trait.q) ?? []) if (takesSelf(d)) add(d)
    }
    const type = byQ.get(head)
    for (const name of type?.derives ?? []) {
      const trait = this.resolveFrom(name, type)
      if (trait?.kind === 'trait') for (const d of byOwner.get(trait.q) ?? []) if (takesSelf(d)) add(d)
    }
    // `Vec`, arrays and `buf` lend themselves as slices.
    if (head === 'std.Vec' || head === 'buf') {
      const item = t.a?.[0]
      fromModule('std.slice', p => p?.slice !== undefined && fits(p.slice, item))
      if (bytes) fromModule('std.bytes', p => p?.slice?.p === 'u8')
    }
    return out
  }
}

/** What `@derive(sql.Table)` writes on a struct. They point at the struct, having no source of their own. */
function tableFunctions(d) {
  const key = show(d.fields[0]?.type)
  const io = 'needs { sql.Db } fails { sql.Error }'
  const text = `namespace ${d.ns}
struct ${d.name} {}
fn ${d.name}.find(id: ${key}) -> std.Option<${d.q}> ${io}
fn ${d.name}.insert(row: ${d.q}) -> i64 ${io}
fn ${d.name}.update(row: ${d.q}) -> i64 ${io}
fn ${d.name}.delete(id: ${key}) -> i64 ${io}
fn ${d.name}.table() -> sql.Query
fn ${d.name}.cols() -> sql.Query
fn ${d.name}.cols_as(alias: str) -> sql.Query
fn ${d.name}.table_name() -> str
fn ${d.name}.pk_column() -> str
fn ${d.name}.create_table_sql(dialect: sql.Dialect) -> str`
  return parse(text).decls.slice(1).map(f => Object.assign(f, { file: d.file, ns_: d.ns_, ne: d.ne, s: d.s, e: d.ne, generated: true }))
}

/** `std` items marked `@prelude`: the names that resolve bare. */
export const PRELUDE = new Map([
  ...'Box Clone Copy Default Discard Eq Gen Hash Malformed Map NotFound Option Ord Ordering Portable Result Set Shareable Show Storable Vec'
    .split(' ').map(n => [n, `std.${n}`]),
  ...'Atomic Mutex Shared'.split(' ').map(n => [n, `std.sync.${n}`]),
])
export const PRELUDE_NAMES = new Map([...PRELUDE].map(([k, v]) => [v, k]))

/** Whether a slice function's element type can be `item`: a type variable, or the same scalar. */
function fits(want, item) {
  if (!want?.p || !item?.p) return true
  if (/^[A-Z]\w?$/.test(want.p)) return true
  return want.p === item.p || want.p.split('.').at(-1) === item.p.split('.').at(-1)
}
