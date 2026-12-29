// Compares what the server believes about the toolchain with a real one. Runs only on request:
//   BLOOD_REAL=~/.blood/bin/blood node --test server/test/real.test.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { complete } from '../complete.mjs'
import { run, skillDir } from '../native.mjs'
import { project } from './helpers.mjs'
import { open, place } from './session.mjs'

const blood = process.env.BLOOD_REAL
if (!blood) console.log('BLOOD_REAL is not set: nothing here was compared with a real toolchain')
const real = (name, run, skip = !blood) => test(name, { skip }, run)
const noClang = !blood || (spawnSync('clang', ['--version']).status !== 0 && 'no clang on PATH')

const manifest = (name, more = '') => `Package {\n    name: "${name}"\n${more}}\n`

real('reports an error the way the stand-in does', async () => {
  const s = await open({ 'main.blood': 'namespace a\n\npub fn hello() -> u64 { 1 }\npub fn f() -> u64 { helo() }\n', 'package.blood': manifest('a') }, { blood })
  const [d] = await s.diagnostics(d => d.length > 0)
  assert.equal(d.code, 'unbound_name')
  assert.match(d.message, /^helo is not bound; did you mean a\.hello/)
  assert.deepEqual(d.range.start, { line: 3, character: 20 })
})

real('runs, tests and measures an item by its full name', () => {
  const says = text => `pub fn main() needs { std.sys.Stdio } fails { std.sys.IoError } {\n    std.sys.Stdio.write_out("${text}\\n")?\n}\n`
  const dir = place({
    'package.blood': manifest('shop', '    entry: "shop.main"\n    caps: [.Stdio]\n'),
    'main.blood': `namespace shop\n\n${says('the first')}test "a, b: (c).d" { assert false }\n`,
    'tools/main.blood': `namespace shop.tools\n\n${says('the second')}test "a, b: (c).d" { assert true }\ntest "other" { assert false }\nprop "holds" (n: u64) { assert n == n }\npub fn bench_x(mut b: std.perf.Bencher) -> u64 { 1 }\npub fn bench_y(mut b: std.perf.Bencher) -> u64 { 1 }\n`
  })
  const run = (...args) => {
    const { stdout, stderr } = spawnSync(blood, args, { cwd: path.join(dir, 'tools'), encoding: 'utf8' })
    return stdout + stderr
  }
  assert.equal(run('run', 'shop.tools.main'), 'the second\n')
  assert.equal(run('run', '--release', 'shop.tools.main'), 'the second\n')
  assert.equal(run('run', 'main.blood'), 'the second\n')
  for (const more of [[], ['--release']]) assert.match(run('test', ...more, 'shop.tools.a, b: (c).d'), /picked=1 .*passed=1 failed=0/)
  assert.match(run('test', '--fuzz', '1s', 'shop.tools.holds'), /picked=1 .*passed=1 failed=0/)
  const measured = run('bench', 'shop.tools.bench_x')
  assert.match(measured, /shop\.tools\.bench_x/)
  assert.doesNotMatch(measured, /bench_y/)
}, noClang)

