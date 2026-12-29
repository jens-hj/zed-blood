import assert from 'node:assert/strict'
import { test } from 'node:test'
import { complete, signatureHelp } from '../complete.mjs'
import { project, SHOP } from './helpers.mjs'

const labels = (source, snippets = true) => {
  const { ws, file, offset } = project(source)
  return complete(ws, file, offset, snippets).items
}
const inBody = body => labels(`${SHOP}\nfn probe(v: Vec<Line>, line: Line) {\n    ${body}\n}\n`)
const names = items => items.map(i => i.label)
const has = (items, ...want) => want.forEach(w => assert.ok(names(items).includes(w), `${w} in ${names(items).slice(0, 30)}`))

test('fields and methods of a value', () => {
  const items = inBody('line.‸')
  has(items, 'sku', 'qty', 'total')
  assert.ok(!names(items).includes('push'))
})
test('functions of a type that do not take it are no methods', () => {
  const items = labels(`${SHOP}\nfn Line.parse(text: str) -> Line { load(1) }\nfn f(line: Line) { line.‸ }`)
  assert.ok(!names(items).includes('parse'))
})
test('methods of a generic container', () => has(inBody('v.‸'), 'push', 'len', 'get_view'))
test('through a call chain', () => has(inBody('v[0].‸'), 'sku', 'total'))
test('a call inserts placeholders and argument modes', () => {
  assert.equal(inBody('v.pu‸').find(i => i.label === 'push').edit, 'push(move ${1:x})')
})
test('an existing argument list is kept', () => assert.equal(inBody('v.pu‸(line)').find(i => i.label === 'push').edit, 'push'))
test('variants of the expected enum', () => {
  const items = labels(`${SHOP}\nfn f(s: Status) -> bool { s == .‸ }`)
  assert.deepEqual(names(items), ['Open', 'Paid', 'Refunded'])
})
test('patterns in a match', () => {
  const items = labels(`${SHOP}\nfn f(s: Status) {\n    match s {\n        .‸\n    }\n}`)
  assert.equal(items.find(i => i.label === 'Refunded').edit, 'Refunded { ${1:at}, ${2:reason} } => $0')
})
test('fields left in a literal', () => assert.deepEqual(names(inBody('let l = Line { sku: "a", ‸ }')), ['qty']))
test('a function body is no struct literal, whatever type it returns', () => {
  for (const head of ['-> Line', '-> shop.Line', '-> Vec<Line>', '-> Line fails { TooMany }', '-> Line fails TooMany', '-> Line needs { std.sys.Stdio }']) {
    const items = labels(`${SHOP}\nfn probe(q: u64) ${head} {\n    ‸\n}\n`)
    has(items, 'q', 'let', 'load')
    assert.ok(!names(items).includes('sku'), head)
  }
  has(labels(`${SHOP}\nfn probe(q: u64) -> Line {\n    Line { ‸ }\n}\n`), 'sku')
  has(labels(`${SHOP}\nfn probe() -> str { "\${Line { ‸ }}" }\n`), 'sku')
})
test('names inside a string hole', () => has(inBody('let s = "n: ${li‸}"'), 'line'))
test('a path or a call after `$` gets braces, a plain name stays plain', () => {
  const at = text => {
    const { ws, file, offset } = project({ 'sub.blood': 'namespace app.sub\npub const LIMIT: u64 = 3\npub fn limit_of(n: u64) -> u64 { n }\n', 'main.blood': `namespace app\nfn f(line: str) -> str { ${text} }\n` })
    const r = complete(ws, file, offset, true)
    return Object.fromEntries(r.items.map(i => [i.label, file.text.slice(0, r.from).split('{ ').at(-1) + i.edit + file.text.slice(r.to).split(' }')[0]]))
  }
  assert.equal(at('"v $LIM‸"')['sub.LIMIT'], '"v ${sub.LIMIT}"')
  assert.equal(at('"v $lim‸ it"')['sub.limit_of'], '"v ${sub.limit_of(${1:n})} it"')
  assert.equal(at('"v ${LIM‸}"')['sub.LIMIT'], '"v ${sub.LIMIT}"')
  assert.equal(at('"$li‸ $line"').line, '"$line $line"')
  assert.equal(at('"${line.} $li‸"').line, '"${line.} $line"', 'the hole before it is another expression')
  assert.equal(at('"$le‸"').let, undefined)
})
test('nothing inside plain text or comments', () => {
  assert.equal(inBody('let s = "li‸"').length, 0)
  assert.equal(inBody('// li‸').length, 0)
})
test('types after a colon', () => {
  const items = inBody('let x: Li‸')
  has(items, 'Line')
  assert.ok(!names(items).includes('let'))
})
test('names from other namespaces come fully qualified', () => {
  const items = labels({ 'a.blood': 'namespace util.money\n\npub fn round_up(n: u64) -> u64 { n }\n', 'b.blood': 'namespace app\n\nfn f() {\n    roun‸\n}\n' })
  has(items, 'util.money.round_up')
})
test('private names stay private', () => {
  const items = labels({ 'a.blood': 'namespace util\n\npriv fn hidden() {}\n', 'b.blood': 'namespace app\n\nfn f() {\n    hidd‸\n}\n' })
  assert.ok(!names(items).some(n => n.includes('hidden')))
})
test('services after needs, layers after provide', () => {
  has(labels(`${SHOP}\nfn f() needs { ‸ } {}`), 'std.sys.Stdio')
  has(inBody('provide { ‸ } {}'), 'std.sys.Stdio.Null')
})
test('manifest fields', () => {
  const items = labels({ 'package.blood': 'Package {\n    name: "a"\n    ‸\n}\n' })
  has(items, 'deps', 'entry')
  assert.ok(!names(items).includes('name'))
})
test('plain text when the editor has no snippets', () => {
  const items = labels(`${SHOP}\nfn f(v: Vec<u64>) { v.pu‸ }`, false)
  assert.equal(items.find(i => i.label === 'push').edit, 'push')
})

test('signature help follows the argument', () => {
  const at = body => {
    const { ws, file, offset } = project(`${SHOP}\nfn add(a: u64, b: str) -> u64 { a }\nfn f(line: Line) {\n    ${body}\n}`)
    const r = signatureHelp(ws, file, offset)
    return r && [r.signatures[0].label, r.activeParameter]
  }
  assert.deepEqual(at('add(‸'), ['shop.add(a: u64, b: str) -> u64', 0])
  assert.deepEqual(at('add(1, ‸)'), ['shop.add(a: u64, b: str) -> u64', 1])
  assert.deepEqual(at('add(b: "‸")'), ['shop.add(a: u64, b: str) -> u64', 1])
  assert.deepEqual(at('line.total(‸)'), ['shop.Line.total(price: u64) -> u64', 0])
  assert.equal(at('let x = ‸1'), null)
})
