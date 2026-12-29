// What the editor shows about each file: the compiler's errors and the lint findings, kept apart until they are sent.
import { Lines } from './text.mjs'

/** Rules whose range is code that may go. The editor fades it. */
const UNNEEDED = new Set(['unused_local', 'unused_closure_param', 'unused_needs', 'unused_fails', 'dead_provide_arena'])

/** The only place that publishes diagnostics. Each layer goes when its reason does, whatever happens to the other. */
export class Diagnostics {
  /** @type {Map<string, any[]>} */
  #native = new Map()
  /** Findings with offsets into the `text` they are about. @type {Map<string, {text: string, list: any[]}>} */
  #findings = new Map()
  /** What was last sent about each file, so that nothing is sent twice; null when the editor has moved it since. */
  #sent = new Map()

  /** @param {(path: string, diagnostics: any[]) => void} send */
  constructor(send) {
    this.send = send
  }

  /** What the compiler now says about a file. */
  native(p, list) {
    this.#native.set(p, list.map(tidy))
    this.#publish(p)
  }

  /** Lint results, `{s, e, rule, exact, ...}` each, for exactly this text, and what was typed into it since. */
  findings(p, text, list, edits = []) {
    this.#findings.set(p, { text, list })
    for (const edit of edits) this.edited(p, ...edit)
    this.#publish(p)
  }

  /**
   * Moves findings along with an edit and drops the ones it touches. The editor moves what it shows by itself, so
   * nothing is sent until the compiler has seen the edit too.
   */
  edited(p, s, e, inserted) {
    if (this.#sent.has(p)) this.#sent.set(p, null)
    const old = this.#findings.get(p)
    if (!old) return
    const by = inserted.length - (e - s)
    old.text = old.text.slice(0, s) + inserted + old.text.slice(e)
    old.list = old.list.filter(f => f.e < s || f.s > e || (f.s === e && s !== e)).map(f => (f.s >= e ? { ...f, s: f.s + by, e: f.e + by } : f))
  }

  /** Forgets one layer of a file, `native` or `lint`, or both. */
  drop(p, layer) {
    if (layer !== 'lint') this.#native.delete(p)
    if (layer !== 'native') this.#findings.delete(p)
    if (this.#sent.has(p)) this.#publish(p)
  }

  /** Forgets one layer of every file. */
  clear(layer) {
    for (const p of [...(layer === 'lint' ? this.#findings : this.#native).keys()]) this.drop(p, layer)
  }

  #publish(p) {
    const { text = '', list = [] } = this.#findings.get(p) ?? {}
    const table = new Lines(text)
    const all = [...(this.#native.get(p) ?? []), ...list.map(f => finding(f, table))]
    const next = JSON.stringify(all)
    if (this.#sent.get(p) === next) return
    this.#sent.set(p, next)
    this.send(p, all)
  }
}

/** `rejected type_mismatch: expected ..` repeats the code the editor shows next to the message. */
function tidy(d) {
  let message = d.message.replace(/^rejected [\w-]+: /, '')
  if (d.code === 'missing_struct_field' && /^[\w, `]+$/.test(message)) message = `missing struct field${message.includes(',') ? 's' : ''}: ${message}`
  return { ...d, message }
}

const finding = (f, table) => ({
  range: table.range(f.s, f.e), severity: f.severity === 'warning' ? 2 : 4, code: f.rule, source: 'blood lint',
  message: f.suggestion ? `${f.message}\n${f.suggestion}` : f.message, tags: f.exact && UNNEEDED.has(f.rule) ? [1] : undefined,
  data: { fixable: f.fixable },
})
