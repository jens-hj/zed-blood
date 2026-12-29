// The Tree-sitter queries, run by the `tree-sitter` program over real code. Skipped where there is none.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { here } from './helpers.mjs'
import { place } from './session.mjs'

const languages = path.join(here, '../../languages/blood')
const skip = spawnSync('tree-sitter', ['--version']).status !== 0 && 'no tree-sitter on PATH'

/** What a query finds, in the order Zed sees it: `{pattern, row, names: {capture: text}}` per match. */
function matches(query, source) {
  const file = path.join(place({ 'main.blood': source }), 'main.blood')
  const out = execFileSync('tree-sitter', ['query', path.join(languages, query), file], { cwd: path.join(here, '../../grammar'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const found = []
  for (const line of out.split('\n')) {
    const pattern = /^ {2}pattern: (\d+)/.exec(line)
    if (pattern) found.push({ pattern: +pattern[1], names: {}, rows: {} })
    const capture = /^ {4}capture: \d+ - ([\w-]+), start: \((\d+), \d+\).*?(?:text: `(.*)`)?$/.exec(line)
    if (capture) {
      found.at(-1).names[capture[1]] = capture[3]
      found.at(-1).rows[capture[1]] = +capture[2]
    }
  }
  return found
}

test('every query fits the grammar', { skip }, () => {
  for (const name of fs.readdirSync(languages)) if (name.endsWith('.scm')) matches(name, 'namespace a\nfn main() {}\n')
})

test('the outline shows a namespace as one name', { skip }, () => {
  const items = matches('outline.scm', 'namespace shop.tools\n\npub fn main() {}\n')
  assert.deepEqual(items.map(i => i.names.name), ['shop.tools', 'main'])
})
