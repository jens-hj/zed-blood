// Lookups over all declarations, kept up to date file by file: a keystroke costs what its own file costs, not what
// the project does.
import { fullName, TYPES } from './syntax.mjs'

const PRELUDE_ENUMS = new Set(['std.Option', 'std.Result', 'std.Ordering'])

export class Tables {
  /** What a full name means: source before the library, and of several the one that came first. */
  byQ = new Map()
  /** Every declaration of a full name, so that the next one steps in when the first goes. */
  all = new Map()
  byOwner = new Map()
  byShort = new Map()
  /** Per namespace or type the names right below it, with their declaration or null for a mere namespace. */
  children = new Map()
  impls = new Set()
  /** Dotted names that are full paths unless there is a type to host them, by that type's full name. */
  #paths = new Map()
  #enums = new Set()
  /** The error types functions fail with, as written, and how many say so. */
  #fails = new Map()
  /** Names of types that came or went since the caches below were filled; one that did both is no change. */
  #changed = new Set()
  #cache = {}
  /** The methods of a type, for `Workspace.methods` to keep until the next declaration comes or goes. */
  methods = new Map()

  /**
   * @param {(type: any, from: any) => string} head the canonical name of a type's constructor
   * @param {(name: string, from: any) => any} resolve what a name in a signature means
   */
  constructor(head, resolve) {
    this.head = head
    this.resolve = resolve
  }

  /** The declarations of a file (or of the library) come in, */
  link(decls) {
    this.methods.clear()
    for (const d of decls) {
      if (d.host && !d.std) {
        fullName(d, this.#isType)
        if (!this.#paths.has(d.host)) this.#paths.set(d.host, new Set())
        this.#paths.get(d.host).add(d)
      }
      this.#link(d)
    }
  }

  /** and go. */
  unlink(decls) {
    this.methods.clear()
    for (const d of decls) {
      if (d.host && !d.std) this.#paths.get(d.host).delete(d)
      this.#unlink(d)
    }
  }

  #isType = q => TYPES.has(this.byQ.get(q)?.kind)

  #link(d) {
    if (d.kind === 'impl') {
      this.impls.add(d)
      this.#cache.impls = null
      return
    }
    if (!named(d)) return
    const same = this.all.get(d.q)
    if (same) same.push(d)
    else {
      this.all.set(d.q, [d])
      this.#enter(d.q)
    }
    const top = this.byQ.get(d.q)
    if (!top || (top.std && !d.std)) this.#top(d)
    add(this.byOwner, d.owner, d)
    add(this.byShort, d.short, d)
    if (d.kind === 'enum') this.#enums.add(d), (this.#cache.enums = null)
    for (const e of d.fails ?? []) this.#count(d, e, 1)
    if (TYPES.has(d.kind)) this.#typeChanged(d.q)
  }

  #unlink(d) {
    if (d.kind === 'impl') {
      this.impls.delete(d)
      this.#cache.impls = null
      return
    }
    if (!named(d)) return
    const same = this.all.get(d.q)
    same.splice(same.indexOf(d), 1)
    if (!same.length) {
      this.all.delete(d.q)
      this.byQ.delete(d.q)
      this.#leave(d.q)
    } else if (this.byQ.get(d.q) === d) this.#top(same.find(x => !x.std) ?? same[0])
    remove(this.byOwner, d.owner, d)
    remove(this.byShort, d.short, d)
    if (d.kind === 'enum') this.#enums.delete(d), (this.#cache.enums = null)
    for (const e of d.fails ?? []) this.#count(d, e, -1)
    if (TYPES.has(d.kind)) this.#typeChanged(d.q)
  }

  /** A type came or went: names below it may now be meant differently. */
  #typeChanged(q) {
    if (!this.#changed.delete(q)) this.#changed.add(q)
    const guests = [...(this.#paths.get(q) ?? [])]
    // All of them at once: a service takes its functions along.
    for (const d of guests) this.#unlink(d)
    for (const d of guests) fullName(d, this.#isType)
    for (const d of guests) this.#link(d)
  }

  #top(d) {
    this.byQ.set(d.q, d)
    const dot = d.q.lastIndexOf('.')
    this.children.get(dot < 0 ? '' : d.q.slice(0, dot)).set(d.q.slice(dot + 1), d)
  }

  /** Makes a name, and the namespaces it is in, known below their parents. */
  #enter(q) {
    for (;;) {
      const [parent, name] = split(q)
      const kids = this.children.get(parent)
      if (kids) {
        if (!kids.has(name)) kids.set(name, null)
        return
      }
      this.children.set(parent, new Map([[name, null]]))
      if (!parent) return
      q = parent
    }
  }

  /** The reverse: a namespace goes with the last name in it. */
  #leave(q) {
    for (;;) {
      const [parent, name] = split(q)
      const kids = this.children.get(parent)
      if (this.children.has(q)) return void kids.set(name, null)
      if (this.byQ.has(q)) return
      kids.delete(name)
      if (kids.size) return
      this.children.delete(parent)
      if (!parent) return
      q = parent
    }
  }

  #count(d, error, by) {
    const key = `${d.std ? d.owner : `${d.ns}/`} ${error}`
    const entry = this.#fails.get(key) ?? { d, error, n: 0 }
    entry.n += by
    if (entry.n) this.#fails.set(key, entry)
    else this.#fails.delete(key)
    if (entry.n === (by > 0 ? 1 : 0)) this.#cache.failures = null
  }

  /** What was derived from the types that exist holds until another one comes or goes. */
  #settled() {
    if (this.#changed.size) {
      this.#changed.clear()
      this.#cache.impls = this.#cache.failures = null
    }
    return this.#cache
  }

  /** The impls for a type, by its canonical name. */
  get implsOf() {
    const cache = this.#settled()
    if (!cache.impls) {
      cache.impls = new Map()
      for (const d of this.impls) {
        const head = this.head(d.target, d)
        if (head) add(cache.impls, head, d)
      }
    }
    return cache.impls
  }

  /** Every enum of the source, then the prelude's. */
  get enums() {
    return (this.#cache.enums ??= [...this.#enums].filter(d => this.byQ.get(d.q) === d && (!d.std || PRELUDE_ENUMS.has(d.q))).sort((a, b) => !!a.std - !!b.std))
  }

  /** Full names of the types that some function already fails with. */
  get failures() {
    return (this.#settled().failures ??= new Set([...this.#fails.values()].map(({ d, error }) => this.resolve(error, d)?.q).filter(Boolean)))
  }
}

/** An impl's functions are the trait's, and a test's name is no name. */
const named = d => d.kind !== 'test' && d.kind !== 'prop' && d.parent?.kind !== 'impl'

function split(q) {
  const dot = q.lastIndexOf('.')
  return dot < 0 ? ['', q] : [q.slice(0, dot), q.slice(dot + 1)]
}

function add(map, key, d) {
  const list = map.get(key)
  if (list) list.push(d)
  else map.set(key, [d])
}

function remove(map, key, d) {
  const list = map.get(key)
  if (list.length === 1) map.delete(key)
  else list.splice(list.indexOf(d), 1)
}
