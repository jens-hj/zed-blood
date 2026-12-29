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
