import assert from 'node:assert/strict'
import fs from 'node:fs'
import { test } from 'node:test'

const read = name => fs.readFileSync(new URL(`../../languages/blood/${name}`, import.meta.url), 'utf8')
const tasks = JSON.parse(read('tasks.json'))

test('no task pastes a file name or a selection into its shell command', () => {
  // `$NAME` is filled in by Zed before the shell parses the line; `$$NAME` reaches the shell as `$NAME`.
  const pasted = /(^|[^$])\$ZED_(FILE|DIRNAME|STEM|SELECTED_TEXT|RELATIVE)/
  assert.deepEqual(tasks.flatMap(t => t.args).filter(a => pasted.test(a)), [])
})

test('a button has a task, and a task finds its names', () => {
  const patterns = [...read('runnables.scm').matchAll(/^\(\([^]*?\(#set! tag ([\w-]+)\)\)$/gm)].map(m => ({ tag: m[1], names: [...m[0].matchAll(/@(blood_\w+)/g)].map(c => c[1]) }))
  const tags = new Set(tasks.flatMap(t => t.tags ?? []))
  assert.deepEqual(new Set(patterns.map(p => p.tag)), tags)
  for (const task of tasks) {
    const used = [...[task.label, ...task.args].join(' ').matchAll(/\$ZED_CUSTOM_(\w+?)(?=\W|$)/g)].map(m => m[1])
    if (!task.tags) assert.deepEqual(used, [], task.label)
    // Zed hides a task whose variables are not all set.
    for (const p of patterns) if (task.tags?.includes(p.tag)) for (const name of used) assert.ok(p.names.includes(name), `${task.label}: ${name} beside ${p.tag}`)
  }
})
