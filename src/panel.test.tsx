import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { RotatorStatus } from './protocol'

const A = 'aaaaaaaa-1111-4111-8111-111111111111'
const B = 'bbbbbbbb-2222-4222-8222-222222222222'

function status(overrides: Partial<RotatorStatus> = {}): RotatorStatus {
  return {
    enabled: true,
    thresholdPercent: 60,
    window: 'session',
    waitForIdle: true,
    pollSeconds: 60,
    notify: true,
    activeAccountId: A,
    accounts: [
      {
        id: A,
        shortId: 'aaaaaa',
        label: 'Personal (Plus)',
        managed: true,
        active: true,
        sessionPercent: 60,
        weeklyPercent: 20,
        sessionResetsAt: 0,
        weeklyResetsAt: 0,
        status: 'ok',
        updatedAt: 1
      },
      {
        id: B,
        shortId: 'bbbbbb',
        label: 'Personal (Plus)',
        managed: true,
        active: false,
        sessionPercent: 10,
        weeklyPercent: 5,
        sessionResetsAt: 0,
        weeklyResetsAt: 0,
        status: 'ok',
        updatedAt: 1
      }
    ],
    activePercent: 60,
    thresholdReached: true,
    nextAccountId: B,
    workingAgents: 0,
    lastSwitch: null,
    lastError: null,
    lastCheckedAt: 1,
    busy: false,
    ...overrides
  }
}

test('shows the active account and threshold state', async () => {
  const host = mockHost({
    results: { 'statusBar.update': () => ({ ok: true }) },
    requests: {
      'rotator.status': status(),
      'rotator.refresh': status(),
      'rotator.switchNow': status({ thresholdReached: false, nextAccountId: null, lastSwitch: { at: 10, from: A, to: B } })
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: '60% · 5-hour' }))
  assert.ok(view.find({ text: 'Threshold reached; the next eligible account is queued.' }))
  assert.ok(view.find({ text: 'Personal (Plus)' }))
  assert.equal(view.refusals.length, 0)
  assert.deepEqual(view.errors, [])

  await view.press({ text: 'Switch now' })
  assert.ok(view.find({ text: /Last switch:/ }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('shows the idle wait and disables switching with no other account', async () => {
  const host = mockHost({
    results: { 'statusBar.update': () => ({ ok: true }) },
    requests: {
      'rotator.status': status({
        workingAgents: 2,
        accounts: [status().accounts[0]]
      })
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: 'Waiting for 2 working agents to finish before switching.' }))
  const button = view.find({ role: 'button', text: 'Switch now' })
  assert.ok(button)
  assert.equal(button?.disabled, true)
  await view.unmount()
})
