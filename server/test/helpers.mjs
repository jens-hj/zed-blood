import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Workspace } from '../workspace.mjs'

export const here = path.dirname(fileURLToPath(import.meta.url))

/** A workspace of in-memory files. `‸` in one of them marks the cursor; without it, the last file is returned. */
export function project(files) {
  const ws = new Workspace()
  let at
  for (const [name, source] of Object.entries(typeof files === 'string' ? { 'main.blood': files } : files)) {
    const offset = source.indexOf('‸')
    ws.set(`/p/${name}`, source.replace('‸', ''), true)
    if (offset >= 0) at = { file: ws.files.get(`/p/${name}`), offset }
  }
  ws.loadLibrary(path.join(here, 'fixture/share/skill'))
  at ??= { file: [...ws.files.values()].findLast(f => f.path.startsWith('/p/')), offset: 0 }
  return { ws, ...at }
}

export const SHOP = `namespace shop

/// One line of a cart.
@derive(Eq)
pub struct Line {
    pub sku: str
    pub qty: u64 = 1
}

pub enum Status {
    Open
    Paid { at: u64 }
    Refunded { at: u64, reason: str }
}

pub struct TooMany { qty: u64 }

pub fn Line.total(l: Line, price: u64) -> u64 { l.qty * price }

fn load(n: u64) -> Line fails { TooMany } {
    if n > 9 { fail TooMany { qty: n } }
    Line { sku: "a", qty: n }
}
`
