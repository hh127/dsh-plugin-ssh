// Unit tests for background jobs: descriptor rendering, list/status bookkeeping and the
// "lost when the plugin restarted" fallback, driven by a fake pool.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { HostStore } from '../src/hosts.js'
import { CommandLogger } from '../src/logger.js'
import { describeJob, JobStore, renderJobs } from '../src/jobs.js'

const cases = []
function test(name, fn) {
  cases.push({ name, fn })
}

/**
 * Minimal pool stand-in: hands back a live handle whose `done` a test can settle.
 * @param {{code?: number | null, signal?: string, timedOut?: boolean}} exit - what the job exits with.
 * @returns {{pool: object, handles: object[], settle: () => void}} fake pool plus controls.
 */
function fakePool(exit = { code: 0 }) {
  /** @type {Array<{alias: string, close: () => void, signal: (name: string) => void, done: Promise<object>, calls: object[]}>} */
  const handles = []
  /** @type {Array<() => void>} */
  const resolvers = []
  const pool = {
    start(alias, command, options) {
      const calls = { alias, command, ...options }
      const done = new Promise((resolve) => {
        resolvers.push(() => resolve(exit.code === undefined ? { code: null, timedOut: false } : { code: exit.code, signal: exit.signal, timedOut: exit.timedOut === true }))
      })
      const sink = options.sink()
      sink.write(`$ ${command}\n`)
      const handle = { alias, close() {}, signal() {}, done, calls, endSink: () => sink.end() }
      handles.push(handle)
      return Promise.resolve(handle)
    },
  }
  return {
    pool,
    handles,
    settle: () => {
      for (const handle of handles) handle.endSink()
      for (const resolve of resolvers.splice(0)) resolve()
    },
  }
}

/**
 * Build a throwaway JobStore bound to a temp DSH home.
 * @param {object} pool - fake pool.
 * @returns {Promise<{jobs: JobStore, store: HostStore, root: string}>} fixture.
 */
async function fixture(pool) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-ssh-jobs-'))
  const store = new HostStore({ homeDir: home })
  await store.ensureDirs()
  const logger = new CommandLogger({ store })
  const jobs = new JobStore({ store, pool, logger })
  return { jobs, store, root: home }
}

test('describeJob names state, command and log file', () => {
  const running = { id: 'j1', host: 'nas', command: 'make build', state: 'running', startedAt: new Date().toISOString(), logId: 'j1' }
  assert.equal(describeJob(running), 'j1 · nas · running · make build (output: logs/j1.log)')
  const exited = { ...running, state: 'exited', exitCode: 0, timedOut: true }
  assert.match(describeJob(exited), /exited 0 \(timeout\)/)
})

test('renderJobs lists one bullet per job with duration', () => {
  const text = renderJobs([
    { id: 'j1', host: 'nas', command: 'make', state: 'running', startedAt: '2026-01-01T00:00:00.000Z', durationMs: 30_000, logId: 'j1' },
    { id: 'j2', host: 'web', command: 'deploy', state: 'exited', exitCode: 2, startedAt: '2026-01-01T00:00:00.000Z', logId: 'j2' },
  ])
  assert.match(text, /- j1 nas running · 30s — make/)
  assert.match(text, /- j2 web exit 2 — deploy/)
  assert.equal(renderJobs([]), 'no background jobs')
})

test('start writes a running descriptor and status reports it', async () => {
  const { pool } = fakePool({ code: 0 })
  const { jobs, root } = await fixture(pool)
  const record = await jobs.start({ alias: 'nas', command: 'sleep 1', timeoutSeconds: 5 })
  assert.equal(record.state, 'running')
  assert.equal(record.host, 'nas')
  const status = await jobs.status(record.id)
  assert.equal(status?.state, 'running')
  assert.ok((status?.durationMs ?? -1) >= 0)
  assert.deepEqual(jobs.runningHosts(), ['nas'])
  await jobs.close()
  await rm(root, { recursive: true, force: true })
})

test('exiting marks the descriptor exited with code and duration', async () => {
  const { pool, settle } = fakePool({ code: 3, signal: 'TERM' })
  const { jobs, root } = await fixture(pool)
  const record = await jobs.start({ alias: 'nas', command: 'false' })
  settle()
  await new Promise((resolve) => setTimeout(resolve, 20))
  const status = await jobs.status(record.id)
  assert.equal(status?.state, 'exited')
  assert.equal(status?.exitCode, 3)
  assert.equal(status?.signal, 'TERM')
  assert.equal(typeof status?.durationMs, 'number')
  assert.deepEqual(jobs.runningHosts(), [])
  await rm(root, { recursive: true, force: true })
})

test('a descriptor left running after a restart is reported as lost', async () => {
  const { pool } = fakePool()
  const { jobs, root } = await fixture(pool)
  const record = await jobs.start({ alias: 'nas', command: 'long' })
  // Simulate a restart: a fresh store reading the same home sees no live handle.
  const store = new HostStore({ homeDir: root })
  const logger = new CommandLogger({ store })
  const fresh = new JobStore({ store, pool, logger })
  const listed = await fresh.list()
  const lost = listed.find((job) => job.id === record.id)
  assert.equal(lost?.state, 'exited')
  assert.match(String(lost?.error), /lost/)
  assert.equal(await fresh.kill(record.id), false)
  await jobs.close()
  await rm(root, { recursive: true, force: true })
})

test('list filters by host and caps the table', async () => {
  const { pool } = fakePool()
  const { jobs, root } = await fixture(pool)
  await jobs.start({ alias: 'nas', command: 'a' })
  await jobs.start({ alias: 'web', command: 'b' })
  await jobs.start({ alias: 'web', command: 'c' })
  const web = await jobs.list({ host: 'web', limit: 10 })
  assert.deepEqual(web.map((job) => job.command).sort(), ['b', 'c'])
  assert.equal(web[0].host, 'web')
  const capped = await jobs.list({ limit: 2 })
  assert.equal(capped.length, 2)
  await jobs.close()
  await rm(root, { recursive: true, force: true })
})

test('read returns the job log through the shared pager', async () => {
  const { pool, settle } = fakePool()
  const { jobs, root } = await fixture(pool)
  const record = await jobs.start({ alias: 'nas', command: 'echo hi' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  settle()
  await new Promise((resolve) => setTimeout(resolve, 30))
  const page = await jobs.read(record.id)
  assert.ok(page !== undefined && page.lines.join('\n').includes('echo hi'), JSON.stringify(page))
  await jobs.close()
  await rm(root, { recursive: true, force: true })
})

let passed = 0
for (const { name, fn } of cases) {
  try {
    await fn()
    passed += 1
    console.log(`  ok  ${name}`)
  } catch (error) {
    console.error(`FAIL  ${name}\n${error instanceof Error ? error.stack : String(error)}`)
    process.exitCode = 1
  }
}
console.log(`\n${passed}/${cases.length} jobs checks passed`)
if (passed !== cases.length) process.exitCode = 1
