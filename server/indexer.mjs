// Reads programs in the background, a few milliseconds at a time, so that the editor gets its answers meanwhile. It
// stops before memory runs out.
import { constants, PerformanceObserver } from 'node:perf_hooks'
import v8 from 'node:v8'

const SLICE = 8

/** How much of the memory to fill: with files of any kind, and with those near an open one. */
const FAR = 0.8
const NEAR = 0.9
/** V8 reports a limit that is higher than the one for old objects, by what it sets aside for new ones: three such spaces. */
const YOUNG = (3 * (/--max-semi-space-size=(\d+)/.exec(process.execArgv.join(' '))?.[1] ?? 64)) << 20

/** Bytes that were still in use the last time V8 cleaned up. What is in use in between is mostly waste. */
let live = 0
const watcher = new PerformanceObserver(list => {
  if (list.getEntries().some(e => e.detail.kind === constants.NODE_PERFORMANCE_GC_MAJOR)) live = v8.getHeapStatistics().used_heap_size
})

/** How full the memory is that Node allows itself, from 0 to 1. */
function fullness() {
  const { heap_size_limit: limit } = v8.getHeapStatistics()
  return live / Math.max(limit - YOUNG, limit / 4)
}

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
    watcher.observe({ entryTypes: ['gc'] })
    // Not before whoever added it has said which file is open.
    await null
    while (this.#queue.size) {
      const waiting = [...this.#queue]
      const c = waiting.find(c => c.opened.size) ?? waiting[0]
      try {
        if (fullness() > (c.urgent ? NEAR : FAR)) c.finish()
        else await c.step(SLICE)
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
    watcher.disconnect()
    this.#batch.clear()
    this.progress.end()
  }
}
