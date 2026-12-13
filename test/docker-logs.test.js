import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { HostStore } from '../src/hosts.js'
import { CommandLogger } from '../src/logger.js'
import { DockerService } from '../src/docker.js'

/**
 * A fake pool whose `exec` writes straight to the spill sink and reports overflow.
 * @param {string[]} lines - stdout lines to produce.
 * @returns {{exec: Function, calls: Array<{command: string, hasSink: boolean}>}} pool stub.
 */
function fakePool(lines) {
  const calls = []
  return {
    calls,
    exec: async (_alias, command, options = {}) => {
      const text = lines.join('\n') + '\n'
      // Emulate pool.exec: below the 4 KB spill threshold the sink is never created.
      const spills = text.length > 4096
      calls.push({ command, hasSink: options.sink !== undefined && spills })
      if (spills && options.sink !== undefined) {
        const sink = options.sink()
        await new Promise((resolve) => sink.end(text, () => resolve(undefined)))
        return { stdout: '', stderr: '', code: 0, overflowed: true, totalBytes: text.length, command }
      }
      return { stdout: text, stderr: '', code: 0, overflowed: false, totalBytes: text.length, command }
    },
  }
}

/**
 * Build a logger over a throwaway store.
 * @returns {Promise<{logger: CommandLogger, cleanup: () => Promise<void>}>} logger and teardown.
 */
async function makeLogger() {
  const home = await mkdtemp(join(tmpdir(), 'dsh-ssh-docker-'))
  const store = new HostStore({ homeDir: home })
  await store.ensureDirs()
  return {
    logger: new CommandLogger({ store }),
    cleanup: () => rm(home, { recursive: true, force: true }),
  }
}

test('docker logs spills through the stream sink and returns an excerpt', async () => {
  const { logger, cleanup } = await makeLogger()
  try {
    const lines = Array.from({ length: 300 }, (_value, index) => `container line ${index}`)
    const pool = fakePool(lines)
    const docker = new DockerService({ pool, logger })
    const result = await docker.logs('nas', { container: 'web' })
    assert.equal(pool.calls[0].hasSink, true)
    assert.equal(pool.calls[0].command.includes('--tail 100 --timestamps'), true)
    assert.equal(typeof result.logId, 'string')
    assert.equal(result.totalLines, 300)
    assert.match(result.text, /container line 0/u)
    assert.match(result.text, /container line 299/u)
    assert.match(result.text, /omitted/u)
    const reread = await logger.readLog(result.logId, { maxLines: 400 })
    assert.equal(reread.totalLines, 300)
  } finally {
    await cleanup()
  }
})

test('docker logs stays inline for small output and bypasses the sink', async () => {
  const { logger, cleanup } = await makeLogger()
  try {
    const pool = fakePool(['only line', 'second line'])
    const docker = new DockerService({ pool, logger })
    const result = await docker.logs('nas', { container: 'web' })
    assert.equal(pool.calls[0].hasSink, false)
    assert.equal(result.logId, undefined)
    assert.match(result.text, /only line/u)
  } finally {
    await cleanup()
  }
})

test('docker logs honours timestamps=false and since', async () => {
  const { logger, cleanup } = await makeLogger()
  try {
    const pool = fakePool(['one'])
    const docker = new DockerService({ pool, logger })
    await docker.logs('nas', { container: 'web', timestamps: false, since: '10m' })
    assert.equal(pool.calls[0].command.includes('--timestamps'), false)
    assert.match(pool.calls[0].command, /--since "10m"/u)
  } finally {
    await cleanup()
  }
})

test('docker logs works without a logger (no spill)', async () => {
  const pool = fakePool(['alpha', 'beta'])
  const docker = new DockerService({ pool })
  const result = await docker.logs('nas', { container: 'web' })
  assert.equal(pool.calls[0].hasSink, false)
  assert.match(result.text, /alpha/u)
})
