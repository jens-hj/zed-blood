// What the index keeps of a file. An open one has its text and tokens at hand. Of a closed one only the declarations
// stay; the rest is read again when somebody looks at it.
import fs from 'node:fs'
import { code, lex } from './lexer.mjs'

/** How many closed files to hold, and for how long to believe that they are as we read them, in milliseconds. */
const HELD = 32
const FRESH = 1000

/** A text and its tokens, `all` with comments and `ts` without. */
export class Content {
  #all = null
  #ts = null

  constructor(text, all = null, ts = null) {
    this.text = text
    this.#all = all
    this.#ts = ts
  }

  get all() {
    return (this.#all ??= lex(this.text))
  }

  get ts() {
    return (this.#ts ??= code(this.all))
  }
}

export class SourceFile {
  /**
   * @param {string} path
   * @param {ReturnType<typeof import('./syntax.mjs').parse>} parsed
   * @param {object} o
   * @param {any[]} o.derived declarations that `@derive` writes
   * @param {boolean} o.open whether the editor shows it
   * @param {{size: number, mtimeMs: number}} [o.stat] what is on disk is the same text, and can be read again
   * @param {(file: SourceFile) => void} [o.renew] called when it no longer is
   */
  constructor(path, { text, all, ts, decls, manifest }, { derived, open, stat, renew }) {
    Object.assign(this, { path, decls, derived, manifest, open, stat, renew })
    if (stat) flatten([decls, derived, manifest])
    else this.kept = new Content(text, all, ts)
  }

  get content() {
    return this.kept ?? recall(this)
  }

  get text() {
    return this.content.text
  }

  get all() {
    return this.content.all
  }

  get ts() {
    return this.content.ts
  }
}

/** The closed files somebody looked at last. @type {Map<SourceFile, {content: Content, seen: number}>} */
const held = new Map()

/** The content of a closed file. Its declarations point into it, so when it has changed they are made anew first. */
function recall(file) {
  const now = performance.now()
  let entry = held.get(file)
  if (entry && now - entry.seen < FRESH) return entry.content
  const stat = fs.statSync(file.path, { throwIfNoEntry: false })
  if (stat?.size !== file.stat.size || stat?.mtimeMs !== file.stat.mtimeMs) {
    file.renew(file)
    entry = null
  }
  entry ??= { content: new Content(textOf(file.path)) }
  entry.seen = now
  held.delete(file)
  held.set(file, entry)
  if (held.size > HELD) held.delete(held.keys().next().value)
  return entry.content
}

function textOf(path) {
  try {
    return fs.readFileSync(path, 'utf8')
  } catch {
    return ''
  }
}

const NONE = Object.freeze([])
/** Names that come back in every file. */
let shared = new Map()

/**
 * Cuts declarations loose from the text they were read from. For V8 a slice of 13 or more characters is a pointer into
 * the whole string, so that one name kept would keep the file.
 */
function flatten(o) {
  if (Array.isArray(o)) {
    for (let i = 0; i < o.length; i++) {
      if (typeof o[i] === 'string') o[i] = own(o[i])
      else if (o[i] && typeof o[i] === 'object') flatten(o[i])
    }
    return
  }
  for (const k in o) {
    const v = o[k]
    if (typeof v === 'string') {
      if (v.length > 12) o[k] = own(v)
    } else if (v && typeof v === 'object' && k !== 'parent') {
      if (Array.isArray(v) && !v.length) o[k] = NONE
      else flatten(v)
    }
  }
}

function own(s) {
  if (s.length < 13) return s
  let copy = shared.get(s)
  if (copy) return copy
  copy = Buffer.from(s).toString()
  if (copy.length < 80) {
    if (shared.size > 50_000) shared = new Map()
    shared.set(copy, copy)
  }
  return copy
}
