// Unit tests for the fix-hint rules attached to tool failures.
import assert from 'node:assert/strict'
import { suggest, withSuggest } from '../src/suggest.js'
import { SshError } from '../src/pool.js'

const cases = []
function test(name, fn) {
  cases.push({ name, fn })
}

test('missing keyPath points at hosts.yaml and the env alternatives', () => {
  const hint = suggest(new SshError('host "nas" points keyPath at "/x"', 'SSH_NO_KEY_FILE'))
  assert.match(hint, /keyPath/)
  assert.match(hint, /passwordEnv/)
})

test('host key problems point at ssh_host trust', () => {
  assert.match(suggest(new SshError('not trusted', 'SSH_HOST_KEY_UNKNOWN')), /trust/)
  assert.match(suggest(new SshError('changed', 'SSH_HOST_KEY_MISMATCH')), /MITM|trust/)
})

test('timeouts warn about blocking interactive commands', () => {
  assert.match(suggest(new SshError('command timed out', 'SSH_TIMEOUT')), /tail -f|interactive/)
})

test('busy hosts suggest serialising or raising the limit', () => {
  assert.match(suggest(new SshError('busy', 'SSH_BUSY')), /maxChannelsPerHost/)
})

test('missing docker CLI is recognised from exit 127 output', () => {
  const hint = suggest(new SshError('docker ps exited 127: sh: 1: docker: not found', 'DOCKER_FAILED'))
  assert.match(hint, /not on this SSH session PATH|install docker/)
})

test('docker socket permission is recognised', () => {
  const hint = suggest(new SshError('permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock'))
  assert.match(hint, /usermod -aG docker/)
})

test('missing remote binary is recognised from command-not-found text', () => {
  assert.match(suggest(new SshError('sh: 1: nginx: not found')), /command -v/)
})

test('full disk is recognised', () => {
  assert.match(suggest(new SshError('write failed: No space left on device')), /df -h/)
})

test('unknown failures produce no hint', () => {
  assert.equal(suggest(new Error('something odd happened')), undefined)
  assert.equal(suggest('not an error'), undefined)
})

test('withSuggest appends exactly one hint line and keeps the code', () => {
  const error = new SshError('connection refused', 'ECONNREFUSED')
  const first = withSuggest(error)
  assert.equal(first, error)
  assert.equal(error.code, 'ECONNREFUSED')
  assert.match(error.message, /\nHint: /)
  const before = error.message
  withSuggest(error)
  withSuggest(error)
  assert.equal(error.message, before, 'hint must not be appended twice')
})

test('withSuggest leaves unknown errors untouched', () => {
  const error = new Error('plain failure')
  assert.equal(withSuggest(error).message, 'plain failure')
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
console.log(`\n${passed}/${cases.length} suggest checks passed`)
if (passed !== cases.length) process.exitCode = 1
