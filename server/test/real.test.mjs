// Compares what the server believes about the toolchain with a real one. Runs only on request:
//   BLOOD_REAL=~/.blood/bin/blood node --test server/test/real.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { open } from './session.mjs'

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
