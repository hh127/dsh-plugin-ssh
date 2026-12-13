// Unit tests for the Markdown rendering helpers.
import assert from 'node:assert/strict'
import { mdTable, mdCell, mdCode, mdKeyValues, clip } from '../src/render.js'

const cases = []
function test(name, fn) {
  cases.push({ name, fn })
}

test('mdCell escapes pipes and collapses newlines', () => {
  assert.equal(mdCell('a|b\nc'), 'a\\|b c')
  assert.equal(mdCell('  padded  '), '  padded  ')
})

test('mdCell truncates long values with an ellipsis', () => {
  const long = 'x'.repeat(80)
  const cell = mdCell(long, 20)
  assert.equal(cell.length, 20)
  assert.ok(cell.endsWith('…'))
})

test('mdCell renders empty and nullish values as an em dash', () => {
  assert.equal(mdCell(''), '—')
  assert.equal(mdCell('   '), '—')
  assert.equal(mdCell(undefined), '—')
  assert.equal(mdCell(null), '—')
})

test('mdTable emits a header, separator and one row per item', () => {
  const table = mdTable(
    [{ name: 'nas', cpu: 23 }, { name: 'web', cpu: 0 }],
    [{ key: 'name', label: 'Name', width: 10 }, { key: 'cpu', label: 'CPU', width: 5, align: 'right' }],
  )
  const lines = table.split('\n')
  assert.equal(lines.length, 4)
  assert.equal(lines[0], '| Name | CPU |')
  assert.equal(lines[1], '| --- | ---: |')
  assert.equal(lines[2], '| nas | 23 |')
  assert.equal(lines[3], '| web | 0 |')
})

test('mdTable escapes cell pipes so the table keeps its column count', () => {
  const table = mdTable([{ cmd: 'echo a | b' }], [{ key: 'cmd', label: 'Command' }])
  const row = table.split('\n')[2]
  const separators = row.replaceAll('\\|', 'X').split('|').length - 2
  assert.equal(separators, 1, 'escaped pipe must not create a column')
  assert.ok(row.includes('a \\| b'))
})

test('mdTable honours the empty option', () => {
  assert.equal(mdTable([], [{ key: 'a', label: 'A' }]), '_none_')
  assert.equal(mdTable([], [{ key: 'a', label: 'A' }], { empty: 'no containers' }), 'no containers')
})

test('mdTable renders undefined cells as an em dash', () => {
  const table = mdTable([{}], [{ key: 'a', label: 'A' }, { key: 'b', label: 'B', align: 'right' }])
  assert.equal(table.split('\n')[2], '| — | — |')
})

test('mdCode uses a four-backtick fence when the body contains backticks', () => {
  assert.equal(mdCode('plain', 'sh'), '```sh\nplain\n```')
  assert.equal(mdCode('```\ninner\n```', 'sh'), '````sh\n```\ninner\n```\n````')
})

test('mdKeyValues renders aligned label rows', () => {
  const block = mdKeyValues([['OS', 'Debian 12'], ['Uptime', '3d 4h']])
  assert.equal(block, '| 字段 | 值 |\n| --- | --- |\n| OS | Debian 12 |\n| Uptime | 3d 4h |')
})

test('clip keeps the head and tail and reports what was hidden', () => {
  const lines = Array.from({ length: 200 }, (_, index) => `line ${index}`)
  const clipped = clip(lines, { head: 2, tail: 3 })
  assert.equal(clipped.length, 6)
  assert.equal(clipped[0], 'line 0')
  assert.equal(clipped[1], 'line 1')
  assert.equal(clipped[2], '… 195 lines omitted …')
  assert.equal(clipped[5], 'line 199')
})

test('clip leaves short input untouched', () => {
  assert.deepEqual(clip(['a', 'b'], { head: 2, tail: 2 }), ['a', 'b'])
})

let passed = 0
for (const { name, fn } of cases) {
  try {
    fn()
    passed += 1
    console.log(`  ok  ${name}`)
  } catch (error) {
    console.error(`FAIL  ${name}\n${error instanceof Error ? error.stack : String(error)}`)
    process.exitCode = 1
  }
}
console.log(`\n${passed}/${cases.length} render checks passed`)
if (passed !== cases.length) process.exitCode = 1
