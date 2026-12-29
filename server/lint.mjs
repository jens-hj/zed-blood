// `blood lint` on saved files: one process at a time, for as many files as are waiting.
import path from 'node:path'
import { rootOf } from './checkouts.mjs'
import { parse } from './syntax.mjs'
import { lf } from './text.mjs'

/** How long to collect files before a run, in milliseconds. */
const WAIT = 300
/** Files in one command. */
const MOST = 100

export class Linter {
  /** Files that wait, and whether somebody just saved them. @type {Map<string, boolean>} */
  #queue = new Map()
  /** The running command: `{files: Map<path, {saved, edits}>, urgent, kill, ended}`. */
  #job = null
  #timer = null
  /** Fixes waiting for their turn, which comes before everything in the queue. */
  #fixes = 0
  #stopped = false

  /**
   * @param {object} o
   * @param {(args: string[], cwd: string) => {done: Promise<{stdout: string}>, kill: () => void}} o.start Runs `blood`.
   * @param {(path: string) => string | null} o.disk What is saved, byte for byte.
   * @param {(path: string) => string | null} o.buffer What the editor holds.
   * @param {(path: string, text: string, findings: any[], edits: [number, number, string][]) => void} o.accept Takes the
   *   findings for the saved `text`, and what was typed since.
   */
  constructor(o) {
    Object.assign(this, o)
  }

  /** Lints a file soon. A file just saved goes first, before others that were only opened. */
  want(p, urgent = false) {
    if (this.#stopped) return
    this.#queue.set(p, urgent || (this.#queue.get(p) ?? false))
    if (urgent) this.#hurry()
    if (urgent && !this.#job) this.#next()
    else if (!this.#job) this.#timer ??= setTimeout(() => this.#next(), WAIT)
  }

  /** Remembers what is typed while a file is linted. */
  edited(p, s, e, inserted) {
    this.#job?.files.get(p)?.edits.push([s, e, inserted])
  }

  forget(p) {
    this.#queue.delete(p)
    this.#job?.files.delete(p)
  }

  /** Forgets every file. */
  clear() {
    this.#queue.clear()
    this.#job?.files.clear()
    this.#job?.kill()
  }

  stop() {
    this.#stopped = true
    clearTimeout(this.#timer)
    this.clear()
  }

  /** Runs `blood lint --fix` on one file. `findings` is missing when the toolchain could not check the code. */
  async fix(p) {
    this.#fixes++
    this.#hurry()
    while (this.#job) await this.#job.ended
    this.#fixes--
    const files = new Map()
    this.#add(files, p)
    return this.#run(['--fix', p], files, true)
  }

  /** Findings are about the saved text, so a file with other text in the editor gets none. */
  #add(files, p) {
    const saved = this.disk(p)
    if (saved !== null && lf(saved) === this.buffer(p)) files.set(p, { saved, edits: [] })
  }

  /** Makes room: files that were only opened are linted again later. */
  #hurry() {
    const job = this.#job
    if (!job || job.urgent) return
    for (const p of job.files.keys()) if (!this.#queue.has(p)) this.#queue.set(p, false)
    job.files.clear()
    job.kill()
  }

  #next() {
    clearTimeout(this.#timer)
    this.#timer = null
    while (!this.#job && !this.#fixes && !this.#stopped && this.#queue.size) {
      const [first, urgent] = [...this.#queue].find(([, urgent]) => urgent) ?? [...this.#queue][0]
      const root = rootOf(first).root
      const files = new Map()
      for (const [p, u] of [...this.#queue]) {
        if (u !== urgent || files.size === MOST || (p !== first && rootOf(p).root !== root)) continue
        this.#queue.delete(p)
        this.#add(files, p)
      }
      if (files.size) this.#run([...files.keys()], files, urgent)
    }
  }

  async #run(args, files, urgent) {
    const root = rootOf(args.at(-1)).root
    const { done, kill } = this.start(['lint', '--json', ...args], root)
    let ended
    this.#job = { files, urgent, kill, ended: new Promise(r => (ended = r)) }
    try {
      const report = read((await done).stdout)
      if (report) {
        for (const [p, { saved, edits }] of files) {
          // Written in the meantime: these findings are about the text before.
          if (this.disk(p) === saved) this.accept(p, lf(saved), locate(report.findings ?? [], p, root, saved), edits)
        }
      }
      return report
    } finally {
      this.#job = null
      ended()
      this.#next()
    }
  }
}

/** What `blood lint --json` printed, or null when it was stopped. With `--fix`, the findings are one level down. */
function read(stdout) {
  try {
    const report = JSON.parse(stdout)
    return report.lint ? { ...report, ...report.lint } : report
  } catch {
    return null
  }
}

/** The findings about one file, each with the offsets `s` and `e` of the code it is about, as the editor counts them. */
export function locate(findings, p, root, saved) {
  const text = lf(saved)
  const bytes = Buffer.from(saved)
  const chars = byte => lf(bytes.toString('utf8', 0, byte)).length
  let decls
  return findings.flatMap(f => {
    if (f.span && path.resolve(root, f.span.file) !== p) return []
    if (!f.span || f.site?.kind === 'whole') {
      decls ??= parse(text).decls
      const d = decls.find(d => d.q === f.def_name)
      if (d) return { ...f, ...(row(f, d, text) ?? { s: d.ns_, e: d.ne }) }
      if (!f.span) return []
    }
    const s = chars(f.span.byte_lo)
    return { ...f, ...clip(f, s, text.slice(s, chars(f.span.byte_hi))) }
  })
}

/** The toolchain's span often runs to the end of the block. The finding is about the start of it. */
function clip(f, s, code) {
  const name = /`(\w+)`/.exec(f.message)?.[1]
  const [, before, exact] =
    (f.rule === 'unused_local' && /^(let\s+(?:mut\s+)?)((?:r#)?\w+)/.exec(code)) ||
    (f.rule === 'unused_closure_param' && name && new RegExp(`^([^]*?)(?<!\\w)(${name})(?!\\w)`).exec(code)) ||
    (f.rule === 'dead_provide_arena' && /^()(provide\s*\{[^{}]*\})/.exec(code)) || []
  if (exact) return { s: s + before.length, e: s + before.length + exact.length, exact: true }
  return { s, e: s + /^[^\n]*/.exec(code)[0].trimEnd().length }
}

/** The entry of a `needs` or `fails` row that is not used. */
function row(f, d, text) {
  const list = /^unused_(needs|fails)$/.exec(f.rule)?.[1]
  const name = /\{ (?:[\w.]+\.)?(\w+)/.exec(f.message)?.[1]
  const end = d[`${list}At`]
  if (!name || !(end > 0)) return null
  const start = text.lastIndexOf('{', end)
  const entry = new RegExp(`(?<![\\w.])(?:[\\w.]+\\.)?${name}(?!\\w)`).exec(text.slice(start, end))
  return entry && { s: start + entry.index, e: start + entry.index + entry[0].length, exact: true }
}
