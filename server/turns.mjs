// Long work in small pieces.

/** Longest stretch of work before somebody else gets a turn, in milliseconds. */
const SLICE = 8

/** Breaks for long work, which ends early when nobody waits for it any more or its time is up. */
export class Turns {
  #next = performance.now() + SLICE

  /** @param {{signal?: AbortSignal, until?: number}} o `until` is a time as `performance.now()` tells it. */
  constructor({ signal, until = Infinity } = {}) {
    Object.assign(this, { signal, until })
  }

  /** Whether to `await rest()` now. */
  get due() {
    return performance.now() > this.#next
  }

  /** Lets others work. False when there is no point in going on. */
  async rest() {
    await new Promise(setImmediate)
    this.#next = performance.now() + SLICE
    return !this.signal?.aborted && performance.now() < this.until
  }
}
