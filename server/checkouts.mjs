// Which files make up one program, found the way the compiler finds them.
import fs from 'node:fs'
import path from 'node:path'
import { code, lex } from './lexer.mjs'

/** The text of a file, or null when there is none. */
export function readText(p) {
  try {
    return fs.readFileSync(p, 'utf8')
  } catch {
    return null
  }
}

/** `Package` or `Workspace` for a manifest. A module may be called `workspace.blood` too, so the name is no proof. */
export function manifestKind(text) {
  const ts = code(lex(text ?? ''))
  const i = ts[0]?.t === '.' ? 1 : 0
  return /^(Package|Workspace)$/.test(ts[i]?.t) && ts[i + 1]?.t === '{' ? ts[i].t : null
}

/** The strings of a manifest's list, such as `members: ["a", "b/*"]`. */
function strings(text, field) {
  const ts = code(lex(text))
  const at = ts.findIndex((t, i) => t.t === field && ts[i + 1]?.t === ':' && ts[i + 2]?.t === '[')
  const out = []
  for (let i = at + 3; at >= 0 && i < ts.length && ts[i].t !== ']'; i++) if (ts[i].k === 'str') out.push(ts[i].t.slice(1, -1))
  return out
}

/** Whether a workspace's `members` name the directory `rel` below it. `x/*` is one level, `x/**` any. */
export function covers(members, rel) {
  const hidden = s => s.split('/').some(part => !part || part.startsWith('.'))
  return members.some(member => {
    const [, parent, stars] = /^(?:(.*)\/)?(\*\*?)$/.exec(member) ?? [null, member, '']
    const base = path.posix.normalize(parent ?? '.').replace(/\/$/, '')
    if (!stars) return base === rel
    const rest = base === '.' ? rel : rel.startsWith(`${base}/`) ? rel.slice(base.length + 1) : ''
    return !hidden(rest) && (stars === '**' || !rest.includes('/'))
  })
}

/**
 * The directory whose files share one table of names with `file`, as `pkg_root_above` in the compiler finds it.
 * @param {(path: string) => string | null} read
 * @returns {{root: string, kind: 'workspace' | 'package' | 'loose'}}
 */
export function rootOf(file, read = readText) {
  let pkg = null
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    const workspace = read(path.join(dir, 'workspace.blood'))
    if (manifestKind(workspace) === 'Workspace') {
      const rel = pkg && path.relative(dir, pkg).split(path.sep).join('/')
      return !pkg || covers(strings(workspace, 'members'), rel) ? { root: dir, kind: 'workspace' } : { root: pkg, kind: 'package' }
    }
    if (!pkg && read(path.join(dir, 'package.blood')) !== null) pkg = dir
    if (dir === path.dirname(dir)) break
  }
  return pkg ? { root: pkg, kind: 'package' } : { root: path.dirname(file), kind: 'loose' }
}
