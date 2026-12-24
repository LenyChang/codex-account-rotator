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

test('defaults are 60% used on the 5-hour window, all providers, poll every 60s', () => {
  assert.deepEqual(normalizeSettings({}), DEFAULT_SETTINGS)
  assert.equal(DEFAULT_SETTINGS.thresholdPercent, 60)
  assert.equal(DEFAULT_SETTINGS.window, 'session')
  assert.equal(DEFAULT_SETTINGS.providerFilter, 'all')
  assert.equal('waitForIdle' in normalizeSettings({ waitForIdle: true }), false)
})

test('settings clamp threshold to 1–99 and poll to 15–3600 seconds', () => {
  const s = normalizeSettings({ thresholdPercent: 0, window: 'monthly', pollSeconds: 1, waitForIdle: 'yes' })
  assert.equal(s.thresholdPercent, 1)
  assert.equal(s.window, 'session')
  assert.equal(s.pollSeconds, 15)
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

test('finds the eligible account on either side of the default in list order', () => {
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

test('a passed reset is unknown until refreshed, never assumed to be zero', () => {
  const raw = rawList()
  raw.result.rateLimits.codex.session = { usedPercent: 99, resetsAt: NOW - 1 }
  const codex = provider(parseAccountList(raw, DEFAULT_SETTINGS, NOW).providers, 'codex')
  assert.equal(codex.activePercent, null)
  assert.ok(codex.accounts[0].usageWarning)
  assert.equal(codex.thresholdReached, false)
})

test('shouldSwitch respects the threshold, enabled flag and cooldown without a global idle gate', () => {
  const codex = provider(parseAccountList(rawList(), DEFAULT_SETTINGS, NOW).providers, 'codex')
  assert.equal(shouldSwitch(codex, DEFAULT_SETTINGS, NOW, 60_000), true)
  assert.equal(
    shouldSwitch({ ...codex, lastSwitch: { provider: 'codex', at: NOW - 10_000, from: A, to: B } }, DEFAULT_SETTINGS, NOW, 60_000),
    false
  )
  assert.equal(shouldSwitch(codex, { ...DEFAULT_SETTINGS, enabled: false }, NOW, 60_000), false)
})

test('supports sequential manual selection for providers without usage and quota checks for others', () => {
  const raw = rawList({ codexSession: 10 })
  const codex = provider(parseAccountList(raw, DEFAULT_SETTINGS, NOW).providers, 'codex')
  assert.equal(nextManagedAccount(codex.accounts, A), B)
  assert.deepEqual(selectArgs('claude', C), ['account', 'select', '--agent', 'claude', '--account', C, '--json'])
  assert.equal(chooseNextAccount(codex.accounts, A, 60, 'session'), B)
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

test('usage provenance prevents an old top-level reading being assigned to the new default', () => {
  const raw = rawList({ codexSession: 100 })
  raw.result.codex.activeAccountId = B
  Object.assign(raw.result.rateLimits.codex, { usageMetadata: { readingAccount: { accountId: A, runtime: 'host' } } })
  const p = provider(parseAccountList(raw, DEFAULT_SETTINGS, NOW).providers, 'codex')
  assert.equal(p.activePercent, 10)
  assert.equal(p.accounts.find((a) => a.id === A)?.sessionPercent, 100)
  assert.equal(p.thresholdReached, false)
  assert.equal(p.nextAccountId, null)
})

test('chooses the lowest usage rather than the first account in the list', () => {
  const raw = rawList()
  raw.result.codex.accounts.push({ id: C, workspaceLabel: 'Third', email: 'c@example.com' })
  raw.result.rateLimits.inactiveCodexAccounts.push({ accountId: C, rateLimits: reading(1), updatedAt: NOW })
  assert.equal(provider(parseAccountList(raw, DEFAULT_SETTINGS, NOW).providers, 'codex').nextAccountId, C)
})

test('blocks stale, failed, exhausted weekly, and expired-reset candidates', () => {
  for (const bad of [
    { ...reading(10), updatedAt: NOW - 300_001 },
    { ...reading(10), status: 'error' },
    reading(10, 100),
    { ...reading(10), session: { usedPercent: 0, resetsAt: NOW - 1 } }
  ]) {
    const raw = rawList()
    raw.result.rateLimits.inactiveCodexAccounts[0].rateLimits = bad
    assert.equal(provider(parseAccountList(raw, DEFAULT_SETTINGS, NOW).providers, 'codex').nextAccountId, null)
  }
})

test('an exhausted other window triggers default selection even below the chosen threshold', () => {
  const raw = rawList({ codexSession: 10 })
  raw.result.rateLimits.codex = reading(10, 100)
  assert.equal(provider(parseAccountList(raw, DEFAULT_SETTINGS, NOW).providers, 'codex').nextAccountId, B)
})

test('newer per-account readings win; foreign-runtime readings are not used', () => {
  const raw = rawList()
  Object.assign(raw.result.rateLimits.codex, { usageMetadata: { readingAccount: { accountId: A, runtime: 'wsl' } } })
  assert.equal(provider(parseAccountList(raw, DEFAULT_SETTINGS, NOW).providers, 'codex').activePercent, null)
  raw.result.rateLimits.inactiveCodexAccounts.push({ accountId: A, rateLimits: reading(25), updatedAt: NOW })
  assert.equal(provider(parseAccountList(raw, DEFAULT_SETTINGS, NOW).providers, 'codex').activePercent, 25)
})
