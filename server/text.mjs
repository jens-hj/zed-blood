// Offsets are UTF-16 units throughout: what JavaScript strings, LSP's default encoding and Zed all use.
export class Lines {
  constructor(text) {
    this.text = text
    this.starts = [0]
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) this.starts.push(i + 1)
  }

  position(offset) {
    let lo = 0
    let hi = this.starts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (this.starts[mid] <= offset) lo = mid
      else hi = mid - 1
    }
    return { line: lo, character: offset - this.starts[lo] }
  }

  offset({ line, character }) {
    if (line >= this.starts.length) return this.text.length
    const end = this.starts[line + 1] ?? this.text.length + 1
    return Math.min(this.starts[line] + character, end - 1)
  }

  range(s, e) {
    return { start: this.position(s), end: this.position(e) }
  }
}

/** The text of a file as the editor holds it: Zed keeps line ends apart from the text. */
export const lf = text => text.replaceAll('\r\n', '\n')

/** Applies `didChange` content changes in order. */
export function applyChanges(text, changes) {
  for (const c of changes) {
    if (!c.range) text = c.text
    else {
      const lines = new Lines(text)
      text = text.slice(0, lines.offset(c.range.start)) + c.text + text.slice(lines.offset(c.range.end))
    }
  }
  return text
}

/** Applies `[start, end, replacement]` edits given in any order. */
export function applyEdits(text, edits) {
  for (const [s, e, t] of [...edits].sort((a, b) => b[0] - a[0])) text = text.slice(0, s) + t + text.slice(e)
  return text
}

/** The indentation of the line holding `offset`. */
export function indentAt(text, offset) {
  const start = text.lastIndexOf('\n', offset - 1) + 1
  return /^[ \t]*/.exec(text.slice(start))[0]
}

/** One level of indentation, as the file writes it. */
export function indentUnit(text) {
  return /^([ \t]+)\S/m.exec(text)?.[1].startsWith('\t') ? '\t' : '    '
}

/** `[start, end, replacement]` per run of changed lines, so cursors and folds elsewhere stay put. */
export function lineEdits(old, next) {
  const a = old.match(/[^\n]*\n|[^\n]+$/g) ?? []
  const b = next.match(/[^\n]*\n|[^\n]+$/g) ?? []
  const out = []
  let i = 0
  let j = 0
  let at = 0
  while (i < a.length || j < b.length) {
    if (a[i] === b[j]) {
      at += a[i++].length
      j++
      continue
    }
    const from = i
    const to = j
    // Formatting keeps every line with text in order: resume at the next one both sides share.
    if (a[i]?.trim() && a[i].trim() === b[j]?.trim()) i++, j++
    else {
      while (i < a.length && !a[i].trim()) i++
      while (j < b.length && !b[j].trim()) j++
      if (i === from && j === to) return [[0, old.length, next]]
    }
    const end = at + a.slice(from, i).join('').length
    out.push([at, end, b.slice(to, j).join('')])
    at = end
  }
  return out
}
