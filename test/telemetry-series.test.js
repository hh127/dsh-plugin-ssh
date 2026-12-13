/**
 * Telemetry series persistence.
 *
 * The console keeps a rolling CPU/RAM series per host; these tests pin the
 * sidecar contract that lets the trend survive a restart instead of starting
 * from an empty chart every time the page is reloaded.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Telemetry } from '../src/telemetry.js'

/** Minimal HostStore stand-in: only the profile paths are used here. */
function fakeStore(dir) {
  return {
    profilesDir: dir,
    profilePath: (alias) => join(dir, `${alias}.json`),
    seriesPath(alias) { return join(dir, `${alias}.series.json`) },
    readProfile: async () => undefined,
  }
}

/** Telemetry wired without a pool: nothing here opens a connection. */
const makeTelemetry = (store) => new Telemetry({ pool: {}, store })

const withDir = async (run) => {
  const dir = await mkdtemp(join(tmpdir(), 'ssh-series-'))
  try {
    return await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('the series sidecar lives next to the profile', async () => {
  await withDir(async (dir) => {
    const telemetry = makeTelemetry(fakeStore(dir))
    assert.equal(telemetry.seriesPath('nas'), join(dir, 'nas.series.json'))
  })
})

test('persistSeries writes the rolling points', async () => {
  await withDir(async (dir) => {
    const telemetry = makeTelemetry(fakeStore(dir))
    const points = [{ at: '2026-12-14T00:00:00.000Z', cpu: 12, mem: 40 }]
    await telemetry.persistSeries('nas', points)
    const parsed = JSON.parse(await readFile(join(dir, 'nas.series.json'), 'utf8'))
    assert.equal(parsed.alias, 'nas')
    assert.deepEqual(parsed.points, points)
  })
})

test('persistSeries is throttled between samples', async () => {
  await withDir(async (dir) => {
    const telemetry = makeTelemetry(fakeStore(dir))
    const first = [{ at: '2026-12-14T00:00:00.000Z', cpu: 10, mem: 30 }]
    const second = [{ at: '2026-12-14T00:00:08.000Z', cpu: 90, mem: 80 }]
    await telemetry.persistSeries('nas', first)
    await telemetry.persistSeries('nas', second)
    const parsed = JSON.parse(await readFile(join(dir, 'nas.series.json'), 'utf8'))
    assert.deepEqual(parsed.points, first)
  })
})

test('a fresh instance hydrates the series, capped at sixty points', async () => {
  await withDir(async (dir) => {
    const points = Array.from({ length: 70 }, (_, index) => ({ at: `2026-12-14T00:00:${String(index).padStart(2, '0')}.000Z`, cpu: index, mem: index }))
    await writeFile(join(dir, 'nas.series.json'), JSON.stringify({ version: 1, alias: 'nas', points }), 'utf8')
    const telemetry = makeTelemetry(fakeStore(dir))
    const hydrated = await telemetry.hydrateSeries('nas')
    assert.equal(hydrated.length, 60)
    assert.equal(hydrated[0].cpu, 10)
    assert.equal(hydrated[59].cpu, 69)
  })
})

test('a corrupt sidecar leaves the trend empty instead of throwing', async () => {
  await withDir(async (dir) => {
    await writeFile(join(dir, 'nas.series.json'), 'not json{{', 'utf8')
    const telemetry = makeTelemetry(fakeStore(dir))
    assert.deepEqual(await telemetry.hydrateSeries('nas'), [])
    // The host is still usable: the next sample starts a new series.
    await telemetry.persistSeries('nas', [{ at: '2026-12-14T00:00:00.000Z', cpu: 1, mem: 2 }])
    const parsed = JSON.parse(await readFile(join(dir, 'nas.series.json'), 'utf8'))
    assert.equal(parsed.points.length, 1)
  })
})
