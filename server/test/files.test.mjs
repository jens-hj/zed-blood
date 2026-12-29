// Files nobody has open: little is kept of them, and what is read again fits what is known.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import v8 from 'node:v8'
import vm from 'node:vm'
import { Workspace } from '../workspace.mjs'
import { open, place, sleep } from './session.mjs'

v8.setFlagsFromString('--expose-gc')
const gc = vm.runInNewContext('gc')

test('a closed file that changed behind our back is read again', async () => {
  const lib = 'namespace app\n\npub fn helper() -> u64 { 1 }\npub fn other() -> u64 { helper() }\n'
  const s = await open({ 'main.blood': 'namespace app\n\npub fn main() -> u64 { helper() }\n', 'package.blood': 'Package { name: "app" }\n', 'lib.blood': lib })
  const places = async () => ((await s.ask('textDocument/references', 2, 25)) ?? []).map(l => `${path.basename(l.uri)}:${l.range.start.line}:${l.range.start.character}`).sort()
  assert.deepEqual(await places(), ['lib.blood:2:7', 'lib.blood:3:24', 'main.blood:2:23'])
  fs.writeFileSync(s.at('lib.blood'), lib.replace('pub fn', '/// It helps.\npub fn').replace('pub fn other() -> u64 {', 'pub fn renamed() -> u64 { 1 +'))
  // Nobody says so. We look again after a while.
  await sleep(1100)
  assert.deepEqual(await places(), ['lib.blood:3:7', 'lib.blood:4:30', 'main.blood:2:23'])
  const labels = (await s.ask('textDocument/completion', 2, 23)).items.map(i => i.label)
  assert.ok(labels.includes('renamed') && !labels.includes('other'))
  fs.rmSync(s.at('lib.blood'))
  await sleep(1100)
  await places()
  assert.deepEqual(await places(), [])
})

test('declarations do not keep the text they came from', async () => {
  const size = 100_000
  const dir = place(Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`f${i}.blood`, `namespace app.number${i}\n\n/// Something worth a sentence of its own.\n@derive(sql.Table)\npub struct AnythingButShort${i} { pub identifier_of_it: u64, other_things: std.Vec<std.text.LongTypeName> }\nfn takes_quite_a_lot(argument_number_one: std.text.LongTypeName) fails { SomethingWentWrong } {}\n// ${'x'.repeat(size)}\n`])))
  const ws = new Workspace()
  const used = () => (gc(), (m => m.heapUsed + m.external)(process.memoryUsage()))
  const before = used()
  await ws.load([dir])
  for (const f of ws.files.values()) assert.ok(f.text.length > size)
  const kept = used() - before
  // The last 32 files looked at stay at hand.
  assert.ok(kept < 100 * size, `${Math.round(kept / 1e6)} MB`)
  assert.equal(ws.tables().byQ.get('app.number7.AnythingButShort7').doc, 'Something worth a sentence of its own.')
})
