// Compares what the server believes about the toolchain with a real one. Runs only on request:
//   BLOOD_REAL=~/.blood/bin/blood node --test server/test/real.test.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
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
