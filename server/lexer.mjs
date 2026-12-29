// Tokens for Blood source. Never throws. Any string may span lines, so an unterminated one runs to the end.

/**
 * @typedef {{k: 'id'|'num'|'str'|'char'|'com'|'doc'|'p', t: string, s: number, e: number, nl: number,
 *   sub?: Token[], tag?: boolean, attr?: boolean}} Token
 * `nl` counts the line breaks before the token. `sub` holds the tokens inside a string's `$name` and
 * `${expr}` holes. `tag` marks a string glued to the name before it (`sql"..."`).
 */

const PUNCT = [
  '..=', '...', '<<=', '->', '=>', '==', '!=', '<=', '>=', '&&', '||', '??', '+=', '-=', '*=', '/=', '%=', '&=', '|=',
  '^=', '..', '::',
]
const ID_START = /[A-Za-z_]/
const ID = /[A-Za-z0-9_]/
const NUM = /0[xX][0-9a-fA-F_]+|0[oO][0-7_]+|0[bB][01_]+|[0-9][0-9_]*(\.[0-9][0-9_]*)?([eE][-+]?[0-9_]+)?/y
const SUFFIX = /[A-Za-z0-9_]*/y

/** Holes inside holes: past this depth a `${` is plain text. */
const MAX_HOLES = 32

/**
 * Lexes from `from`. Inside a hole (`depth` > 0) it stops at the `}` that closes it, and says where in `stop.at`.
 * @returns {Token[]}
 */
export function lex(text, from = 0, to = text.length, depth = 0, stop = null) {
  const out = []
  let braces = 0
  let i = from
  let nl = 0
  const push = (k, e, extra) => {
    out.push({ k, t: text.slice(i, e), s: i, e, nl, ...extra })
    nl = 0
    i = e
  }
  while (i < to) {
    const c = text[i]
    if (c === '\n') {
      nl++
      i++
    } else if (c === ' ' || c === '\t' || c === '\r' || c === '\uFEFF') {
      i++
    } else if (c === '/' && text[i + 1] === '/') {
      let e = text.indexOf('\n', i)
      if (e < 0 || e > to) e = to
      push(text[i + 2] === '/' ? 'doc' : 'com', e)
    } else if (c === '#' && text[i + 1] === '!' && i === 0) {
      let e = text.indexOf('\n', i)
      push('com', e < 0 ? to : e)
    } else if (ID_START.test(c)) {
      const next = text[i + 1]
      if (c === 'r' && (next === '"' || next === '#')) {
        const e = rawEnd(text, i, to)
        if (e > 0) {
          push('str', e)
          continue
        }
        if (next === '#' && ID_START.test(text[i + 2] ?? '')) {
          let e2 = i + 3
          while (e2 < to && ID.test(text[e2])) e2++
          push('id', e2)
          continue
        }
      }
      if ((c === 'b' || c === 'c') && next === '"') {
        push('str', plainEnd(text, i + 2, to))
        continue
      }
      let e = i + 1
      while (e < to && ID.test(text[e])) e++
      push('id', e)
    } else if (c >= '0' && c <= '9') {
      NUM.lastIndex = i
      NUM.exec(text)
      let e = NUM.lastIndex
      // `0..n` and `t.0.x` keep their dots.
      if (out.at(-1)?.t === '.' && out.at(-1).e === i) {
        e = i
        while (text[e] >= '0' && text[e] <= '9') e++
      }
      SUFFIX.lastIndex = e
      SUFFIX.exec(text)
      push('num', Math.min(SUFFIX.lastIndex, to))
    } else if (c === '"') {
      const prev = out.at(-1)
      const tag = prev?.k === 'id' && prev.e === i
      const { e, sub } = stringEnd(text, i, to, depth)
      push('str', e, { sub, tag })
    } else if (c === "'") {
      let e = i + 1
      if (text[e] === '\\') e += 2
      else if (text[e] !== '\n') e++
      while (e < to && text[e] !== "'" && text[e] !== '\n' && e - i < 12) e++
      push('char', text[e] === "'" ? e + 1 : i + 1)
    } else {
      if (depth) {
        if (c === '{') braces++
        else if (c === '}' && braces-- === 0) break
      }
      const three = text.slice(i, i + 3)
      const p = PUNCT.find(p => three.startsWith(p) && i + p.length <= to)
      push('p', i + (p?.length ?? 1))
    }
  }
  if (stop) stop.at = Math.min(i, to)
  return out
}

