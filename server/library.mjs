// The toolchain's lists of signatures: `std.sig`, and `pkg.sig` for the packages that come with it.
import fs from 'node:fs'
import path from 'node:path'
import { parse } from './syntax.mjs'

/** What was read, by file and packages. Declarations of the library never change, so programs share them. */
const known = new Map()

/** The declarations of some library packages, such as `std` and `http`. */
export function signatures(skillDir, names) {
  const others = names.filter(n => n !== 'std').sort()
  return [
    ...(names.includes('std') ? list(path.join(skillDir, 'std.sig'), '', () => true) : []),
    ...(others.length ? list(path.join(skillDir, 'pkg.sig'), others.join(), l => others.some(d => l.includes(` ${d}.`) || (l.startsWith('impl') && l.includes(`${d}.`)))) : []),
  ]
}

function list(file, packages, keep) {
  const key = `${file}\n${packages}`
  if (!known.has(key)) known.set(key, read(file, keep))
  return known.get(key)
}

function read(file, keep) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return []
  }
  const kept = text.split('\n').map((l, n) => [l, n]).filter(([l]) => l && !l.startsWith('#') && keep(l))
  let at = 0
  let n = 0
  return parse(kept.map(([l]) => l).join('\n')).decls.sort((a, b) => a.s - b.s).map(d => {
    // One signature per line: remember which, so `std` names have somewhere to go.
    while (n < kept.length - 1 && at + kept[n][0].length < d.s) at += kept[n++][0].length + 1
    return Object.assign(d, { std: true, file: undefined, sigFile: file, sigLine: kept[n][1] })
  })
}
