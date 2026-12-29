import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as nav from '../navigate.mjs'
import { symbolAt } from '../resolve.mjs'
import { applyEdits } from '../text.mjs'
import { project } from './helpers.mjs'

/** The files after a rename, or why it was refused. */
async function renamed(files, to) {
  const { ws, file, offset } = project(files)
  const sym = symbolAt(ws, file, offset)
  const { edits, error } = await nav.rename(ws, file, sym, to, await nav.references(ws, file, sym))
  return error ?? Object.fromEntries([...edits].map(([p, e]) => [p.slice(3), applyEdits(ws.files.get(p).text, e)]))
}

const taken = (what, source, to, line) => test(`refuses ${what}`, async () =>
  assert.equal(await renamed(`namespace rn\n\n${source}\n`, to), `\`${to}\` already exists here (main.blood:${line})`))
const free = (what, source, to) => test(`allows ${what}`, async () => {
  const [before, name, after] = /^([^]*?)(\w*‸\w*)([^]*)$/.exec(source).slice(1)
  const old = name.replace('‸', '')
  const out = (await renamed(`namespace rn\n\n${source}\n`, to))['main.blood']
  assert.equal(out, `namespace rn\n\n${`${before}${old}${after}`.replaceAll(new RegExp(`(?<!\\.Some\\()\\b${old}\\b`, 'g'), to)}\n`)
})

taken('a local that would be caught by a later one', 'fn f() -> u64 {\n    let to‸tal = 10u64\n    let extra = 5u64\n    total + extra\n}', 'extra', 6)
taken('a local that would catch an earlier one', 'fn f() -> u64 {\n    let total = 10u64\n    let ex‸tra = 5u64\n    total + extra\n}', 'total', 6)
free('the same name in another block', 'fn f() -> u64 {\n    if true { let a = 1u64\n        a } else { let b‸ = 2u64\n        b }\n}', 'a')
taken('a function that exists', 'fn area() -> u64 { 1 }\nfn hel‸per() -> u64 { 2 }', 'area', 3)
taken('a local that would hide a function', 'fn helper() -> u64 { 2 }\nfn f(n: u64) -> u64 { let ar‸ea = n\n    helper() + area }', 'helper', 5)
taken('a function that a parameter would hide', 'fn hel‸per() -> u64 { 2 }\nfn f(area: u64) -> u64 { helper() + area }', 'area', 4)
free('a function beside an unrelated parameter', 'fn hel‸per() -> u64 { 2 }\nfn f(area: u64) -> u64 { area }', 'area')
taken('a field that exists', 'struct S { a‸: u64, b: u64 }\nfn f(s: S) -> u64 { s.a + s.b }', 'b', 3)
free('a field beside a local', 'struct S { a‸: u64 }\nfn f(s: S, b: u64) -> u64 { s.a + b }', 'b')
taken('a variant that exists', 'enum E { A‸, B }\nfn f() -> E { .A }', 'B', 3)
taken('a variant with the name of a function of its enum', 'enum E { A‸, B }\nfn E.make() -> E { .A }', 'make', 4)
taken('a parameter that exists, used or not', 'fn f(a‸: u64, b: u64) -> u64 { b }', 'b', 3)
taken('a parameter that a closure would hide', 'fn f(a‸: u64) -> u64 { let g = { b => a + b }\n    g(1) }', 'b', 3)
taken('a name inside a string', 'fn f(a‸: u64, n: u64) -> str { let b = n\n    "$a $b" }', 'b', 4)
taken('a type of the prelude that is in use', 'struct Li‸ne { n: u64 }\nfn f(x: Vec<Line>) -> u64 { x.len() }', 'Vec', 4)
free('an enum with the name of its variant', 'enum Ki‸nd { Leaf, Node }\nfn f() -> Kind { .Leaf }\nfn g() -> Kind { Kind.Leaf }', 'Leaf')

test('a name in another file counts', async () => {
  const files = { 'a.blood': 'namespace rn\nfn hel‸per() -> u64 { 2 }\n', 'b.blood': 'namespace rn\nfn g() -> u64 { std_total() + total }\n' }
  assert.equal(await renamed(files, 'total'), '`total` already exists here (b.blood:2)')
  assert.equal(typeof await renamed(files, 'amount'), 'object')
})

test('a local used in a literal under its own name', async () => {
  const source = 'namespace rn\nstruct Line { id: u64 }\nfn f(i‸d: u64) -> Line { Line { id } }\n'
  assert.equal((await renamed(source, 'number'))['main.blood'], 'namespace rn\nstruct Line { id: u64 }\nfn f(number: u64) -> Line { Line { id: number } }\n')
  const field = 'namespace rn\nstruct Line { i‸d: u64 }\nfn f(id: u64) -> Line { Line { id } }\n'
  assert.equal((await renamed(field, 'number'))['main.blood'], 'namespace rn\nstruct Line { number: u64 }\nfn f(id: u64) -> Line { Line { number: id } }\n')
})

test('calls elsewhere that name a parameter', async () => {
  const out = await renamed({ 'a.blood': 'namespace rn\npub fn go(co‸unt: u64) -> u64 { count }\n', 'b.blood': 'namespace other\nfn g(count: u64) -> u64 { rn.go(count: count) }\n' }, 'n')
  assert.deepEqual(out, { 'a.blood': 'namespace rn\npub fn go(n: u64) -> u64 { n }\n', 'b.blood': 'namespace other\nfn g(count: u64) -> u64 { rn.go(n: count) }\n' })
})

test('names nobody can place stand in the way only where they could be meant', async () => {
  const out = await renamed('namespace rn\nfn go(co‸unt: u64) -> u64 { count }\nfn g() { other(count: 1); let s = Strange { count: 2 }; count }\n', 'n')
  assert.equal(out['main.blood'], 'namespace rn\nfn go(n: u64) -> u64 { n }\nfn g() { other(count: 1); let s = Strange { count: 2 }; count }\n')
})

test('`main` keeps its name', async () => {
  assert.equal(await renamed('namespace app\nfn mai‸n() {}\n', 'start'), '`main` is what `blood run` starts and cannot have another name')
  assert.equal(typeof await renamed('namespace app\nfn mai‸n(n: u64) {}\n', 'start'), 'object')
})

test('a manifest that starts the function follows', async () => {
  const files = { 'package.blood': 'Package {\n    name: "app"\n    entry: "app.root"\n}\n', 'main.blood': 'namespace app\nfn ro‸ot() {}\n' }
  assert.deepEqual(await renamed(files, 'start'), { 'package.blood': 'Package {\n    name: "app"\n    entry: "app.start"\n}\n', 'main.blood': 'namespace app\nfn start() {}\n' })
})

const CARRIED = `namespace rn
trait Area { fn area(x: Self) -> u64; fn sides(x: Self) -> u64; }
struct Sq { s: u64 }
struct Dot {}
impl Area for Sq { fn area(x: Sq) -> u64 { x.s } fn sides(x: Sq) -> u64 { 4 } }
impl rn.Area for Dot { fn area(x: Dot) -> u64 { 0 } fn sides(x: Dot) -> u64 { 0 } }
service Log { fn say(t: str); }
layer Quiet: Log needs { std.sys.Stdio } { fn say(t: str) {} }
fn f(s: Sq) -> u64 needs { Log } { Log.say("area"); s.area() + Sq.area(s) }
`
test('an operation keeps the name of those that carry it out, wherever the rename begins', async () => {
  const want = CARRIED.replaceAll(/(fn |\.)area\b/g, '$1size')
  for (const at of ['trait Area { fn ar', 'impl Area for Sq { fn ar', 'for Dot { fn ar', 's.ar']) {
    assert.equal((await renamed(CARRIED.replace(at, `${at}‸`), 'size'))['main.blood'], want, at)
  }
  assert.equal((await renamed(CARRIED.replace('Log { fn sa', 'Log { fn sa‸'), 'tell'))['main.blood'], CARRIED.replaceAll(/(fn |\.)say\b/g, '$1tell'))
  assert.match(await renamed(CARRIED.replace('for Dot { fn ar', 'for Dot { fn ar‸'), 'sides'), /already exists here/)
})

test('what the library or something unknown asks for keeps its name', async () => {
  const text = trait => `namespace rn\nstruct Sq { s: u64 }\nimpl ${trait} for Sq { fn cl‸one(x: Sq) -> Sq { x } }\n`
  assert.equal(await renamed(text('Clone'), 'copy'), '`clone` belongs to the standard library')
  assert.equal(await renamed(text('far.Copies'), 'copy'), 'Cannot rename safely: `clone` belongs to `far.Copies`, which is not indexed')
})

const TWO = 'namespace rn\nenum Sig { Int, Term }\nenum Val { In‸t, Str { n: u64 } }\nfn open(s: Vec<Sig>, one: [Sig]) {}\nfn get(n: u64) -> Option<Val> { .None }\n'
test('a variant in a list or in the pattern of a let is that of the type asked for', async () => {
  const uses = 'fn f() {\n    open([.Term, .Int], one: [.Int])\n    let .Some(.Int) = get(1) else { return }\n    let v: Vec<Val> = [.Str { n: 1 }, .Int]\n}\n'
  const want = `${TWO}${uses}`.replace('In‸t', 'Num').replace('.Some(.Int)', '.Some(.Num)').replace('}, .Int]', '}, .Num]')
  assert.equal((await renamed(TWO + uses, 'Num'))['main.blood'], want)
})
test('a variant that only its name speaks for is not renamed on a guess', async () => {
  const text = `${TWO.replace('Int, Term', 'Term')}fn f() { far(.Int) }\n`
  assert.match(await renamed(text, 'Num'), /^Cannot rename safely: `Int` at main.blood:6 may or may not/)
  const { ws, file, offset } = project(text)
  assert.equal(nav.shown(nav.referencesIn(ws, file, symbolAt(ws, file, offset))).length, 2)
})
