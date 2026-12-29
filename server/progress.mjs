// "Indexing Blood: 3,120 / 6,561", for as long as it takes.

/** Work shorter than this is not worth mentioning, and numbers need not change more often than that. In milliseconds. */
const LONG = 1000
const OFTEN = 200
let count = 0

export class Progress {
  #began = null
  #said = 0
  /** Set while the editor shows us. */
  #token = null

  /**
   * @param {import('./rpc.mjs').Connection} editor
   * @param {string} title
   */
  constructor(editor, title, { long = LONG, often = OFTEN } = {}) {
    Object.assign(this, { editor, title, long, often })
  }

  report(done, total) {
    const now = performance.now()
    this.latest = { message: `${done.toLocaleString('en')} / ${total.toLocaleString('en')}`, percentage: total ? Math.floor((100 * done) / total) : 0 }
    if (this.#began === null) {
      this.#began = now
      this.#said = -Infinity
    }
    if (now - this.#began < this.long || now - this.#said < this.often) return
    if (this.#said === -Infinity) this.#begin()
    else if (this.#token) this.#send({ kind: 'report', ...this.latest })
    this.#said = now
  }

  end() {
    this.#began = null
    if (this.#token) this.#send({ kind: 'end' })
    this.#token = null
  }

  async #begin() {
    const began = this.#began
    const token = `blood-${++count}`
    const { error } = await this.editor.request('window/workDoneProgress/create', { token })
    if (error || this.#began !== began) return
    this.#token = token
    this.#send({ kind: 'begin', title: this.title, ...this.latest })
  }

  #send(value) {
    this.editor.notify('$/progress', { token: this.#token, value })
  }
}
