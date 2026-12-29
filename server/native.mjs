// The toolchain's own `blood` program: the language server child, and one-shot commands.
import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { Connection } from './rpc.mjs'

const RESTARTS = 5

/** Runs `blood lsp`, restarting it when it dies. */
export class Native {
  /** @param {{bin: string, args: string[], cwd: string, on: {message: Function, ready: Function, down: Function, log: Function}}} o */
  constructor(o) {
    Object.assign(this, o)
    this.capabilities = {}
    this.up = false
    this.failures = 0
    this.stopping = false
  }

  /** Starts the child and sends `initialize`. Resolves to its reply, or null when it cannot run. */
  async start(params) {
    this.params = params
    const child = spawn(this.bin, this.args, { cwd: this.cwd, stdio: ['pipe', 'pipe', 'pipe'] })
    this.child = child
    const rpc = new Connection(child.stdout, child.stdin, m => this.on.message(m, rpc))
    this.rpc = rpc
    let tail = ''
    child.stderr.on('data', d => {
      tail = (tail + d).slice(-2000)
    })
    let started = Date.now()
    const down = (reason, hopeless = false) => {
      rpc.close()
      if (this.child !== child) return
      this.up = false
      this.child = null
      if (this.stopping) return
      if (Date.now() - started > 60_000) this.failures = 0
      const retry = !hopeless && this.failures++ < RESTARTS
      const why = tail.trim().split('\n').slice(-3).join(' ')
      this.on.down(why ? `${reason}: ${why}` : reason, retry)
      if (retry) this.timer = setTimeout(() => this.start(this.params), 250 * 2 ** this.failures)
    }
    child.on('error', e => down(e.message, e.code === 'ENOENT' || e.code === 'EACCES'))
    child.on('exit', (code, signal) => down(`blood lsp stopped (${signal ?? code})`))
    const reply = await rpc.request('initialize', params)
    if (reply.error || rpc.closed) return null
    started = Date.now()
    this.capabilities = reply.result?.capabilities ?? {}
    rpc.notify('initialized', {})
    this.up = true
    this.on.ready()
    return reply.result
  }

  notify(method, params) {
    if (this.up) this.rpc.notify(method, params)
  }

  /** The result, or undefined when the server is down, fails or takes longer than `ms`. */
  async request(method, params, { signal, ms = 30_000 } = {}) {
    if (!this.up) return undefined
    let timer
    const late = new Promise(resolve => {
      timer = setTimeout(resolve, ms)
    })
    const reply = await Promise.race([this.rpc.request(method, params, signal), late])
    clearTimeout(timer)
    return reply?.error ? undefined : reply?.result
  }

  async stop() {
    this.stopping = true
    clearTimeout(this.timer)
    const { child } = this
    if (!child) return
    if (this.up) {
      const gone = new Promise(r => child.on('exit', r))
      const soon = ms => new Promise(r => setTimeout(r, ms))
      await Promise.race([this.rpc.request('shutdown', null), gone, soon(1000)])
      this.rpc.notify('exit')
      await Promise.race([gone, soon(300)])
    }
    // Busy with a large project, it hears neither, and would go on without anybody to report to.
    child.kill()
  }
}

/** Starts one command. `done` resolves to its output, whatever its exit code; '' when it cannot run or was killed. */
export function start(bin, args, cwd, ms = 20_000) {
  let child
  const done = new Promise(resolve => {
    child = execFile(bin, args, { cwd, timeout: ms, maxBuffer: 32 << 20 }, (error, stdout, stderr) => resolve({ ok: !error, stdout, stderr }))
  })
  return { done, kill: () => child.kill() }
}

export const run = (bin, args, cwd, ms) => start(bin, args, cwd, ms).done

/** Where the toolchain keeps its signature lists, honoring a version the project pins. */
export function skillDir(bin, pinned) {
  let real = bin
  try {
    real = fs.realpathSync(bin)
  } catch {}
  const home = path.dirname(real)
  const dirs = []
  if (pinned) dirs.push(path.join(path.dirname(home), pinned.startsWith('v') ? pinned : `v${pinned}`))
  dirs.push(home, path.dirname(home))
  const root = process.env.BLOOD_HOME ?? path.join(process.env.HOME ?? process.env.USERPROFILE ?? '', '.blood')
  dirs.push(path.join(root, 'default'))
  return dirs.map(d => path.join(d, 'share', 'skill')).find(d => fs.existsSync(path.join(d, 'std.sig'))) ?? null
}
