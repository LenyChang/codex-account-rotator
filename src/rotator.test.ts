import { assert, test } from 'orca/testing'
import {
  accountPercent,
  chooseNextAccount,
  DEFAULT_SETTINGS,
  enabledProviders,
  nextManagedAccount,
  normalizeSettings,
  parseAccountList,
  selectArgs,
  shouldSwitch,
  SYSTEM_ACCOUNT_ID
} from './rotator'
import type { ProviderStatus, RotatorStatus } from './protocol'

const A = 'aaaaaaaa-1111-4111-8111-111111111111'
const B = 'bbbbbbbb-2222-4222-8222-222222222222'
const C = 'cccccccc-3333-4333-8333-333333333333'
const D = 'dddddddd-4444-4444-8444-444444444444'
const E = 'eeeeeeee-5555-4555-8555-555555555555'
const F = 'ffffffff-6666-4666-8666-666666666666'
const G = '77777777-7777-4777-8777-777777777777'
const NOW = 1_000_000
const FUTURE = NOW + 3_600_000

function reading(session: number, weekly = 0) {
  return {
    status: 'ok',
    session: { usedPercent: session, resetsAt: FUTURE },
    weekly: { usedPercent: weekly, resetsAt: FUTURE },
    updatedAt: NOW
  }
}

function rawList(options: { codexSession?: number; claudeSession?: number; antigravitySession?: number } = {}) {
  return {
    result: {
      codex: {
        accounts: [
          { id: A, workspaceLabel: 'Personal (Plus)', email: 'a@example.com' },
          { id: B, workspaceLabel: 'Personal (Plus)', email: 'b@example.com' }
        ],
        activeAccountId: A
      },
      claude: {
        accounts: [
          { id: C, workspaceLabel: 'Claude Max', email: 'c@example.com' },
          { id: D, workspaceLabel: 'Claude Team', email: 'd@example.com' }
        ],
        activeAccountId: C
      },
      antigravity: {
        accounts: [
          { id: E, email: 'e@example.com' },
          { id: F, email: 'f@example.com' }
        ],
        activeAccountId: E
      },
      opencode: {
        accounts: [{ id: G, label: 'OpenCode Work' }],
        activeAccountId: G
      },
      devin: { accounts: [], activeAccountId: null },
      rateLimits: {
        codex: reading(options.codexSession ?? 60, 20),
        inactiveCodexAccounts: [{ accountId: B, rateLimits: reading(10, 5), updatedAt: NOW }],
        claude: reading(options.claudeSession ?? 70, 10),
        inactiveClaudeAccounts: [{ accountId: D, rateLimits: reading(10, 5), updatedAt: NOW }],
        antigravity: reading(options.antigravitySession ?? 80, 30),
        antigravityAccounts: [
          { accountId: E, active: true, rateLimits: reading(options.antigravitySession ?? 80, 30) },
          { accountId: F, active: false, rateLimits: reading(5, 0) }
        ]
      }
    }
  }
}

function provider(providers: ProviderStatus[], name: string): ProviderStatus {
  const found = providers.find((entry) => entry.provider === name)
  assert.ok(found, `missing provider ${name}`)
  return found
}

test('defaults are 60% on the 5-hour window, all providers, wait for idle, poll every 60s', () => {
  assert.deepEqual(normalizeSettings({}), DEFAULT_SETTINGS)
  assert.equal(DEFAULT_SETTINGS.thresholdPercent, 60)
  assert.equal(DEFAULT_SETTINGS.window, 'session')
  assert.equal(DEFAULT_SETTINGS.providerFilter, 'all')
  assert.equal(DEFAULT_SETTINGS.waitForIdle, true)
})

test('settings clamp threshold to 1–99 and poll to 15–3600 seconds', () => {
  const s = normalizeSettings({ thresholdPercent: 0, window: 'monthly', pollSeconds: 1, waitForIdle: 'yes' })
  assert.equal(s.thresholdPercent, 1)
  assert.equal(s.window, 'session')
  assert.equal(s.pollSeconds, 15)
  assert.equal(s.waitForIdle, true)
  assert.equal(normalizeSettings({ thresholdPercent: 100 }).thresholdPercent, 99)
})

test('provider filter supports all, a subset, and ignores unknown names', () => {
  assert.deepEqual(enabledProviders(DEFAULT_SETTINGS), ['codex', 'claude', 'antigravity', 'opencode', 'devin'])
  const subset = normalizeSettings({ providers: 'claude, codex, unknown' })
  assert.deepEqual(enabledProviders(subset), ['codex', 'claude'])
})

test('parses Codex, Claude, Antigravity and usage-less managed providers without emails', () => {
  const parsed = parseAccountList(rawList(), DEFAULT_SETTINGS, NOW)
  assert.equal(parsed.providers.length, 4)
  assert.equal(parsed.providers.some((entry) => entry.provider === 'devin'), false)
  assert.equal(JSON.stringify(parsed).includes('@example.com'), false)

  const codex = provider(parsed.providers, 'codex')
  assert.equal(codex.activePercent, 60)
  assert.equal(codex.thresholdReached, true)
  assert.equal(codex.nextAccountId, B)

  const claude = provider(parsed.providers, 'claude')
  assert.equal(claude.activePercent, 70)
  assert.equal(claude.nextAccountId, D)

  const antigravity = provider(parsed.providers, 'antigravity')
  assert.equal(antigravity.activePercent, 80)
  assert.equal(antigravity.nextAccountId, F)

  const opencode = provider(parsed.providers, 'opencode')
  assert.equal(opencode.activePercent, null)
  assert.equal(opencode.thresholdReached, false)
  assert.equal(opencode.nextAccountId, null)
})

