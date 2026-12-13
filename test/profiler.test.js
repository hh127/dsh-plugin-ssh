// Unit tests for probe parsing and the light/full profile merge.
import assert from 'node:assert/strict'
import { buildProfile, mergeLightProfile, parseProbe, probeScript } from '../src/profiler.js'

const cases = []
function test(name, fn) {
  cases.push({ name, fn })
}

const HOST = { alias: 'nas', host: '192.168.1.10', user: 'root', note: '' }

const FULL_OUTPUT = [
  '@@SCOPE@@full',
  '@@OS@@debian|12|Debian GNU/Linux 12 (bookworm)',
  '@@KERNEL@@6.1.0-18-amd64',
  '@@ARCH@@x86_64',
  '@@HOST@@nas',
  '@@UP@@86400',
  '@@CORES@@8',
  '@@CPUMODEL@@AMD Ryzen 7',
  '@@LOAD@@0.42 0.31 0.28',
  '@@MEM@@16777216 8388608',
  '@@DISK@@/|1000000|61 /mnt/data|2000000|88 ',
  '@@DOCKERV@@24.0.7',
  '@@CONTAINERS@@11/12',
  '@@PROJECTS@@immich ',
  '@@COMPOSEFILES@@/opt/immich/compose.yml ',
  '@@DONE@@ok',
].join('\n')

const LIGHT_OUTPUT = [
  '@@SCOPE@@light',
  '@@OS@@||',
  '@@KERNEL@@6.1.0-18-amd64',
  '@@ARCH@@x86_64',
  '@@HOST@@nas',
  '@@UP@@172800',
  '@@CORES@@8',
  '@@CPUMODEL@@AMD Ryzen 7',
  '@@LOAD@@1.10 0.90 0.70',
  '@@MEM@@16777216 4194304',
  '@@DONE@@ok',
].join('\n')

test('parseProbe reads @@KEY@@value lines and ignores noise', () => {
  const raw = parseProbe(`${FULL_OUTPUT}\nsome unrelated warning\n`)
  assert.equal(raw.SCOPE, 'full')
  assert.equal(raw.DOCKERV, '24.0.7')
  assert.equal(raw.DONE, 'ok')
  assert.equal(raw.unrelated, undefined)
})

test('probeScript requests light scope with a leading assignment', () => {
  assert.match(probeScript('light'), /^SCOPE=light\n/)
  assert.ok(probeScript('full').includes('p DONE ok'))
  assert.ok(!probeScript('full').startsWith('SCOPE=light'))
})

test('buildProfile marks a light probe as partial', () => {
  const light = buildProfile(HOST, parseProbe(LIGHT_OUTPUT))
  assert.equal(light.partial, true)
  assert.equal(light.uptimeSeconds, 172_800)
  const full = buildProfile(HOST, parseProbe(FULL_OUTPUT))
  assert.equal(full.partial, false)
  assert.equal(full.disk.mounts.length, 2)
})

test('mergeLightProfile refreshes counters and keeps disk/docker', () => {
  const previous = buildProfile(HOST, parseProbe(FULL_OUTPUT))
  const light = buildProfile(HOST, parseProbe(LIGHT_OUTPUT))
  const merged = mergeLightProfile(previous, light)
  assert.equal(merged.uptimeSeconds, 172_800, 'uptime comes from the light probe')
  assert.deepEqual(merged.cpu.load, [1.1, 0.9, 0.7])
  assert.equal(merged.memory.usedPct, 75)
  assert.equal(merged.disk.rootUsedPct, 61, 'disk survives a light refresh')
  assert.equal(merged.disk.mounts.length, 2)
  assert.equal(merged.docker.running, 11)
  assert.equal(merged.docker.total, 12)
  assert.equal(merged.os.pretty, 'Debian GNU/Linux 12 (bookworm)')
  assert.equal(merged.partial, false)
  assert.equal(merged.lastFullAt, previous.updatedAt)
  assert.equal(merged.updatedAt, light.updatedAt)
})

test('mergeLightProfile keeps previous cores when the light probe lost them', () => {
  const previous = buildProfile(HOST, parseProbe(FULL_OUTPUT))
  const light = buildProfile(HOST, parseProbe(LIGHT_OUTPUT))
  light.cpu.cores = 0
  light.memory.totalMb = 0
  light.hostname = ''
  const merged = mergeLightProfile(previous, light)
  assert.equal(merged.cpu.cores, 8)
  assert.equal(merged.memory.totalMb, 16_384)
  assert.equal(merged.hostname, 'nas')
})

test('mergeLightProfile does not mutate its inputs', () => {
  const previous = buildProfile(HOST, parseProbe(FULL_OUTPUT))
  const light = buildProfile(HOST, parseProbe(LIGHT_OUTPUT))
  const snapshot = JSON.stringify(light)
  mergeLightProfile(previous, light)
  assert.equal(JSON.stringify(light), snapshot)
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
console.log(`\n${passed}/${cases.length} profiler checks passed`)
if (passed !== cases.length) process.exitCode = 1
