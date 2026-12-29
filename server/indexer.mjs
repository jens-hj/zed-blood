// Reads programs in the background, a few milliseconds at a time, so that the editor gets its answers meanwhile.
const SLICE = 8

export class Indexer {
  /** Programs with files to read. */
  #queue = new Set()
  #running = false

  /** @param {{log: Function, finished: (c: import('./checkouts.mjs').Checkout) => void}} o */
  constructor({ log = () => {}, finished = () => {} } = {}) {
    Object.assign(this, { log, finished })
  }

  /** Reads what a program still lacks. */
  add(c) {
    if (!c.busy) return
    this.#queue.add(c)
    if (!this.#running) this.#run()
  }

  drop(c) {
    this.#queue.delete(c)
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
      await new Promise(setImmediate)
    }
    this.#running = false
  }
}
