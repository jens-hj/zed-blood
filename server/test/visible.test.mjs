import assert from 'node:assert/strict'
import { test } from 'node:test'
import { complete } from '../complete.mjs'
import { project } from './helpers.mjs'

const A = `namespace p.a

priv fn hid() -> u64 { 1 }
priv struct Hs { n: u64 }
priv const HK: u64 = 3
priv service Hv { fn hit() -> u64; }
pub struct St { pub x: u64, priv y: u64, z: u64 }
pub struct Open { x: u64 }
pub fn St.new() -> St { St { x: 1, y: 2, z: 3 } }
priv fn St.sec(s: St) -> u64 { s.y }
priv layer Hv.One: Hv { fn hit() -> u64 { 1 } }
`

/** What `body` offers at `‸` in the file `at`, whose first line is its namespace. */
function offered(at, ns, body) {
  const files = { 'workspace.blood': 'Workspace { members: ["p", "q"] }\n', 'p/package.blood': 'Package { name: "p" }\n', 'q/package.blood': 'Package { name: "q" }\n', 'p/a.blood': A }
  const code = `fn probe(s: p.a.St) {\n    ${body}\n}\n`
  files[at] = at in files ? `${A}\n${code}` : `namespace ${ns}\n\n${code}`
  const { ws, file, offset } = project(files)
  return complete(ws, file, offset, true).items.map(i => i.label)
}
const SAME_FILE = ['p/a.blood', 'p.a']
const SAME_NS = ['p/b.blood', 'p.a']
const CHILD = ['p/b.blood', 'p.a.kid']
const PARENT = ['p/b.blood', 'p']
const OTHER_PKG = ['q/b.blood', 'q']
const SAME_NS_OTHER_PKG = ['q/b.blood', 'p.a']

const check = (rows, body, label) => {
  for (const [where, want] of rows) assert.equal(offered(...where, body).includes(label), want, `${label} for ${body} in ${where.join(' ')}`)
}

test('a private function, type or constant is known in its namespace and package', () => {
  const rows = [[SAME_FILE, true], [SAME_NS, true], [CHILD, false], [PARENT, false], [OTHER_PKG, false], [SAME_NS_OTHER_PKG, false]]
  check(rows, 'hi‸', 'hid')
  check(rows, 'let x: H‸', 'Hs')
  check(rows, 'HK‸', 'HK')
})

test('in another file only the bare name of a private item counts', () => {
  const rows = [[SAME_FILE, true], [SAME_NS, false], [CHILD, false], [OTHER_PKG, false]]
  check(rows, 'p.a.‸', 'hid')
  check(rows, 'p.a.‸', 'Hs')
  check([[SAME_NS, true], [CHILD, true], [OTHER_PKG, true]], 'p.a.‸', 'St')
})

test('a private function of a type stays in its file', () => {
  const rows = [[SAME_FILE, true], [SAME_NS, false], [CHILD, false], [OTHER_PKG, false]]
  check(rows, 's.‸', 'sec')
  check(rows, 'p.a.St.‸', 'sec')
  check([[SAME_FILE, true], [SAME_NS, false]], 'provide { ‸ } {}', 'Hv.One')
})

test('a private field is read in its package', () => {
  const rows = [[SAME_FILE, true], [SAME_NS, true], [CHILD, true], [PARENT, true], [OTHER_PKG, false], [SAME_NS_OTHER_PKG, false]]
  check(rows, 's.‸', 'y')
  check(rows.map(([w]) => [w, true]), 's.‸', 'z')
})

test('a private field is written in its namespace and package, and seals the whole literal', () => {
  const rows = [[SAME_FILE, true], [SAME_NS, true], [CHILD, false], [PARENT, false], [OTHER_PKG, false], [SAME_NS_OTHER_PKG, false]]
  check(rows, 's.‸ = 3', 'y')
  check(rows, 's.‸ += 3', 'y')
  check([[CHILD, true]], 's.‸ == 3', 'y')
  check(rows, 'let t = p.a.St { ‸ }', 'y')
  check(rows, 'let t = p.a.St { ‸ }', 'x')
  check(rows, 'let p.a.St { ‸ } = s', 'x')
  check(rows.map(([w]) => [w, true]), 'let t = p.a.Open { ‸ }', 'x')
})

test('nothing private of the library is offered', () => {
  const { ws, file, offset } = project('namespace app\nfn f(m: Map<str, u64>) {\n    m.‸\n}\n')
  const items = complete(ws, file, offset, true).items.sort((a, b) => (a.sortText < b.sortText ? -1 : 1))
  assert.equal(items[0].kind, 2, `a method first, not ${items[0].label}`)
  assert.ok(!items.some(i => i.label === 'slots'))
})
