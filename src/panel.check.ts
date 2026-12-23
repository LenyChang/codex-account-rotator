import { defineCheck } from 'orca/testing'
import type { RotatorStatus } from './protocol'

const A = 'aaaaaaaa-1111-4111-8111-111111111111'
const B = 'bbbbbbbb-2222-4222-8222-222222222222'

const atThreshold: RotatorStatus = {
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
  busy: false
}

export default defineCheck({
  paused: { settings: { enabled: false } },
  'at threshold': {
    settings: { enabled: false },
    requests: { 'rotator.status': atThreshold }
  },
  'no accounts': {
    settings: { enabled: false },
    requests: {
      'rotator.status': {
        ...atThreshold,
        accounts: [],
        activePercent: null,
        thresholdReached: false,
        nextAccountId: null
      }
    }
  }
})
