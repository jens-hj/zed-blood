import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import { Checkouts, rootOf } from '../checkouts.mjs'
import { open, place, sleep, stub } from './session.mjs'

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

const pkg = (name, more = '') => `Package {\n    name: "${name}"\n${more}}\n`
/** The same namespace in two programs, each with a name of its own. */
const TWINS = Object.fromEntries(['a', 'b'].flatMap(d => [
  [`${d}/package.blood`, pkg('app')],
  [`${d}/main.blood`, 'namespace app\n\npub fn main() -> u64 { helper() }\n'],
  [`${d}/help.blood`, `namespace app\n\npub fn helper() -> u64 { only_${d}() }\npub fn only_${d}() -> u64 { 1 }\n`],
]))
const LIBRARY = {
  'w/workspace.blood': workspace('app', 'lib'),
  'w/app/package.blood': pkg('app', '    deps: [Dep { name: "mylib" }]\n'),
  'w/app/main.blood': 'namespace app\n\npub fn main() {\n    mylib.\n}\n',
  'w/lib/package.blood': pkg('mylib'),
  'w/lib/lib.blood': 'namespace mylib\n\npub fn greet() {}\n',
}

/** What a program made of `files` consists of, seen from its root or from `file`. */
async function read(files, file = 'x.blood') {
  const dir = place(files)
  const c = new Checkouts({ bin: stub }).of(path.join(dir, file))
  await c.load()
  return { c, dir, paths: [...c.files.keys()].map(p => path.relative(dir, p)).filter(p => !/(package|workspace)\.blood$/.test(p)).sort() }
}

test('a program holds the files the compiler reads', async () => {
  const code = 'namespace x\n'
  const files = {
    'workspace.blood': workspace('one', 'some/*', 'deep/**', '../out'), 'stray.blood': code,
    'one/package.blood': pkg('one', '    src: "src"\n'), 'one/src/a.blood': code, 'one/src/target/b.blood': code, 'one/not.blood': code, 'one/src/.c/c.blood': code,
    'one/src/inner/package.blood': pkg('inner'), 'one/src/inner/d.blood': code, 'one/src/ws/workspace.blood': workspace(), 'one/src/ws/e.blood': code, 'one/src/mod/workspace.blood': code, 'one/src/mod/f.blood': code,
    'some/p/package.blood': pkg('p'), 'some/p/g.blood': code, 'some/p/q/package.blood': pkg('q'), 'some/p/q/h.blood': code, 'some/i.blood': code,
    'deep/a/b/package.blood': pkg('b'), 'deep/a/b/j.blood': code, 'deep/a/b/c/package.blood': pkg('c'), 'deep/a/b/c/k.blood': code,
  }
  const { paths, dir, c } = await read(files)
  assert.deepEqual(paths, ['deep/a/b/c/k.blood', 'deep/a/b/j.blood', 'one/src/a.blood', 'one/src/mod/f.blood', 'one/src/target/b.blood', 'some/p/g.blood'])
  assert.ok(c.files.has(path.join(dir, 'one/src/mod/workspace.blood')))
  // The same answer for one file, when it comes later.
  const all = Object.keys(files).filter(f => !/(package|workspace)\.blood$/.test(f))
  const known = new Checkouts({ bin: stub })
  assert.deepEqual(all.filter(f => known.of(path.join(dir, f)).root === c.root && c.holds(path.join(dir, f))).sort(), paths)
})

test('links are not followed', async () => {
  const dir = place({ 'p/package.blood': pkg('p'), 'p/a.blood': 'namespace p\n', 'q/b.blood': 'namespace q\n' })
  fs.symlinkSync(path.join(dir, 'q'), path.join(dir, 'p/q'))
  const c = new Checkouts({ bin: stub }).of(path.join(dir, 'p/a.blood'))
  await c.load()
  assert.deepEqual([...c.files.keys()].map(p => path.basename(p)).sort(), ['a.blood', 'package.blood'])
})

test('the library has what the program does not bring itself', async () => {
  const has = async files => (({ byQ }) => ['std.Vec', 'std.text.trim', 'http.get', 'csv.parse'].filter(q => byQ.get(q)?.std))((await read(files)).c.tables())
  assert.deepEqual(await has({ 'package.blood': pkg('p') }), ['std.Vec', 'std.text.trim'])
  assert.deepEqual(await has({ 'package.blood': pkg('p', '    test_deps: [Dep { caps: [.Net], name: "http" }]\n') }), ['std.Vec', 'std.text.trim', 'http.get'])
  const both = { 'workspace.blood': workspace('*'), 'a/package.blood': pkg('std'), 'b/package.blood': pkg('p', '    deps: [Dep { name: "http" }]\n'), 'c/package.blood': pkg('http') }
  assert.deepEqual(await has(both), [])
})

