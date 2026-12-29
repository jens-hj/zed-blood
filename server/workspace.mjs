// The source index: the files of one program, plus the toolchain's signature lists.
import fs from 'node:fs'
import path from 'node:path'
import { SourceFile } from './files.mjs'
import { code, lex } from './lexer.mjs'
import { signatures } from './library.mjs'
import { parse, show } from './syntax.mjs'
import { Tables } from './tables.mjs'

const MAX_BYTES = 2_000_000

/** Types written bare that live in `std` under another namespace's functions. */
const MODULES = { str: ['std.text', 'std.str'], bool: ['std.bool'], buf: ['std.buf'] }

export class Workspace {
  parse = parse
  /** Files that could not be parsed, each mentioned once. */
  broken = new Set()
  /** Files too large to read. */
  skipped = new Set()
  /** How often a file came, changed or went. */
  changes = 0

  constructor({ log = () => {} } = {}) {
    this.log = log
    /** @type {Map<string, SourceFile>} */
    this.files = new Map()
    this.library = []
    this.index = new Tables((t, from) => this.head(t, from), (name, d) => this.resolveFrom(name, d))
    this.found = null
  }

  /** Reads everything below some directories as one program, whatever their manifests say. */
  async load(roots) {
    for (const root of roots) for (const p of await sources(root)) await this.read(p)
  }

  /** Reads a file from disk unless the editor has it open. */
  async read(p) {
    if (this.files.get(p)?.open) return
    try {
      const stat = await fs.promises.stat(p)
      if (stat.size > MAX_BYTES) return void this.skipped.add(p)
      this.skipped.delete(p)
      const text = await fs.promises.readFile(p, 'utf8')
      if (!this.files.get(p)?.open) this.set(p, text, false, stat)
    } catch {
      if (!this.files.get(p)?.open) this.remove(p)
    }
  }

  /** Takes the text of a file. With `stat`, what is on disk is the same, and the text need not be kept. */
  set(p, text, open, stat) {
    this.put(p, this.record(p, text, open, stat))
  }

  record(p, text, open, stat) {
    const parsed = this.parsed(p, text)
    for (const d of parsed.decls) d.file = p
    const derived = parsed.decls.flatMap(d => (d.kind === 'struct' && d.derives.includes('sql.Table') ? tableFunctions(d) : []))
    return new SourceFile(p, parsed, { derived, open, stat, renew: this.renew })
  }

  /** A closed file changed, and nobody told us. Whoever holds on to it finds it as it is now. */
  renew = file => {
    let stat = { size: -1, mtimeMs: -1 }
    let text = ''
    try {
      stat = fs.statSync(file.path)
      text = fs.readFileSync(file.path, 'utf8')
    } catch {}
    const known = this.files.get(file.path) === file
    if (known) this.#leave(file)
    const { decls, derived, manifest } = this.record(file.path, text, false, stat)
    Object.assign(file, { decls, derived, manifest, stat })
    this.changes++
    if (known) this.#enter(file)
  }

  /** Puts a parsed file in the place of what was there, or nothing. */
  put(p, file) {
    this.changes++
    const old = this.files.get(p)
    if (old) this.#leave(old)
    if (file) {
      this.files.set(p, file)
      this.#enter(file)
    } else this.files.delete(p)
  }

  #enter(file) {
    this.index.link(file.decls)
    this.index.link(file.derived)
    if (file.manifest) this.found = null
  }

  #leave(file) {
    this.index.unlink(file.derived)
    this.index.unlink(file.decls)
    if (file.manifest) this.found = null
  }

  /** What `look` sees with other texts in some files, which then get their own back. */
  imagine(texts, look) {
    const old = [...texts.keys()].map(p => [p, this.files.get(p)])
    const { changes } = this
    try {
      for (const [p, text] of texts) this.set(p, text, true)
      return look()
    } finally {
      for (const [p, file] of old) this.put(p, file)
      this.changes = changes
    }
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
      return { text, all, ts: code(all), decls: old?.decls ?? [], manifest: old?.manifest ?? null }
    }
  }

  remove(p) {
    this.skipped.delete(p)
    if (this.files.has(p)) this.put(p, null)
  }

  /** Takes what the toolchain says about `std` and the packages this program depends on. */
  loadLibrary(skillDir) {
    this.index.unlink(this.library)
    this.library = signatures(skillDir, this.dependencies())
    this.index.link(this.library)
  }

  /** The packages the source index lacks, `std` first unless this program is the one that makes it. */
  dependencies() {
    const packages = [...this.packages().values()]
    const here = new Set(packages.map(p => p.name))
    return [...new Set(['std', ...packages.flatMap(p => p.deps)])].filter(name => !here.has(name))
  }

  /** The packages of this program, by directory. */
  packages() {
    return (this.found ??= new Map([...this.files.values()].filter(f => f.manifest?.kind === 'Package').map(f => [path.dirname(f.path), f.manifest])))
  }

  /** Lookups over the files and the library. */
  tables() {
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
    const packages = this.packages()
    for (let dir = path.dirname(p); ; dir = path.dirname(dir)) {
      if (packages.has(dir)) return dir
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
    const head = this.head(t, from)
    if (!head) return []
    const { methods } = this.tables()
    // All that is looked at below.
    const key = `${head} ${t.slice?.p} ${t.a?.[0]?.p}`
    if (!methods.has(key)) methods.set(key, this.#methods(t, head))
    return methods.get(key)
  }

  #methods(t, head) {
    const { byOwner, implsOf, byQ } = this.tables()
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

/**
 * The `.blood` files below a directory, as the compiler looks for them: nothing hidden, and no links.
 * @param {(dir: string, names: string[]) => boolean} other says of a directory further down that it is not for us
 */
export async function sources(start, other = () => false) {
  const out = []
  const queue = [start]
  for (const dir of queue) {
    const entries = await list(dir)
    if (dir !== start && other(dir, entries.filter(e => e.isFile()).map(e => e.name))) continue
    for (const e of entries) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) queue.push(p)
      else if (e.isFile() && e.name.endsWith('.blood')) out.push(p)
    }
  }
  return out
}

/** What a directory holds and shows, or nothing when it cannot be read. */
export async function list(dir) {
  try {
    return (await fs.promises.readdir(dir, { withFileTypes: true })).filter(e => !e.name.startsWith('.'))
  } catch {
    return []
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
