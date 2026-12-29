import assert from 'node:assert/strict'
import fs from 'node:fs'
import { test } from 'node:test'
import { codeActions } from '../actions.mjs'
import { applyEdits } from '../text.mjs'
import { project } from './helpers.mjs'

// Errors as `blood lsp` words them, with every fix we offer. real.test.mjs compiles the ones that say `compiles`.
const recorded = JSON.parse(fs.readFileSync(new URL('recorded/fixes.json', import.meta.url), 'utf8'))

for (const [name, { source, code, message, at: [s, e], fixes }] of Object.entries(recorded)) {
  test(`fixes ${name}: ${message.slice(0, 60)}`, () => {
    const { ws, file } = project(source)
    const got = codeActions(ws, file, s, e, [{ code, message, s, e, raw: {} }]).filter(a => a.diagnostic)
    assert.deepEqual(got.map(a => [a.title, !!a.preferred, applyEdits(source, a.edits)]), Object.entries(fixes).map(([title, f]) => [title, f.preferred, f.text]))
  })
}

test('only a fix that compiles is the preferred one', () => {
  // The right name, which then asks for a `needs`.
  const { nb3, ...rest } = recorded
  for (const [name, { fixes }] of Object.entries(rest)) for (const [title, f] of Object.entries(fixes)) assert.ok(f.compiles || !f.preferred, `${title} in ${name}`)
})
