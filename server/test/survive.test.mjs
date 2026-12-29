// Nothing that is typed, and nothing on disk, may end the server.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { codeActions } from '../actions.mjs'
import * as calls from '../calls.mjs'
import { complete, signatureHelp } from '../complete.mjs'
import { format } from '../format.mjs'
import { inlayHints } from '../hints.mjs'
import * as nav from '../navigate.mjs'
import { symbolAt } from '../resolve.mjs'
import { Lines } from '../text.mjs'
import { project, SHOP } from './helpers.mjs'
import { open } from './session.mjs'

const HALF = ['fn s() -> |', 'type F = |', 'const X: |', 'impl T for |', '|x: u64', 'fn f() fails |', 'fn f() needs |']

test('half-typed code leaves the server running', async () => {
  const s = await open('namespace a\n')
  for (const [n, code] of HALF.entries()) {
    const name = `half${n}.blood`
    s.open(name, `namespace a\n${code}`)
    s.change(`namespace a\n\n${code}`, name)
    const { items } = await s.ask('textDocument/completion', 1, 0, {}, name)
    assert.ok(items.some(i => i.label === 'struct'), code)
  }
  assert.ok(!s.seen.some(m => m.method === 'window/logMessage'))
})

test('half-typed code on disk leaves the server running', async () => {
  const s = await open({ 'main.blood': 'namespace a\n', 'package.blood': 'Package { name: "a" }', ...Object.fromEntries(HALF.map((code, n) => [`half${n}.blood`, code])) })
  assert.ok(await s.ask('textDocument/completion', 1, 0))
})

test('a message the server cannot handle is logged, and the next one works', async () => {
  const s = await open('namespace a\n')
  for (const method of ['textDocument/didOpen', 'textDocument/didChange', 'workspace/didChangeWatchedFiles']) s.rpc.notify(method, null)
  const { message } = await s.until(m => m.method === 'window/logMessage')
  assert.match(message, /textDocument\/didOpen failed: TypeError[^]*at .*main\.mjs/)
  assert.ok(await s.ask('textDocument/completion', 1, 0))
})

test('a file that cannot be read as code keeps the declarations it had', () => {
  const { ws, file } = project('namespace a\nfn old() {}\n')
  const said = []
  Object.assign(ws, { log: m => said.push(m), parse: () => { throw new Error('boom') } })
  ws.set(file.path, 'namespace a\nfn new() {}\n', true)
  ws.set(file.path, 'namespace a\nfn newer() {}\n', true)
  assert.ok(ws.tables().byQ.has('a.old'))
  assert.equal(ws.files.get(file.path).text, 'namespace a\nfn newer() {}\n')
  ws.set('/p/other.blood', 'namespace b\nfn f() {}\n', false)
  assert.deepEqual(ws.files.get('/p/other.blood').decls, [])
  assert.deepEqual(said, [`cannot read ${file.path}: boom`, 'cannot read /p/other.blood: boom'])
})

/** Runs every feature at `offset`. */
function everything(ws, file, offset) {
  const { text } = file
  const table = new Lines(text)
  complete(ws, file, offset, true)
  signatureHelp(ws, file, offset)
  nav.hover(ws, file, offset)
  const sym = symbolAt(ws, file, offset)
  nav.definition(ws, file, sym)
  const { sure } = sym ? nav.referencesIn(ws, file, sym) : { sure: [] }
  const d = calls.prepare(ws, file, offset)
  if (d) calls.incoming(ws, d, sure), calls.outgoing(ws, d)
  nav.typeDefinition(ws, file, offset)
  nav.implementations(ws, file, offset)
  nav.documentSymbols(file, table)
  nav.folds(file, table)
  inlayHints(ws, file, 0, text.length, { types: true, arguments: true })
  format(text)
  const messages = ['`a.B` raises `c.D`, which is not handled', 'convert it with `.to_u64()`', 'no arm matches `Open`; add an arm', 'x is not bound; did you mean std.y?', 'this call needs `std.sys.Stdio`, which', 'missing struct field: sku', 'there is no `as` cast operator; use `.to_u64()`', 'no method `.x` on']
  const codes = ['unhandled_failure', 'type_mismatch', 'non_exhaustive_match', 'unbound_name', 'service_wiring', 'missing_struct_field', 'syntax_error', 'dot_call', 'convention_mismatch', 'old_syntax', 'unknown_field', 'cannot_mutate_immutable_borrow']
  const e = Math.min(offset + 9, text.length)
  for (const code of codes) for (const message of messages) codeActions(ws, file, offset, e, [{ raw: {}, code, message, s: offset, e }])
}

test('no feature throws on a call that is the last thing in the file', () => {
  for (const end of ['go(', 'go(-', 'go(1', 'go(-1', 'go(1, -2', 'go(1, true', 'go(n: ', 'go([.A, ', 'let .A = ', 'let .']) {
    const source = `namespace a\nenum E { A, B }\nfn go(num: u64, neg: i64) {}\nfn f() {\n    ${end}`
    const { ws, file } = project(source)
    assert.doesNotThrow(() => everything(ws, file, source.length), end)
  }
})

test('no feature throws on code that was cut, doubled or left out at random', () => {
  const source = `${SHOP}
trait Area { fn area(x: Self) -> u64; }
impl Area for Line { fn area(x: Line) -> u64 { x.qty } }
layer Quiet: std.sys.Stdio { fn write_out(s: str) {} }
@timeout(ms: 1000)
fn wrap<T: std.Clone>(f: |T, u64| -> T, g: (u64, str) -> [u64] fails { TooMany }) -> Option<Vec<T>> needs { std.sys.Stdio } fails { TooMany } {
    let v = [1u64, 2].map { x => x + 1 }
    for (i, l) in v { let s = "\${l.sku} \${ [1].len() } $i" }
    let r = try load(1)? catch { TooMany { qty } => Line { sku: "b", qty } }
    match r.status { .Paid(at) | .Refunded { at, reason } if at > 1 => at, _ => 0 }
    if r is .Some(x) && x > 0 { return .None } else { loop (n: u64 = 0) { break } }
    let c = |a: u64, b| a << b
    text.starts_with(b"x") ?? n + m as u64
}
test "adds" provide { Quiet } { assert load(1)?.qty == 1 }
`
  const { ws, file } = project(source)
  let seed = 7
  const random = n => (seed = (seed * 48271) % 2147483647) % n
  for (let n = 0; n < 300; n++) {
    const t = file.ts[random(file.ts.length)]
    const cut = random(3)
    const text = cut === 0 ? source.slice(0, t.e) : cut === 1 ? source.slice(0, t.s) + source.slice(t.e) : source.slice(0, t.e) + source.slice(t.s)
    ws.set(file.path, text, true)
    try {
      everything(ws, ws.files.get(file.path), Math.min(cut === 1 ? t.s : t.e, text.length))
    } catch (e) {
      e.message += `\nat <<|>> in ${text.slice(Math.max(t.s - 80, 0), t.s)}<<|>>${text.slice(t.s, t.s + 40)}`
      throw e
    }
  }
})
