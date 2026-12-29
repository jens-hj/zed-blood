// JSON-RPC over a byte stream with LSP's `Content-Length` framing.
export class Connection {
  /** @param {import('node:stream').Readable} input @param {import('node:stream').Writable} output */
  constructor(input, output, onMessage) {
    this.output = output
    this.nextId = 1
    this.waiting = new Map()
    this.closed = false
    let chunks = []
    let size = 0
    let need = -1
    input.on('data', chunk => {
      chunks.push(chunk)
      size += chunk.length
      for (;;) {
        if (need < 0) {
          const buffer = Buffer.concat(chunks)
          chunks = [buffer]
          const end = buffer.indexOf('\r\n\r\n')
          if (end < 0) return
          const length = /content-length: *(\d+)/i.exec(buffer.toString('latin1', 0, end))
          chunks = [buffer.subarray(end + 4)]
          size = chunks[0].length
          if (!length) continue
          need = +length[1]
        }
        if (size < need) return
        const buffer = Buffer.concat(chunks)
        const body = buffer.toString('utf8', 0, need)
        chunks = [buffer.subarray(need)]
        size = chunks[0].length
        need = -1
        let message
        try {
          message = JSON.parse(body)
        } catch {
          continue
        }
        if (message.method === undefined && this.waiting.has(message.id)) {
          const done = this.waiting.get(message.id)
          this.waiting.delete(message.id)
          done(message)
        } else onMessage(message)
      }
    })
    output.on('error', () => this.close())
  }

  send(message) {
    if (this.closed) return
    const body = JSON.stringify({ jsonrpc: '2.0', ...message })
    this.output.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
  }

  notify(method, params) {
    this.send({ method, params })
  }

  /** Resolves to the whole reply, `{result}` or `{error}`. The other side hears when `signal` says that nobody needs it. */
  request(method, params, signal) {
    if (this.closed || signal?.aborted) return Promise.resolve({ error: { code: -32099, message: 'connection closed' } })
    const id = `proxy-${this.nextId++}`
    signal?.addEventListener('abort', () => this.waiting.has(id) && this.notify('$/cancelRequest', { id }))
    return new Promise(resolve => {
      this.waiting.set(id, resolve)
      this.send({ id, method, params })
    })
  }

  close() {
    if (this.closed) return
    this.closed = true
    for (const done of this.waiting.values()) done({ error: { code: -32099, message: 'connection closed' } })
    this.waiting.clear()
  }
}
