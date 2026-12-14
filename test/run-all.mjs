#!/usr/bin/env node
/**
 * One entry point for the whole suite: `npm test`.
 *
 * Unit suites run first (fast, no sockets), then the standalone script suites,
 * then the client smoke test. The end-to-end suite is separate because it owns
 * a child process (the fake SSH server) — run it with `npm run test:e2e`.
 *
 * Exits non-zero as soon as a step fails, so CI gets a usable signal.
 */

import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')

const unitFiles = [
  'test/batch.test.js',
  'test/jobs.test.js',
  'test/docker-logs.test.js',
  'test/render.test.js',
  'test/suggest.test.js',
  'test/profiler.test.js',
  'test/telemetry-series.test.js',
]
const scripts = [
  'test/config-store.mjs',
  'test/api-ui.mjs',
  'test/secrets.mjs',
  'test/known-hosts.mjs',
  'test/redact.mjs',
  'test/client-smoke.mjs',
]

const run = (args) => {
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' })
  if (result.status !== 0) {
    console.error(`\n✗ failed: node ${args.join(' ')}`)
    process.exit(result.status ?? 1)
  }
}

console.log('▶ unit suites (node --test)')
run(['--test', ...unitFiles])

for (const script of scripts) {
  console.log(`\n▶ ${script}`)
  run([script])
}

console.log('\n✓ all offline suites passed (end-to-end: npm run test:e2e)')