test('below threshold does not switch; at or above it skips ineligible accounts', () => {
  const below = parseAccountList(rawList({ codexSession: 59 }), DEFAULT_SETTINGS, NOW)
  const codex = provider(below.providers, 'codex')
  assert.equal(codex.thresholdReached, false)
  assert.equal(codex.nextAccountId, null)

  const raw = rawList({ codexSession: 60 })
  raw.result.rateLimits.inactiveCodexAccounts[0].rateLimits = reading(60, 0)
  const allHigh = provider(parseAccountList(raw, DEFAULT_SETTINGS, NOW).providers, 'codex')
  assert.equal(allHigh.thresholdReached, true)
  assert.equal(allHigh.nextAccountId, null)
})

test('round-robins in account-list order and wraps around', () => {
  const raw = rawList({ codexSession: 70 })
  raw.result.codex.activeAccountId = B
  raw.result.rateLimits.codex = reading(70, 0)
  raw.result.rateLimits.inactiveCodexAccounts = [{ accountId: A, rateLimits: reading(10, 0), updatedAt: NOW }]
  assert.equal(provider(parseAccountList(raw, DEFAULT_SETTINGS, NOW).providers, 'codex').nextAccountId, A)

  const wrap = rawList({ codexSession: 70 })
  wrap.result.codex.activeAccountId = B
  wrap.result.rateLimits.codex = reading(70, 0)
  wrap.result.rateLimits.inactiveCodexAccounts = [
    { accountId: A, rateLimits: reading(10, 0), updatedAt: NOW },
    { accountId: B, rateLimits: reading(70, 0), updatedAt: NOW }
  ]
  assert.equal(provider(parseAccountList(wrap, DEFAULT_SETTINGS, NOW).providers, 'codex').nextAccountId, A)
})

test('system default can switch to the first managed account', () => {
  const raw = rawList()
  raw.result.codex.activeAccountId = null as unknown as string
  raw.result.rateLimits.codex = reading(70, 0)
  raw.result.rateLimits.inactiveCodexAccounts = [
    { accountId: A, rateLimits: reading(10, 0), updatedAt: NOW },
    { accountId: B, rateLimits: reading(10, 0), updatedAt: NOW }
  ]
  const codex = provider(parseAccountList(raw, DEFAULT_SETTINGS, NOW).providers, 'codex')
  assert.equal(codex.activeAccountId, SYSTEM_ACCOUNT_ID)
  assert.equal(codex.accounts[0].id, SYSTEM_ACCOUNT_ID)
  assert.equal(codex.nextAccountId, A)
  assert.equal(nextManagedAccount(codex.accounts, SYSTEM_ACCOUNT_ID), A)
})

test('weekly window uses weekly percentages', () => {
  const settings = { ...DEFAULT_SETTINGS, window: 'weekly' as const, thresholdPercent: 30 }
  const codex = provider(parseAccountList(rawList(), settings, NOW).providers, 'codex')
  assert.equal(codex.activePercent, 20)
  assert.equal(codex.thresholdReached, false)
  assert.equal(accountPercent(codex.accounts[0], 'weekly'), 20)
})

test('a reset window is treated as zero usage', () => {
  const raw = rawList()
  raw.result.rateLimits.codex.session = { usedPercent: 99, resetsAt: NOW - 1 }
  const codex = provider(parseAccountList(raw, DEFAULT_SETTINGS, NOW).providers, 'codex')
  assert.equal(codex.activePercent, 0)
  assert.equal(codex.thresholdReached, false)
})

test('shouldSwitch respects the threshold, idle wait, enabled flag and cooldown', () => {
  const codex = provider(parseAccountList(rawList(), DEFAULT_SETTINGS, NOW).providers, 'codex')
  assert.equal(shouldSwitch(codex, DEFAULT_SETTINGS, 0, NOW, 60_000), true)
  assert.equal(shouldSwitch(codex, DEFAULT_SETTINGS, 1, NOW, 60_000), false)
  assert.equal(
    shouldSwitch({ ...codex, lastSwitch: { provider: 'codex', at: NOW - 10_000, from: A, to: B } }, DEFAULT_SETTINGS, 0, NOW, 60_000),
    false
  )
  assert.equal(shouldSwitch(codex, { ...DEFAULT_SETTINGS, enabled: false }, 0, NOW, 60_000), false)
  assert.equal(shouldSwitch(codex, { ...DEFAULT_SETTINGS, waitForIdle: false }, 5, NOW, 60_000), true)
})

test('selects the next managed account even above the threshold for a manual switch', () => {
  const raw = rawList({ codexSession: 10 })
  const codex = provider(parseAccountList(raw, DEFAULT_SETTINGS, NOW).providers, 'codex')
  assert.equal(nextManagedAccount(codex.accounts, A), B)
  assert.deepEqual(selectArgs('claude', C), ['account', 'select', '--agent', 'claude', '--account', C])
  assert.equal(chooseNextAccount(codex.accounts, A, 60, 'session'), null)
})

test('provider status fits the overall status type', () => {
  const providers = parseAccountList(rawList(), DEFAULT_SETTINGS, NOW).providers
  const status: RotatorStatus = {
    ...DEFAULT_SETTINGS,
    providers,
    workingAgents: 0,
    lastError: null,
    lastCheckedAt: NOW,
    busy: false
  }
  assert.equal(status.providers.length, 4)
})
