#!/usr/bin/env node
/**
 * End-to-end suite with its own fake SSH server: `npm run test:e2e`.
 *
 * The fake server is a child process; this runner waits for its `READY <port>`
 * line, runs `test/e2e.mjs` against that port, and always tears the server
 * down. A port that is already busy usually means a stale server from an
 * earlier run — the runner reports it instead of silently reusing it, because a
 * stale server is exactly what makes tunnel/resume checks hang.
 */

import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:net'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const port = Number(process.env.SSH_TEST_PORT ?? 2229)

const free = () => new Promise((done) => {
  const probe = createServer()
  probe.once('error', () => done(false))
  probe.once('listening', () => probe.close(() => done(true)))
  probe.listen(port, '127.0.0.1')
})

if (!(await free())) {
  console.error(`✗ port ${port} is already in use — stop the old fake SSH server first`)
  process.exit(1)
}

const server = spawn(process.execPath, [
  'test/fake-ssh-server.mjs',
  '--port', String(port),
  '--key', 'test/host_key',
  '--root', 'test/.sftp-root',
  '--password', 'e2e-password',
], { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] })

const ready = await new Promise((done) => {
  let buffer = ''
  const timer = setTimeout(() => done(false), 10_000)
  server.stdout.on('data', (chunk) => {
    buffer += String(chunk)
    if (buffer.includes('READY ')) {
      clearTimeout(timer)
      done(true)
    }
  })
  server.once('exit', () => {
    clearTimeout(timer)
    done(false)
  })
})

if (!ready) {
  server.kill()
  console.error('✗ fake SSH server did not become ready')
  process.exit(1)
}

const result = spawnSync(process.execPath, ['test/e2e.mjs', '--port', String(port)], { cwd: root, stdio: 'inherit' })
server.kill()
process.exit(result.status ?? 1)
