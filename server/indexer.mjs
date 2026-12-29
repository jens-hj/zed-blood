// Reads programs in the background, a few milliseconds at a time, so that the editor gets its answers meanwhile.
const SLICE = 8

export class Indexer {
  /** Programs with files to read, */
  #queue = new Set()
  /** and those we have been busy with since there was nothing to do. */
  #batch = new Set()
  #running = false

  /**
   * @param {object} o
   * @param {(c: import('./checkouts.mjs').Checkout) => void} o.finished hears of a program that was read whole
   * @param {{report: (done: number, total: number) => void, end: () => void}} o.progress
   */
  constructor({ log = () => {}, finished = () => {}, progress = { report() {}, end() {} } } = {}) {
    Object.assign(this, { log, finished, progress })
  }

  /** Reads what a program still lacks. */
  add(c) {
    if (!c.busy) return
    this.#queue.add(c)
    this.#batch.add(c)
    if (!this.#running) this.#run()
  }

  drop(c) {
    this.#queue.delete(c)
    this.#batch.delete(c)
  }

  async #run() {
    this.#running = true
    // Not before whoever added it has said which file is open.
    await null
    while (this.#queue.size) {
      const waiting = [...this.#queue]
      const c = waiting.find(c => c.opened.size) ?? waiting[0]
      try {
        await c.step(SLICE)
      } catch (e) {
        this.log(`reading ${c.root} failed: ${e.stack}`)
        c.finish()
      }
      if (!c.busy && this.#queue.delete(c)) this.finished(c)
      const sum = f => [...this.#batch].reduce((n, c) => n + f(c), 0)
      this.progress.report(sum(c => c.total - c.left), sum(c => c.total))
      await new Promise(setImmediate)
    }
    this.#running = false
    this.#batch.clear()
    this.progress.end()
  }
}
