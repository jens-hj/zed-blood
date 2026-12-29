// A formatter that only moves whitespace at the edges of lines: indentation, trailing spaces, runs of blank
// lines and the final newline. Blood has no official style tool yet, so what is inside a line stays as written.
import { lex } from './lexer.mjs'
import { continues } from './infer.mjs'

const CLOSE = { ')': '(', ']': '[', '}': '{' }
const CLAUSE = new Set(['needs', 'fails', 'requires', 'ensures', 'where', 'else', 'catch', 'from'])

/**
 * The formatted text, or null when brackets do not balance.
 * @param {string} unit one level of indentation, in spaces
 * @param {boolean} tabs whether to write each full level as a tab; what is aligned with something keeps its last spaces
 */
export function format(text, unit = '    ', tabs = false) {
  const all = lex(text)
  const lines = text.split('\n')
  const starts = [0]
  for (const l of lines) starts.push(starts.at(-1) + l.length + 1)
  let line = 0
  const lineOf = s => {
    while (starts[line + 1] <= s) line++
    return line
  }

  // The tokens that start each line, and the lines that lie inside a string.
  const first = new Array(lines.length)
  const frozen = new Uint8Array(lines.length)
  const last = new Array(lines.length)
  for (const t of all) {
    const l = lineOf(t.s)
    first[l] ??= t
    last[l] = t
    if (t.k === 'str') {
      let e = l
      while (starts[e + 1] < t.e) frozen[++e] = 1
    }
  }

  // The first `=>` from each token on.
  const arrows = []
  for (let j = all.length - 1, at = -1; j >= 0; j--) arrows[j] = at = all[j].t === '=>' ? j : at

  const old = lines.map(l => width(/^[ \t]*/.exec(l)[0], unit.length))
  const next = old.slice()
  const stack = []
  let i = 0
  let prev = null
  let statement = 0
  for (let l = 0; l < lines.length; l++) {
    const t = first[l]
    let carried = false
    if (t && !frozen[l]) {
      const top = stack.at(-1)
      const comment = t.k === 'com' || t.k === 'doc'
      let code = t
      if (comment) {
        let j = i
        while (all[j] && (all[j].k === 'com' || all[j].k === 'doc')) j++
        code = all[j]
      }
      if (t.k === 'p' && t.t in CLOSE) {
        // Closers line up with the line that opened the last bracket they close.
        let n = stack.length
        for (let j = i; all[j]?.k === 'p' && all[j].t in CLOSE && lineIs(all[j], l); j++) n--
        if (n < 0) return null
        const open = stack[n]
        next[l] = open.hangs ? Math.max(0, old[l] + next[open.line] - old[open.line]) : next[open.line]
        statement = open.statement
      } else {
        const carries = prev && code && !(top && (top.at === prev || top.arrow === prev)) && (continues(prev, code) || (code.k === 'id' && CLAUSE.has(code.t)) || prev.t === '=>' || (prev.t === '=' && prev.k === 'p') || (code.k === 'p' && ('|&^%'.includes(code.t) || code.t === '->'))) && !/^\.[A-Z]?$/.test(variantStart(all, code))
        if (carries && !(comment && code.k === 'p' && code.t in CLOSE)) {
          next[l] = Math.max(0, old[l] + next[statement] - old[statement])
          carried = t.t !== '.' && prev.t !== '=' && prev.t !== '=>'
        }
        else {
          next[l] = !top ? 0 : top.hangs ? Math.max(0, old[l] + next[top.line] - old[top.line]) : next[top.line] + unit.length
          statement = l
        }
      }
    }
    const deep = first[l] && first[l].t in CLOSE ? 0 : stack.length
    let nested = false
    for (; all[i] && lineIs(all[i], l); i++) {
      const x = all[i]
      if (x.k === 'com' || x.k === 'doc') continue
      if (x.k === 'id' && (x.t === 'match' || x.t === 'if' || x.t === 'try')) nested = true
      if (x.k === 'p') {
        if (x.t === '(' || x.t === '[' || x.t === '{') {
          // A body opened after a wrapped header belongs to the header's first line.
          const wrapped = !nested && (stack.length < deep || (x.t === '{' && carried && !arrowAfter(i, l)))
          const ends = endsLine(i, l)
          stack.push({ t: x.t, at: x, arrow: x.t === '{' && ends ? arrowAfter(i, l) : null, line: wrapped ? statement : l, statement, hangs: !ends })
        }
        else if (x.t in CLOSE) {
          const open = stack.pop()
          if (open?.t !== CLOSE[x.t]) return null
          statement = open.statement
        }
      }
      prev = x
    }
  }
  if (stack.length) return null

  function lineIs(t, l) {
    return t.s >= starts[l] && t.s < starts[l + 1]
  }

  /** The `=>` that follows token `i` on its line, or null: the brace opens `{ x => ...`. */
  function arrowAfter(i, l) {
    const t = all[arrows[i + 1]]
    return t && lineIs(t, l) ? t : null
  }

  /** Whether nothing but a closure's `x, y =>` or a comment follows the bracket on its line. */
  function endsLine(i, l) {
    const last = i => !all[i + 1] || !lineIs(all[i + 1], l) || all[i + 1].k === 'com'
    return last(i) || (all[i].t === '{' && !!arrowAfter(i, l) && last(arrows[i + 1]))
  }

  const margin = n => (tabs ? '\t'.repeat(n / unit.length) + ' '.repeat(n % unit.length) : ' '.repeat(n))

  const out = []
  let blank = 0
  for (let l = 0; l < lines.length; l++) {
    if (frozen[l]) {
      // The tail of a string: only what follows its end may lose trailing space.
      const inside = all.some(t => t.k === 'str' && t.s < starts[l] && t.e >= starts[l + 1] - 1)
      out.push(inside ? lines[l] : lines[l].trimEnd())
      blank = 0
      continue
    }
    const inString = l + 1 < lines.length && frozen[l + 1]
    const body = inString ? lines[l].replace(/^[ \t]+/, '') : lines[l].trim()
    if (!body) {
      if (blank++ < 2 && out.length) out.push('')
      continue
    }
    blank = 0
    out.push(margin(next[l]) + body)
  }
  while (out.length && !out.at(-1)) out.pop()
  const result = out.join('\n') + (out.length ? '\n' : '')
  return same(all, lex(result)) ? result : null
}

/** A line that opens with `.Name` starts a value, not a method call. */
function variantStart(all, t) {
  if (t?.t !== '.') return ''
  const n = all[all.indexOf(t) + 1]
  return '.' + (n && /^[A-Z]/.test(n.t) ? n.t[0] : '-')
}

function width(space, tab) {
  let n = 0
  for (const c of space) n += c === '\t' ? tab - (n % tab) : 1
  return n
}

/** Formatting must never change a token. */
function same(a, b) {
  return a.length === b.length && a.every((t, i) => t.k === b[i].k && (t.k === 'com' || t.k === 'doc' ? t.t.trimEnd() === b[i].t.trimEnd() : t.t === b[i].t))
}
