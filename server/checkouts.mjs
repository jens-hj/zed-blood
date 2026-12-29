// Which files make up one program, found the way the compiler finds them. Names, references and renames stay inside it.
import fs from 'node:fs'
import path from 'node:path'
import { skillDir } from './native.mjs'
import { parse } from './syntax.mjs'
import { list, sources, Workspace } from './workspace.mjs'

const MAX_FILES = 8000
/** How far below an opened folder to look for programs: levels, and directories in all. */
const DEEP = 3
const MANY = 2000
/** Not worth looking for programs in. */
const SKIP = new Set(['node_modules', 'target', 'dist', 'build', 'zig-out'])

const MANIFEST = /^(package|workspace)\.blood$/
export const isManifest = p => MANIFEST.test(path.basename(p))

/** The text of a file, or null when there is none. */
export function readText(p) {
  try {
    return fs.readFileSync(p, 'utf8')
  } catch {
    return null
  }
}

const manifest = text => (text === null ? null : parse(text).manifest)
const within = (p, dir) => p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep)

/** A line of a workspace's `members`: a directory, or with `*` those one level below it, with `**` all of them. */
function pattern(member) {
  const [, parent, stars] = /^(?:(.*)\/)?(\*\*?)$/.exec(member) ?? [null, member, '']
  return { base: path.posix.normalize(parent ?? '.').replace(/\/$/, ''), stars }
}

/** Whether a workspace's `members` name the directory `rel` below it. */
export function covers(members, rel) {
  const hidden = s => s.split('/').some(part => !part || part.startsWith('.'))
  return members.map(pattern).some(({ base, stars }) => {
    if (!stars) return base === rel
    const rest = base === '.' ? rel : rel.startsWith(`${base}/`) ? rel.slice(base.length + 1) : ''
    return !hidden(rest) && (stars === '**' || !rest.includes('/'))
  })
}

/** The directories a workspace's `members` name. */
async function membersOf(root, members) {
  const out = new Set()
  for (const { base, stars } of members.map(pattern)) {
    const top = path.resolve(root, base)
    if (!within(top, root)) continue
    if (!stars) out.add(top)
    const queue = stars ? [top] : []
    for (const dir of queue) {
      const entries = await list(dir)
      if (dir !== top && entries.some(e => e.name === 'package.blood' && e.isFile())) out.add(dir)
      if (dir === top || stars === '**') queue.push(...entries.filter(e => e.isDirectory()).map(e => path.join(dir, e.name)))
    }
  }
  return out
}

/**
 * The directory whose files share one table of names with `file`, as `pkg_root_above` in the compiler finds it.
 * @param {(path: string) => string | null} read
 * @returns {{root: string, kind: 'workspace' | 'package' | 'loose'}}
 */
export function rootOf(file, read = readText) {
  let pkg = null
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    const workspace = manifest(read(path.join(dir, 'workspace.blood')))
    if (workspace?.kind === 'Workspace') {
      const rel = pkg && path.relative(dir, pkg).split(path.sep).join('/')
      return !pkg || covers(workspace.members, rel) ? { root: dir, kind: 'workspace' } : { root: pkg, kind: 'package' }
    }
    if (!pkg && read(path.join(dir, 'package.blood')) !== null) pkg = dir
    if (dir === path.dirname(dir)) break
  }
  return pkg ? { root: pkg, kind: 'package' } : { root: path.dirname(file), kind: 'loose' }
}

/** One program: a workspace with its members, a package, or a file without either. */
export class Checkout extends Workspace {
  /** Its packages by directory, and where each keeps its code. What counts is what was saved. */
  saved = new Map()
  code = new Map()
  /** The toolchain its root asks for. */
  toolchain = ''
  /** Resolves when everything has been read. */
  done = null

  /** @param {{root: string, kind: string, log: Function, surveyed: (c: Checkout) => void}} o */
  constructor({ root, kind, log, surveyed }) {
    super({ log })
    Object.assign(this, { root, kind, surveyed })
  }

  packages() {
    return this.saved
  }

  /** Reads the program, once. */
  load() {
    return (this.done ??= this.#read())
  }

  /** Reads what a changed manifest brings, and forgets what it takes away. */
  again() {
    this.done = this.done && this.#read()
    return this.done
  }

  async #read() {
    const turn = (this.turn = {})
    const paths = await this.#survey()
    if (this.turn !== turn) return this.done
    this.surveyed(this)
    for (const [p, f] of this.files) if (!f.open && !paths.has(p)) this.remove(p)
    for (const p of [...paths].slice(0, MAX_FILES)) {
      if (!this.files.has(p)) await this.read(p)
      if (this.turn !== turn) return this.done
    }
  }

  /** Finds the packages and their files. */
  async #survey() {
    const { root, kind } = this
    if (kind === 'loose') return new Set(this.files.keys())
    const top = path.join(root, `${kind}.blood`)
    const { members, toolchain } = manifest(readText(top)) ?? { members: [], toolchain: '' }
    const loaded = kind === 'workspace' ? await membersOf(root, members) : new Set([root])
    const saved = new Map()
    const code = new Map()
    const paths = new Set([top])
    // The package at the root of a workspace has a say even when it is no member, but no code.
    for (const dir of new Set([...loaded, root])) {
      const text = readText(path.join(dir, 'package.blood'))
      if (text === null) continue
      const own = manifest(text) ?? manifest('Package {}')
      saved.set(dir, own)
      paths.add(path.join(dir, 'package.blood'))
      if (!loaded.has(dir)) continue
      code.set(dir, path.resolve(dir, own.src))
      for (const p of await sources(code.get(dir), foreign)) paths.add(p)
    }
    Object.assign(this, { saved, code, toolchain })
    return paths
  }

  /** Whether the compiler reads a file of this program that was not there before. */
  holds(p) {
    if (this.kind === 'loose') return this.files.has(p)
    const dir = this.packageOf(p)
    const src = this.code.get(dir)
    return isManifest(p) || (!!src && within(p, src) && !path.relative(src, p).split(path.sep).some(part => part.startsWith('.')))
  }
}