const labels = async (s, line, character, name) => (await s.ask('textDocument/completion', line, character, {}, name))?.items.map(i => i.label) ?? []
const places = list => list.map(l => l.uri.slice(l.uri.indexOf('blood-lsp-')).replace(/^[^/]*\//, '')).sort()
const symbols = async (s, query) => (await s.rpc.request('workspace/symbol', { query })).result.map(x => x.name)
/** Asks until the answer passes, for what happens in the background. */
async function soon(ask, test) {
  for (let i = 0; i < 40; i++, await sleep(50)) if (test(await ask())) return
  assert.fail(`still ${JSON.stringify(await ask())}`)
}

test('two programs in one folder stay apart', async () => {
  const s = await open(TWINS, { show: ['a/main.blood', 'b/main.blood'] })
  for (const d of ['a', 'b']) {
    const name = `${d}/main.blood`
    assert.deepEqual(places(await s.ask('textDocument/definition', 2, 24, {}, name)), [`${d}/help.blood`])
    assert.deepEqual((await labels(s, 2, 23, name)).filter(l => l.startsWith('only_')), [`only_${d}`])
    const edit = await s.ask('textDocument/rename', 2, 24, { newName: 'aid' }, name)
    assert.deepEqual(places(Object.keys(edit.changes).map(uri => ({ uri }))), [`${d}/help.blood`, `${d}/main.blood`])
  }
  assert.deepEqual((await symbols(s, 'only_')).sort(), ['only_a', 'only_b'])
})

test('a member opened alone knows its whole workspace', async () => {
  const s = await open(LIBRARY, { show: ['w/app/main.blood'], folders: ['w/app'] })
  assert.ok((await labels(s, 3, 10, 'w/app/main.blood')).includes('greet'))
})

test('a folder called build is code like any other', async () => {
  const s = await open({ 'package.blood': pkg('app'), 'main.blood': 'namespace app\n\npub fn main() -> u64 { made() }\n', 'build/gen.blood': 'namespace app\n\npub fn made() -> u64 { 1 }\n' }, { show: ['main.blood'] })
  const edit = await s.ask('textDocument/rename', 2, 25, { newName: 'built' })
  assert.deepEqual(Object.keys(edit.changes).sort(), [s.uriOf('build/gen.blood'), s.uriOf('main.blood')])
})

test('a manifest takes effect when it is saved', async () => {
  const s = await open({ ...LIBRARY, 'w/workspace.blood': workspace('app') }, { show: ['w/app/main.blood', 'w/workspace.blood'] })
  const greets = () => labels(s, 3, 10, 'w/app/main.blood').then(l => l.includes('greet'))
  assert.equal(await greets(), false)
  s.change(workspace('app', 'lib'), 'w/workspace.blood')
  assert.equal(await greets(), false)
  s.save('w/workspace.blood')
  await soon(greets, yes => yes)
  s.remove('w/lib/package.blood')
  await soon(greets, yes => !yes)
})

test('a new manifest makes a program of its own', async () => {
  const s = await open({ 'package.blood': pkg('app'), 'main.blood': 'namespace app\n\npub fn main() -> u64 {  }\n', 'x/x.blood': 'namespace app\n\npub fn inner() -> u64 {  }\n' }, { show: ['main.blood', 'x/x.blood'] })
  const sees = (name, label) => labels(s, 2, 24, name).then(l => l.includes(label))
  assert.ok(await sees('main.blood', 'inner'))
  s.write('x/package.blood', pkg('x'))
  await soon(() => sees('main.blood', 'inner'), yes => !yes)
  assert.ok(await sees('x/x.blood', 'inner'))
  assert.ok(!(await sees('x/x.blood', 'main')))
  s.remove('x/package.blood')
  await soon(() => sees('main.blood', 'inner'), yes => yes)
  assert.ok(await sees('x/x.blood', 'main'))
})

test('a folder added to the window is read, and one taken away is forgotten', async () => {
  const s = await open(TWINS, { show: [], folders: ['a'] })
  const change = (added, removed) => s.rpc.notify('workspace/didChangeWorkspaceFolders', { event: { added: added.map(d => ({ uri: s.uriOf(d), name: d })), removed: removed.map(d => ({ uri: s.uriOf(d), name: d })) } })
  assert.ok(s.init.capabilities.workspace.workspaceFolders.changeNotifications)
  assert.deepEqual(await symbols(s, 'only_'), ['only_a'])
  change(['b'], [])
  await soon(() => symbols(s, 'only_'), l => l.length === 2)
  change([], ['a'])
  await soon(() => symbols(s, 'only_'), l => l.join() === 'only_b')
})

test('a file without a manifest is a program of its own', async () => {
  const s = await open({ 'one.blood': 'namespace x\n\nfn one() -> u64 {  }\n', 'two.blood': 'namespace x\n\nfn two() -> u64 {  }\n' }, { show: ['one.blood', 'two.blood'] })
  const seen = await labels(s, 2, 18, 'one.blood')
  assert.ok(seen.includes('one') && !seen.includes('two'))
})

test('a program that asks for another toolchain is told once', async () => {
  const s = await open({ 'w/workspace.blood': 'Workspace {\n    members: ["app"]\n    toolchain: "0.0.7"\n}\n', 'w/app/package.blood': pkg('app'), 'w/app/a.blood': 'namespace app\n', 'w/app/b.blood': 'namespace app\n' }, { show: ['w/app/a.blood', 'w/app/b.blood'], folders: ['w/app'] })
  await s.ask('textDocument/completion', 1, 0)
  const said = s.seen.filter(m => m.method === 'window/logMessage' && /toolchain/.test(m.params.message))
  assert.equal(said.length, 1)
  assert.match(said[0].params.message, /asks for toolchain 0\.0\.7, but 9 is running/)
})
