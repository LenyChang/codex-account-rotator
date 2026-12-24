import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'

test('reports a paused status without touching the CLI', async () => {
  const host = mockHost({
    settings: { enabled: false },
    results: { 'statusBar.update': () => ({ ok: true }) }
  })
  const worker = await mountWorker(main, { host })
  const status = await worker.request('rotator.status')
  assert.equal(status.enabled, false)
  assert.equal(status.thresholdPercent, 60)
  assert.equal(status.window, 'session')
  assert.equal(status.providers.length, 0)
  assert.equal(worker.refusals.length, 0)
  assert.ok(worker.posts.some((post) => post.event === 'rotator.changed'))
  await worker.deactivate()
})

test('a paused refresh stays paused and keeps the status bar in sync', async () => {
  const host = mockHost({
    settings: { enabled: false },
    results: { 'statusBar.update': () => ({ ok: true }) }
  })
  const worker = await mountWorker(main, { host })
  const status = await worker.request('rotator.refresh')
  assert.equal(status.enabled, false)
  assert.equal(status.lastError, null)
  assert.equal(host.callsOf('statusBar.update').length > 0, true)
  assert.equal(worker.refusals.length, 0)
  await worker.deactivate()
})