function rawEnd(text, i, to) {
  let hashes = 0
  let j = i + 1
  while (text[j] === '#') {
    hashes++
    j++
  }
  if (text[j] !== '"') return -1
  const e = text.indexOf('"' + '#'.repeat(hashes), j + 1)
  return e < 0 || e >= to ? to : e + 1 + hashes
}

function plainEnd(text, i, to) {
  while (i < to && text[i] !== '"') i += text[i] === '\\' ? 2 : 1
  return Math.min(text[i] === '"' ? i + 1 : i, to)
}

function stringEnd(text, i, to, depth) {
  const block = text.startsWith('"""', i)
  const sub = []
  let j = i + (block ? 3 : 1)
  while (j < to) {
    const c = text[j]
    if (c === '\\') j += 2
    else if (block ? text.startsWith('"""', j) : c === '"') return { e: j + (block ? 3 : 1), sub }
    else if (c === '$' && text[j + 1] === '$') j += 2
    else if (c === '$' && text[j + 1] === '{') {
      if (depth >= MAX_HOLES) {
        j += 2
        continue
      }
      const stop = { at: to }
      for (const t of lex(text, j + 2, to, depth + 1, stop)) sub.push(t)
      j = stop.at + 1
    } else if (c === '$' && ID_START.test(text[j + 1] ?? '')) {
      let e = j + 2
      while (e < to && ID.test(text[e])) e++
      sub.push({ k: 'id', t: text.slice(j + 1, e), s: j + 1, e, nl: 0, hole: true })
      j = e
    } else j++
  }
  return { e: Math.min(j, to), sub }
}

/** Tokens that carry syntax: comments dropped, `nl` carried over. */
export function code(tokens) {
  const out = []
  let nl = 0
  for (const t of tokens) {
    if (t.k === 'com' || t.k === 'doc') nl += t.nl
    else {
      out.push(nl ? { ...t, nl: t.nl + nl } : t)
      nl = 0
    }
  }
  return pair(out)
}

/** Every identifier, including those inside string holes. */
export function* identifiers(tokens) {
  for (const t of tokens) {
    if (t.k === 'id') yield t
    else if (t.sub?.length) yield* identifiers(t.sub)
  }
}

export const KEYWORDS = new Set(
  ('namespace pub priv struct enum const type trait impl service layer fn let mut move view if else match loop while for in ' +
    'is break continue return fail try catch provide defer errdefer assert true false self Self needs fails requires ' +
    'ensures where from as').split(' '),
)

/** Words a path cannot start with unless they are written `r#word`. After a dot they are names like any other. */
export const RESERVED = new Set(
  ('namespace priv struct enum const fn let mut move if else match loop while for break continue return fail try provide ' +
    'defer errdefer assert true false Self requires ensures test').split(' '),
)

const OPEN = { '(': ')', '[': ']', '{': '}' }
/** Records on each opening bracket the index just past its partner, so nobody has to count again. */
export function pair(ts) {
  const open = []
  ts.forEach((t, i) => {
    if (t.k !== 'p') return
    if (t.t in OPEN) open.push(i)
    else if ((t.t === ')' || t.t === ']' || t.t === '}') && open.length) ts[open.pop()].close = i + 1
  })
  return ts
}

/** Index just past the bracket matching the one at `i`, or `end`. */
export function skip(ts, i, end = ts.length) {
  const t = ts[i]
  if (t?.k === 'p' && t.t in OPEN) return Math.min(t.close ?? end, end)
  let depth = 0
  for (; i < end && i < ts.length; i++) {
    const t = ts[i]
    if (t.k !== 'p') continue
    if (t.t in OPEN) depth++
    else if (t.t === ')' || t.t === ']' || t.t === '}') {
      if (--depth <= 0) return i + 1
    }
  }
  return end
}

const TYPE_PUNCT = new Set([',', '.', '->', '|', '||', '=>'])
/** Index just past the `>` matching the `<` at `i`, or -1 when this is a comparison. `bounds` admits `T: Trait`. */
export function skipAngles(ts, i, end = ts.length, bounds = false) {
  let depth = 0
  for (; i < end; i++) {
    const t = ts[i]
    if (t.k === 'p') {
      if (t.t === '<') depth++
      else if (t.t === '>') {
        if (--depth === 0) return i + 1
      } else if (t.t === '(' || t.t === '[') i = skip(ts, i, end) - 1
      else if (!TYPE_PUNCT.has(t.t) && !(bounds && ':+?'.includes(t.t))) return -1
    } else if (t.k === 'str' || t.k === 'char') return -1
  }
  return -1
}
