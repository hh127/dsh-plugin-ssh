/**
 * Unit tests for `src/known-hosts.js`: fingerprint parsing, TOFU trust,
 * mismatch detection, forget/clear and corrupt-store recovery.
 *
 * Runs against a throwaway directory, no network involved.
 */

import { mkdtemp, readFile, rm as removeDir, writeFile, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { KnownHosts, algorithmOf, fingerprintOf, parseFingerprint } = await import('../src/known-hosts.js')

let pass = 0
let fail = 0
function check(name, condition, detail) {
  if (condition) { pass += 1; console.log(`PASS  ${name}`) }
  else { fail += 1; console.log(`FAIL  ${name}${detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`) }
}

/**
 * Build a synthetic SSH host-key blob in wire format.
 * @param {string} algo - key algorithm.
 * @param {Buffer} material - key bytes.
 * @returns {Buffer} wire-format blob.
 */
function keyBlob(algo, material) {
  const algoBuffer = Buffer.from(algo, 'utf8')
  const parts = [Buffer.alloc(4), algoBuffer, Buffer.alloc(4), material]
  parts[0].writeUInt32BE(algoBuffer.length, 0)
  parts[2].writeUInt32BE(material.length, 0)
  return Buffer.concat(parts)
}

const dir = await mkdtemp(join(tmpdir(), 'dsh-ssh-known-hosts-'))
const path = join(dir, 'known_hosts.json')
const store = new KnownHosts({ path, policy: 'tofu' })

// ------------------------------------------------------------ fingerprints
const keyA = keyBlob('ssh-ed25519', Buffer.from('a'.repeat(32)))
const keyB = keyBlob('ssh-ed25519', Buffer.from('b'.repeat(32)))
const rsa = keyBlob('ssh-rsa', Buffer.from('c'.repeat(64)))

check('algorithmOf ed25519', algorithmOf(keyA) === 'ssh-ed25519', algorithmOf(keyA))
check('algorithmOf rsa', algorithmOf(rsa) === 'ssh-rsa', algorithmOf(rsa))
check('fingerprint has SHA256 scheme', fingerprintOf(keyA).startsWith('SHA256:'), fingerprintOf(keyA))
check('fingerprint is stable', fingerprintOf(keyA) === fingerprintOf(keyA))
check('fingerprint differs per key', fingerprintOf(keyA) !== fingerprintOf(keyB))
check('fingerprint has no padding', !fingerprintOf(keyA).endsWith('='), fingerprintOf(keyA))
check('parseFingerprint keeps bare hash', parseFingerprint(fingerprintOf(keyA)) === fingerprintOf(keyA))
check('parseFingerprint adds scheme', parseFingerprint('AbCdEf') === 'SHA256:AbCdEf', parseFingerprint('AbCdEf'))

// ------------------------------------------------------------ policy
check('default policy is tofu', store.policy === 'tofu', store.policy)
store.setPolicy('strict')
check('setPolicy accepts strict', store.policy === 'strict', store.policy)
store.setPolicy('bogus')
check('setPolicy ignores unknown', store.policy === 'strict', store.policy)
store.setPolicy('tofu')

// ------------------------------------------------------------ TOFU flow
await store.load()
const first = store.check('nas', '192.168.1.10', 22, keyA)
check('unknown key is new', first.state === 'new', first.state)
check('pending key recorded', store.pendingOf('nas')?.fingerprint === first.fingerprint, store.pendingOf('nas'))

const trusted = await store.trust({ alias: 'nas', host: '192.168.1.10', port: 22, algo: 'ssh-ed25519', fingerprint: first.fingerprint })
check('trust returns record', trusted.fingerprint === first.fingerprint, trusted)
check('store file written', (await readFile(path, 'utf8')).includes('"nas"'))
check('lookup returns record', store.lookup('nas')?.fingerprint === first.fingerprint)

const after = store.check('nas', '192.168.1.10', 22, keyA)
check('same key is ok', after.state === 'ok', after.state)

const changed = store.check('nas', '192.168.1.10', 22, keyB)
check('changed key is mismatch', changed.state === 'mismatch', changed.state)
check('mismatch carries expected key', changed.record?.fingerprint === first.fingerprint, changed.record)

const moved = store.check('nas', '192.168.1.11', 22, keyA)
check('moved host is mismatch', moved.state === 'mismatch', moved.state)

// ------------------------------------------------------------ persistence
const reloaded = new KnownHosts({ path })
await reloaded.load()
check('trusted key survives reload', reloaded.lookup('nas')?.fingerprint === first.fingerprint, reloaded.lookup('nas'))
check('list has one entry', reloaded.list().length === 1, reloaded.list())

// ------------------------------------------------------------ forget / clear
check('forget existing', (await reloaded.forget('nas')) === true)
check('forget missing', (await reloaded.forget('nas')) === false)
check('record gone after forget', reloaded.lookup('nas') === undefined)
await reloaded.trust({ alias: 'web', host: '10.0.0.2', port: 2222, algo: 'ssh-rsa', fingerprint: parseFingerprint(fingerprintOf(rsa)) })
check('clear removes all', (await reloaded.clear()).length === 1, reloaded.list())

// ------------------------------------------------------------ corrupt store
await writeFile(path, '{ not json', 'utf8')
const recovered = new KnownHosts({ path })
await recovered.load()
check('corrupt store resets', recovered.list().length === 0, recovered.list())
let backupExists = true
try { await access(`${path}.bad`) } catch { backupExists = false }
check('corrupt store is backed up', backupExists)

await removeDir(dir, { recursive: true, force: true })

console.log(`\n${pass} passed, ${fail} failed`)
if (fail > 0) process.exitCode = 1