/** Below a package, another one or a workspace is not part of it. */
const foreign = (dir, names) => names.includes('package.blood') || (names.includes('workspace.blood') && manifest(readText(path.join(dir, 'workspace.blood')))?.kind === 'Workspace')

/** All programs we know, made when somebody asks for one. */
export class Checkouts {
  /** By root, or by file where that is all there is. */
  #all = new Map()
  /** What `rootOf` answered, by directory, and the manifests it saw. */
  #roots = new Map()
  #texts = new Map()
  #skills = new Map()
  /** The folders of the window. */
  folders = new Set()

  /** @param {{bin: string, log: Function, surveyed: (c: Checkout) => void}} o `surveyed` hears of a program whose manifests were read. */
  constructor({ bin, log = () => {}, surveyed = () => {} }) {
    this.bin = bin
    this.log = log
    this.surveyed = c => {
      const dir = this.#skillsFor(c.toolchain)
      if (dir) c.loadLibrary(dir)
      surveyed(c)
    }
  }

  [Symbol.iterator]() {
    return this.#all.values()
  }

  /** The program of a file, made on first use. */
  of(p) {
    const key = this.#key(p)
    if (!this.#all.has(key)) this.#all.set(key, new Checkout({ ...this.rootOf(p), log: this.log, surveyed: this.surveyed }))
    return this.#all.get(key)
  }

  /** The same, unless nobody has asked for it yet. */
  known(p) {
    return this.#all.get(this.#key(p))
  }

  /** A file as we know it. */
  file(p) {
    return this.known(p)?.files.get(p)
  }

  rootOf(p) {
    const dir = path.dirname(p)
    if (!this.#roots.has(dir)) this.#roots.set(dir, rootOf(p, m => (this.#texts.has(m) ? this.#texts : this.#texts.set(m, readText(m))).get(m)))
    return this.#roots.get(dir)
  }

  #key(p) {
    const { root, kind } = this.rootOf(p)
    return kind === 'loose' ? p : root
  }

  #skillsFor(toolchain) {
    if (!this.#skills.has(toolchain)) {
      this.#skills.set(toolchain, skillDir(this.bin, toolchain))
      if (!this.#skills.get(toolchain)) this.log('no std.sig next to the toolchain; standard library completions are off')
    }
    return this.#skills.get(toolchain)
  }

  /** The programs the window shows. */
  shown() {
    return [...this].filter(c => !this.folders.size || this.#near(c))
  }

  #near(c) {
    return [...this.folders].some(f => within(f, c.root) || within(c.root, f))
  }

  /** Reads the program a folder belongs to, then those below it. */
  async addRoot(dir) {
    this.folders.add(dir)
    for (const c of await this.#search(dir)) await c.load()
  }

  removeRoot(dir) {
    this.folders.delete(dir)
    for (const [key, c] of this.#all) if (!this.#near(c) && ![...c.files.values()].some(f => f.open)) this.#all.delete(key)
  }

  async #search(folder) {
    const out = new Set()
    const add = dir => {
      const inside = path.join(dir, 'package.blood')
      if (this.rootOf(inside).kind !== 'loose') out.add(this.of(inside))
    }
    add(folder)
    let level = [folder]
    let seen = 0
    for (let depth = 0; depth <= DEEP; depth++) {
      const next = []
      for (const dir of level) {
        if (seen++ === MANY) return out
        const entries = await list(dir)
        if (entries.some(e => e.isFile() && isManifest(e.name))) add(dir)
        for (const e of entries) if (e.isDirectory() && !SKIP.has(e.name)) next.push(path.join(dir, e.name))
      }
      level = next
    }
    return out
  }

  /** Manifests came, changed or went: the programs around them are put together anew, and open files follow at once. */
  async changed(paths) {
    const dirs = paths.map(p => path.dirname(p))
    for (const p of paths) this.#texts.delete(p)
    for (const dir of this.#roots.keys()) if (dirs.some(d => within(dir, d))) this.#roots.delete(dir)
    const near = [...this.#all].filter(([, c]) => dirs.some(d => within(c.root, d) || within(d, c.root)))
    const open = []
    for (const [key, c] of near) {
      for (const f of [...c.files.values()]) if (f.open && this.#key(f.path) !== key) open.push(f), c.remove(f.path)
      const now = c.kind === 'loose' ? key : path.join(c.root, 'package.blood')
      if (this.#key(now) !== key) this.#all.delete(key)
      else c.kind = this.rootOf(now).kind
    }
    for (const f of open) this.of(f.path).put(f.path, f)
    const again = near.filter(([key, c]) => this.#all.get(key) === c).map(([, c]) => c.again())
    await Promise.all([...again, ...open.map(f => this.of(f.path).load())])
    for (const f of this.folders) if (dirs.some(d => within(d, f))) await this.addRoot(f)
  }

  /** A file on disk came, changed or went. */
  async touched(p, gone) {
    const c = this.known(p)
    if (gone) c?.remove(p)
    else if (c?.holds(p)) await c.read(p)
  }

  /** The editor has closed a file: what counts now is what was saved, if the program has it at all. */
  async closed(p) {
    const c = this.known(p)
    const file = c?.files.get(p)
    if (!file) return
    file.open = false
    if (c.kind === 'loose') this.#all.delete(p)
    else if (c.holds(p)) await c.read(p)
    else c.remove(p)
  }
}