real('lints the way it was recorded', () => {
  const recorded = JSON.parse(fs.readFileSync(new URL('recorded/lint.json', import.meta.url), 'utf8'))
  // Whether a finding about a whole item has a span depends on the version, and the server does without it.
  const essence = f => [f.rule, f.def_name, f.site.kind, f.site.kind === 'whole' ? null : [f.span.file, f.span.byte_lo, f.span.byte_hi], /`[^`]*`/.exec(f.message)?.[0], f.fixable]
  for (const [rule, { source, findings }] of Object.entries(recorded)) {
    const dir = place({ 'package.blood': manifest('rec', '    entry: "rec.main"\n'), 'main.blood': source })
    const { stdout } = spawnSync(blood, ['lint', '--json', path.join(dir, 'main.blood')], { cwd: dir, encoding: 'utf8' })
    assert.deepEqual(JSON.parse(stdout).findings.map(essence), findings.map(essence), rule)
  }
})

real('what a fix writes compiles, and the error is worded as recorded', async () => {
  const recorded = Object.entries(JSON.parse(fs.readFileSync(new URL('recorded/fixes.json', import.meta.url), 'utf8')))
  const check = async files => {
    const { ok, stdout, stderr } = await run(blood, ['check'], place({ 'package.blood': manifest('rec'), ...files }), 60_000)
    return { ok, says: stdout + stderr }
  }
  for (const [name, { source, message, fixes }] of recorded) {
    const { says } = await check({ 'main.blood': source })
    assert.ok(says.includes(message.split('\n')[0]), `${name}: ${message}\n${says}`)
    for (const [title, { text, compiles }] of Object.entries(fixes)) if (!compiles) assert.equal((await check({ 'main.blood': text })).ok, false, `${title} in ${name}`)
  }
  // The others share a package, each in its own namespace.
  const most = Math.max(...recorded.map(([, { fixes }]) => Object.keys(fixes).length))
  for (let nth = 0; nth < most; nth++) {
    const good = recorded.map(([name, { fixes }]) => [name, Object.values(fixes)[nth]]).filter(([, fix]) => fix?.compiles)
    if (!good.length) continue
    const { ok, says } = await check(Object.fromEntries(good.map(([name, { text }]) => [`${name}.blood`, text])))
    assert.ok(ok, says)
  }
})

real('fixes a file, and says what it could not fix', async () => {
  const s = await open({ 'main.blood': 'namespace a\n\npub fn main() -> u64 {\n    provide { Arena } {\n        let unused = 3u64\n        1\n    }\n}\n', 'package.blood': manifest('a', '    entry: "a.main"\n') }, { blood })
  const fix = () => s.rpc.request('workspace/executeCommand', { command: 'blood.lintFix', arguments: [s.uri] })
  assert.deepEqual((await s.diagnostics(d => d.length > 1)).map(d => d.code).sort(), ['dead_provide_arena', 'unused_local'])
  assert.equal((await fix()).error, undefined)
  const text = fs.readFileSync(s.file, 'utf8')
  assert.doesNotMatch(text, /Arena/)
  s.seen.length = 0
  s.change(text)
  assert.deepEqual((await s.diagnostics(d => d.length > 0)).map(d => d.code), ['unused_local'])
  await fix()
  assert.equal((await s.until(m => m.method === 'window/showMessage')).message, '1 finding has no automatic fix.')
  assert.equal(fs.readFileSync(s.file, 'utf8'), text)
})

const NAMES = {
  'package.blood': manifest('p'),
  'parent.blood': 'namespace p\n\npub fn who(n: u64) -> u64 { n }\npub struct Whole { pub n: u64 }\npub const WHOSE: u64 = 1\npriv fn who_not() -> u64 { 1 }\npub trait Whose { fn go(x: Self) -> u8; }\n',
  'sibling.blood': 'namespace p.sib\n\npub fn who_else() -> u64 { 1 }\n',
  'child.blood': 'namespace p.b.kid\n\npub fn who_low() -> u64 { 1 }\npub const WHOLE: u64 = 1\npriv const WHO_HID: u64 = 1\n',
  'same.blood': 'namespace p.b\n\npriv fn who_near() -> u64 { 1 }\npriv struct Whom { n: u64 }\npriv fn Whom.far(w: Whom) -> u64 { w.n }\npub fn whom() -> Whom { Whom { n: 1 } }\npub fn r#return() -> u64 { 1 }\n',
  'a.blood': `namespace p.a

pub struct St { pub x: u64, priv y: u64, z: u64 }
pub struct Open { x: u64, y: u64 }
pub enum Way { A, B }
pub service Sv { fn hit() -> u64; }
pub layer Sv.One: Sv { fn hit() -> u64 { 1 } }
priv layer Sv.Two: Sv { fn hit() -> u64 { 2 } }
pub fn St.new() -> St { St { x: 1, y: 2, z: 3 } }
priv fn St.sec(s: St) -> u64 { s.y }
pub fn St.sum(s: St) -> u64 { s.x + s.y }
priv fn hid() -> u64 { 1 }
pub fn seen() -> u64 { 1 }
`,
}

real('every name offered can be written there', () => {
  const places = {
    '(m: Map<str, u64>)': ['let r = wh‸', 'let r = ‸', 'let r = "v $wh‸"', 'let r = m.‸'],
    '(who: u64, kid: u64)': ['let r = wh‸'],
    '(mut s: p.a.St)': ['let r = s.‸', 's.‸ = 3'],
    '(s: Whom)': ['let r = s.‸'],
    '()': ['let r: Wh‸ = 0', 'let r = p.a.‸', 'let r = p.a.St.‸', 'let r = p.a.Open { ‸ }', 'let r = p.a.St { ‸ }'],
    '() needs { ‸ }': ['let r = 0'],
  }
  let checked = 0
  for (const [head, bodies] of Object.entries(places)) for (const body of bodies) {
    const { ws, file, offset } = project({ ...NAMES, 'probe.blood': `namespace p.b\n\nfn probe${head} {\n    ${body}\n}\n` })
    ws.loadLibrary(skillDir(blood))
    const { items, from, to } = complete(ws, file, offset, true)
    // Keywords and namespaces are only the start of something.
    const code = items.filter(i => i.kind !== 14 && i.kind !== 9).map((item, n) => {
      const text = item.edit.replace(/\$\{\d+:(\w+)\}(?=[^()]*=>)/g, '$1').replace(/\$\{\d+:\w+\}|\$\d/g, '0')
      checked++
      return (file.text.slice(0, from) + text + file.text.slice(to)).slice('namespace p.b'.length).replace('fn probe', `fn probe_${n}`)
    })
    const dir = place({ ...NAMES, 'probe.blood': `namespace p.b\n\nfn probe${head.replace('‸', '')} {}\n${code.join('')}` })
    const { stdout, stderr } = spawnSync(blood, ['check', '--all-errors'], { cwd: dir, encoding: 'utf8' })
    // A name nobody knows or may use. That a call lacks its arguments' types is no fault of the name.
    const wrong = (stdout + stderr).split('\n').filter(l => /^\[load\]|rejected (unbound_name|sealed_|privacy_|dot_call|unknown_field)/.test(l))
    assert.deepEqual(wrong, [], `${body} in probe${head}`)
  }
  assert.ok(checked > 200, `${checked} names`)
})
