// Compares what the server believes about the toolchain with a real one. Runs only on request:
//   BLOOD_REAL=~/.blood/bin/blood node --test server/test/real.test.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { test } from 'node:test'
import { open, place } from './session.mjs'

const blood = process.env.BLOOD_REAL
if (!blood) console.log('BLOOD_REAL is not set: nothing here was compared with a real toolchain')
const real = (name, run) => test(name, { skip: !blood }, run)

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
})
