import { defineCheck } from 'orca/testing'
import type { ProviderStatus, RotatorStatus } from './protocol'

const A = 'aaaaaaaa-1111-4111-8111-111111111111'
const B = 'bbbbbbbb-2222-4222-8222-222222222222'
const C = 'cccccccc-3333-4333-8333-333333333333'
const D = 'dddddddd-4444-4444-8444-444444444444'

const codex: ProviderStatus = {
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
      usageWarning: null,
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
      usageWarning: null,
      updatedAt: 1
    }
  ],
  activePercent: 60,
  thresholdReached: true,
  nextAccountId: B,
  lastSwitch: null
}

const claude: ProviderStatus = {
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
      usageWarning: null,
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
      usageWarning: null,
      updatedAt: 1
    }
  ],
  activePercent: 70,
  thresholdReached: true,
  nextAccountId: D,
  lastSwitch: null
}

const atThreshold: RotatorStatus = {
  enabled: true,
  thresholdPercent: 60,
  window: 'session',
  providerFilter: 'all',
  pollSeconds: 60,
  notify: true,
  providers: [codex, claude],
  workingAgents: 0,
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
        providers: []
      }
    }
  }
})
