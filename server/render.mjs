// Markdown and one-line forms of declarations.
import { shortName } from './infer.mjs'
import { show } from './syntax.mjs'

/** `std.Vec<u64>` as a reader would write it. */
export function typeText(t) {
  if (!t) return '_'
  const mode = t.mode ? t.mode + ' ' : ''
  if (t.fn) {
    const ps = t.fn.params.map(typeText)
    return `${mode}${ps.length === 1 && !t.fn.params[0]?.tuple ? ps[0] : `(${ps.join(', ')})`} -> ${typeText(t.fn.ret)}`
  }
  if (t.tuple) return `${mode}(${t.tuple.map(typeText).join(', ')})`
  if (t.slice !== undefined) return `${mode}[${typeText(t.slice)}]`
  if (t.range) return `${typeText(t.range)}..`
  return mode + shortName(t.p) + (t.a?.length ? `<${t.a.map(typeText).join(', ')}>` : '')
}

export function paramText(p) {
  return `${p.mode ? p.mode + ' ' : ''}${p.name ? p.name + ': ' : ''}${typeText(p.type && { ...p.type, mode: p.type.mode === p.mode ? '' : p.type.mode })}`
}

/** A declaration's signature with its full name, wrapped when long. */
export function signature(d) {
  let sig = d.sig
  if (d.kind === 'fn' || d.kind === 'const' || d.kind === 'type') sig = sig.replace(new RegExp(`\\b(${d.kind} )(r#)?${escape(d.name)}`), `$1${d.q}`)
  if (d.kind === 'fn' && sig.length > 90 && d.params.length) {
    const open = sig.indexOf('(', sig.indexOf(d.q) + d.q.length)
    const tail = tailOf(sig, open)
    if (open > 0) sig = `${sig.slice(0, open)}(\n${d.params.map(p => `    ${p.text.replace(/\s*\n\s*/g, ' ')},`).join('\n')}\n)${tail}`
  }
  if (d.kind === 'struct') {
    const head = sig.replace(/\s*\{.*$/s, '')
    const fields = d.fields.slice(0, 40).map(f => `    ${f.text.replace(/\s*\n\s*/g, ' ')}`)
    if (d.fields.length > 40) fields.push(`    // ${d.fields.length - 40} more`)
    return fields.length ? `${head} {\n${fields.join('\n')}\n}` : `${head} {}`
  }
  if (d.kind === 'enum') {
    const vs = d.variants.slice(0, 40).map(v => `    ${v.text}`)
    if (d.variants.length > 40) vs.push(`    // ${d.variants.length - 40} more`)
    return `${sig.replace(/\s*\{.*$/s, '')} {\n${vs.join('\n')}\n}`
  }
  return sig
}

function tailOf(sig, open) {
  let depth = 0
  for (let i = open; i < sig.length; i++) {
    if (sig[i] === '(') depth++
    else if (sig[i] === ')' && --depth === 0) return sig.slice(i + 1)
  }
  return ''
}

export function escape(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function block(source, doc) {
  return { kind: 'markdown', value: '```blood\n' + source + '\n```' + (doc ? `\n\n${doc}` : '') }
}
