/**
 * Unit tests for the batch fan-out fold: table layout, sample trimming and summary counts.
 * @module dsh-plugin-ssh/test/batch
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { batchHeadline, batchRows, sampleOf, summarize } from '../src/batch.js'

/** @type {import('../src/batch.js').BatchRow[]} */
const rows = [
  { alias: 'nas', ok: true, code: 0, ms: 120, sample: 'up 61 days' },
  { alias: 'web-prod', ok: false, code: 1, ms: 812, sample: 'grep: /var/log/app.log: No such file', logId: 'a1b2c3' },
  { alias: 'edge-box', ok: true, code: 0, ms: 340, sample: 'ok' },
]

test('batchRows renders one row per host with exit, cost and log', () => {
  const table = batchRows(rows)
  const lines = table.split('\n')
  assert.equal(lines.length, 2 + rows.length, 'header + separator + one row per host')
  assert.match(lines[0], /Result/)
  assert.match(table, /\| ok \| nas \| 0 \| 120ms \| up 61 days \| — \|/u)
  assert.match(table, /\| fail \| web-prod \| 1 \| 812ms \| grep: \/var\/log\/app\.log: No such file \| logs\/a1b2c3\.log \|/u)
})

test('batchRows keeps missing values visible instead of dropping cells', () => {
  const table = batchRows([{ alias: 'solo', ok: true, code: null, ms: 0 }])
  assert.match(table, /\| ok \| solo \| — \| 0ms \| — \| — \|/u)
})

test('batchRows escapes pipes in samples so columns stay aligned', () => {
  const table = batchRows([{ alias: 'p', ok: true, code: 0, ms: 1, sample: 'a|b' }])
  assert.ok(table.includes('a\\|b'), 'pipe is escaped for Markdown; ' + table)
})

test('summarize counts ok/failed and names the slowest host', () => {
  assert.deepEqual(summarize(rows), { total: 3, ok: 2, failed: 1, slowest: 'web-prod' })
  assert.deepEqual(summarize([]), { total: 0, ok: 0, failed: 0, slowest: undefined })
})

test('batchHeadline stays one line and reports the slowest host', () => {
  const line = batchHeadline(rows)
  assert.equal(line, '2/3 hosts ok · 1 failed · slowest web-prod 812ms')
  assert.doesNotMatch(line, /\n/u)
})

test('sampleOf picks the first non-empty line and trims long output', () => {
  assert.equal(sampleOf(''), '')
  assert.equal(sampleOf('\n\n  hello   world  \nnext'), 'hello world')
  const long = 'x'.repeat(200)
  const trimmed = sampleOf(long, 40)
  assert.equal(trimmed.length, 40)
  assert.ok(trimmed.endsWith('…'))
})
