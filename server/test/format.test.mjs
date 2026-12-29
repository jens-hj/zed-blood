import assert from 'node:assert/strict'
import { test } from 'node:test'
import { format } from '../format.mjs'
import { applyEdits, lineEdits } from '../text.mjs'

const check = (name, before, after) => test(name, () => {
  assert.equal(format(before), after)
  assert.equal(format(after), after)
})

check('indents by bracket depth', 'fn f() {\nif a {\n      b()\n }\n}\n', 'fn f() {\n    if a {\n        b()\n    }\n}\n')
check('drops trailing space, extra blank lines and ends with a newline', '\n\nfn f() {}  \n\n\n\n\nfn g() {}', 'fn f() {}\n\n\nfn g() {}\n')
check('turns tabs into spaces', 'fn f() {\n\ta()\n\t\t.b()\n}\n', 'fn f() {\n    a()\n        .b()\n}\n')
check('keeps text inside strings', 'fn f() {\nlet a = """\n  x   \n      y\n  """\nlet b = "one\n   two  \n"\n}\n', 'fn f() {\n    let a = """\n  x   \n      y\n  """\n    let b = "one\n   two  \n"\n}\n')
check('moves continuation lines with their statement', 'fn f() {\nlet a = b\n    .c()\n    + d\n}\n', 'fn f() {\n    let a = b\n        .c()\n        + d\n}\n')
check('a body after a wrapped header', 'fn f(\n    a: u64,\n) -> u64\n    needs { S } {\n  a\n}\n', 'fn f(\n    a: u64,\n) -> u64\n    needs { S } {\n    a\n}\n')
check('closures passed to calls', 'fn f() {\n    v.row("a", Box {\n    w: 1,\n    }) { mut v =>\n    v.text("b")\n    }\n}\n', 'fn f() {\n    v.row("a", Box {\n        w: 1,\n    }) { mut v =>\n        v.text("b")\n    }\n}\n')
check('match arms that start with a dot', 'fn f() {\n    match s {\n    .Open => 1\n    .Paid(at) => {\n    at\n    }\n    }\n}\n', 'fn f() {\n    match s {\n        .Open => 1\n        .Paid(at) => {\n            at\n        }\n    }\n}\n')

check('a closer left of where its line was', '        g(a,\n  )\n', 'g(a,\n)\n')
test('refuses unbalanced code', () => assert.equal(format('fn f( {\n'), null))
test('an empty file stays empty', () => assert.equal(format(''), ''))

test('line edits add up to the formatted text', () => {
  for (const before of ['fn f() {\na()\n}', 'fn f() {\n    a()\n}\n\n\n', '\n\nfn f() {}\n\n\n\n\nfn g() {\n  b()  \n\n}', 'fn f() {}', '   ', 'fn f() {\n    a()\n   \n\n\n\n    b()\n}\n']) {
    const after = format(before)
    assert.equal(applyEdits(before, lineEdits(before, after)), after, JSON.stringify(before))
  }
})
test('line edits touch only what changed', () => {
  assert.deepEqual(lineEdits('a\n b\nc\n', 'a\nb\nc\n'), [[2, 5, 'b\n']])
})
