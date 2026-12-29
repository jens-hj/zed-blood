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
    const capture = /^ {4}capture: (?:\d+ - )?([\w-]+), start: \((\d+), \d+\).*?(?:text: `(.*)`)?$/.exec(line)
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

/** The run buttons of a file as Zed shows them: one a row, and of several matches the last. */
function buttons(source) {
  const tags = [...fs.readFileSync(path.join(languages, 'runnables.scm'), 'utf8').matchAll(/\(#set! tag ([\w-]+)\)/g)].map(m => m[1])
  const rows = {}
  for (const { pattern, names, rows: at } of matches('runnables.scm', source)) rows[at.run] = [tags[pattern], names.blood_ns, names.blood_test ?? names.blood_bench].filter(Boolean)
  return rows
}

test('a run button names the item it stands beside', { skip }, () => {
  assert.deepEqual(buttons(`namespace shop

pub fn main() {}
test "adds" {}

namespace shop.tools
fn main() {}
test "a, b: (c).d" {}
prop "holds" (n: u64) {}
pub fn bench_x(mut b: std.perf.Bencher) -> u64 { 1 }
fn helper() {}
`), {
    2: ['blood-main', 'shop'],
    3: ['blood-test', 'shop', 'adds'],
    6: ['blood-main', 'shop.tools'],
    7: ['blood-test', 'shop.tools', 'a, b: (c).d'],
    8: ['blood-prop', 'shop.tools', 'holds'],
    9: ['blood-bench', 'shop.tools', 'bench_x']
  })
})

test('a file without a namespace runs by its name', { skip }, () => {
  assert.deepEqual(buttons('fn main() {}\ntest "adds" {}\nprop "holds" (n: u64) {}\npub fn bench_x(mut b: std.perf.Bencher) -> u64 { 1 }\n'), {
    0: ['blood-script'],
    1: ['blood-test-file'],
    2: ['blood-test-file'],
    3: ['blood-bench-file']
  })
})

test('only plain text gets into a shell command', { skip }, () => {
  const titles = ['$(touch x)', '`touch x`', 'a\\"b', 'a \\$HOME', 'two\nlines', 'a \u201d; touch x; \u201c']
  assert.deepEqual(buttons(`namespace shop\n${titles.map(t => `test "${t}" {}\nprop "${t}" (n: u64) {}\n`).join('')}`),
    Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 13, 14].map(row => [row, ['blood-test-file']])))
  // The grammar allows a comment inside a namespace's name.
  assert.deepEqual(buttons('namespace shop // $(touch x)\n  .tools\nfn main() {}\ntest "adds" {}\nprop "holds" (n: u64) {}\npub fn bench_x(mut b: std.perf.Bencher) -> u64 { 1 }\n'), {
    2: ['blood-script'],
    3: ['blood-test-file'],
    4: ['blood-test-file'],
    5: ['blood-bench-file']
  })
  assert.deepEqual(buttons('namespace shop.r#type\nfn main() {}\n'), { 1: ['blood-main', 'shop.r#type'] })
})

test('names of numbers and booleans show their value while debugging', { skip }, () => {
  const source = `namespace a

fn total(items: Vec<Item>, scale: u64, label: str) -> u64 {
    let sum: u64 = 0
    let title: str = "x"
    let shop = Shop { items }
    let kind = .Big { by: 5 }
    let text = "x \${scale}"
    for item in items {
        let cost = item.price * scale
        if cost > limit { continue }
        sum += cost
    }
    let ready = true
    while ready { ready = false; label = "y"; label = other }
    let first = ns[i]
    maybe ?? 0
    kind is .Small
    label == "x"
    kind == .Small
    left == 3
    give(move shop, !done, label, sum)
}
`
  const found = {}
  let scopes = 0
  for (const { names, rows } of matches('debugger.scm', source)) {
    if ('debug-scope' in names) scopes++
    else (found[rows['debug-variable']] ??= new Set()).add(names['debug-variable'])
  }
  assert.deepEqual(Object.fromEntries(Object.entries(found).map(([row, names]) => [row, [...names].sort().join(' ')])), {
    2: 'scale', 3: 'sum', 9: 'cost scale', 10: 'cost limit', 11: 'cost sum', 13: 'ready', 14: 'ready', 15: 'first i', 20: 'left', 21: 'done'
  })
  assert.ok(scopes > 3)
})
