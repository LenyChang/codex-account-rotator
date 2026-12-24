import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { ProviderStatus, RotatorStatus } from './protocol'

const A = 'aaaaaaaa-1111-4111-8111-111111111111'
const B = 'bbbbbbbb-2222-4222-8222-222222222222'
const C = 'cccccccc-3333-4333-8333-333333333333'
const D = 'dddddddd-4444-4444-8444-444444444444'

function codexProvider(overrides: Partial<ProviderStatus> = {}): ProviderStatus {
  return {
    provider: 'codex',
    label: 'Codex',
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
    lastSwitch: null,
    ...overrides
  }
}

function claudeProvider(): ProviderStatus {
  return {
    provider: 'claude',
    label: 'Claude',
    activeAccountId: C,
    accounts: [
      {
        id: C,
        shortId: 'cccccc',
        label: 'Claude Max',
        managed: true,
        active: true,
        sessionPercent: 70,
        weeklyPercent: 10,
        sessionResetsAt: 0,
        weeklyResetsAt: 0,
        status: 'ok',
        updatedAt: 1
      },
      {
        id: D,
        shortId: 'dddddd',
        label: 'Claude Team',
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
    activePercent: 70,
    thresholdReached: true,
    nextAccountId: D,
    lastSwitch: null
  }
}

function status(overrides: Partial<RotatorStatus> = {}): RotatorStatus {
  return {
    enabled: true,
    thresholdPercent: 60,
    window: 'session',
    providerFilter: 'all',
    waitForIdle: true,
    pollSeconds: 60,
    notify: true,
    providers: [codexProvider(), claudeProvider()],
    workingAgents: 0,
    lastError: null,
    lastCheckedAt: 1,
    busy: false,
    ...overrides
  }
}

test('shows every provider and can switch one provider now', async () => {
  const switched = status({
    providers: [
      codexProvider({
        thresholdReached: false,
        nextAccountId: null,
        lastSwitch: { provider: 'codex', at: 10, from: A, to: B }
      }),
      claudeProvider()
    ]
  })
  const host = mockHost({
    results: { 'statusBar.update': () => ({ ok: true }) },
    requests: {
      'rotator.status': status(),
      'rotator.refresh': status(),
      'rotator.switchNow': () => switched
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: '60% · 5-hour' }))
  assert.ok(view.find({ text: 'Threshold reached; the next eligible account is queued.' }))
  assert.ok(view.find({ text: 'Personal (Plus)' }))
  assert.ok(view.find({ text: 'Claude Max' }))
  assert.equal(view.refusals.length, 0)
  assert.deepEqual(view.errors, [])

  await view.press({ text: 'Switch Codex now' })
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
        providers: [codexProvider({ accounts: [codexProvider().accounts[0]] })]
      })
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: 'Waiting for 2 working agents to finish before switching.' }))
  const button = view.find({ role: 'button', text: 'Switch Codex now' })
  assert.ok(button)
  assert.equal(button?.disabled, true)
  await view.unmount()
})
