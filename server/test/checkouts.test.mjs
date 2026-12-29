import assert from 'node:assert/strict'
import { test } from 'node:test'
import { rootOf } from '../checkouts.mjs'

const PACKAGE = 'Package { name: "p" }'
const workspace = (...members) => `/// The members.\nWorkspace {\n    members: [${members.map(m => `"${m}"`).join(', ')}]\n}\n`

/** The checkout of `file` among `files`, a map of path to text. */
const root = (file, files) => {
  const { root, kind } = rootOf(file, p => files[p] ?? null)
  return `${kind} ${root}`
}

test('a file belongs to the checkout the compiler would load it in', () => {
  const one = { '/w/workspace.blood': workspace('app', './lib/', 'apps/*', 'pkg/**'), ...Object.fromEntries(['app', 'lib', 'apps/x', 'apps/x/y', 'pkg/a/b', 'pkg/.c', 'other'].map(d => [`/w/${d}/package.blood`, PACKAGE])) }
  assert.equal(root('/w/app/src/main.blood', one), 'workspace /w')
  assert.equal(root('/w/lib/main.blood', one), 'workspace /w')
  assert.equal(root('/w/apps/x/main.blood', one), 'workspace /w')
  assert.equal(root('/w/apps/x/y/main.blood', one), 'package /w/apps/x/y')
  assert.equal(root('/w/pkg/a/b/main.blood', one), 'workspace /w')
  assert.equal(root('/w/pkg/.c/main.blood', one), 'package /w/pkg/.c')
  assert.equal(root('/w/other/main.blood', one), 'package /w/other')
  assert.equal(root('/w/tools/main.blood', one), 'workspace /w')
})

test('the nearest manifest counts', () => {
  const nested = { '/a/package.blood': PACKAGE, '/a/b/package.blood': PACKAGE, '/w/workspace.blood': workspace('**'), '/w/v/workspace.blood': workspace('*'), '/w/v/p/package.blood': PACKAGE }
  assert.equal(root('/a/b/c/x.blood', nested), 'package /a/b')
  assert.equal(root('/a/x.blood', nested), 'package /a')
  assert.equal(root('/w/v/p/x.blood', nested), 'workspace /w/v')
  assert.equal(root('/w/workspace.blood', nested), 'workspace /w')
})

test('a module called workspace.blood is no manifest, and a file without one stands alone', () => {
  assert.equal(root('/a/x/y.blood', { '/a/package.blood': PACKAGE, '/a/x/workspace.blood': 'namespace a.workspace\n' }), 'package /a')
  assert.equal(root('/tmp/x.blood', {}), 'loose /tmp')
})
