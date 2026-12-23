import { assert, test } from 'orca/testing'
import {
  accountPercent,
  chooseNextAccount,
  DEFAULT_SETTINGS,
  nextManagedAccount,
  normalizeSettings,
  parseAccountList,
  selectArgs,
  shouldSwitch,
  SYSTEM_ACCOUNT_ID
} from './rotator'
import type { RotatorStatus } from './protocol'

const A = 'aaaaaaaa-1111-4111-8111-111111111111'
const B = 'bbbbbbbb-2222-4222-8222-222222222222'
const C = 'cccccccc-3333-4333-8333-333333333333'
const NOW = 1_000_000
const FUTURE = NOW + 3_600_000

function rawList(options: { activeId?: string | null; session?: number; inactive?: Record<string, number> } = {}) {
  const activeId = options.activeId === undefined ? A : options.activeId
  return {
    result: {
      codex: {
        accounts: [
          { id: A, workspaceLabel: 'Personal (Plus)', email: 'a@example.com' },
          { id: B, workspaceLabel: 'Personal (Plus)', email: 'b@example.com' },
          { id: C, workspaceLabel: 'Team', email: 'c@example.com' }
        ],
        activeAccountId: activeId
      },
      rateLimits: {
        codex: {
          status: 'ok',
          session: { usedPercent: options.session ?? 60, resetsAt: FUTURE },
          weekly: { usedPercent: 20, resetsAt: FUTURE },
          updatedAt: NOW
        },
        inactiveCodexAccounts: Object.entries(options.inactive ?? { [B]: 10, [C]: 80 }).map(([accountId, usedPercent]) => ({
          accountId,
          rateLimits: {
            status: 'ok',
            session: { usedPercent, resetsAt: FUTURE },
            weekly: { usedPercent: 0, resetsAt: FUTURE },
            updatedAt: NOW
          }
        }))
      }
    }
  }
}

test('defaults are 60% on the 5-hour window, wait for idle, poll every 60s', () => {
  assert.deepEqual(normalizeSettings({}), DEFAULT_SETTINGS)
  assert.equal(DEFAULT_SETTINGS.thresholdPercent, 60)
  assert.equal(DEFAULT_SETTINGS.window, 'session')
  assert.equal(DEFAULT_SETTINGS.waitForIdle, true)
})

test('settings are clamped and unknown windows fall back to session', () => {
  const s = normalizeSettings({ thresholdPercent: 0, window: 'monthly', pollSeconds: 1, waitForIdle: 'yes' })
  assert.equal(s.thresholdPercent, 1)
  assert.equal(s.window, 'session')
  assert.equal(s.pollSeconds, 15)
  assert.equal(s.waitForIdle, true)
})

test('parses active and inactive usage without exposing email addresses', () => {
  const parsed = parseAccountList(rawList(), DEFAULT_SETTINGS, NOW)
  assert.equal(parsed.activeAccountId, A)
  assert.equal(parsed.activePercent, 60)
  assert.equal(parsed.thresholdReached, true)
  assert.equal(parsed.nextAccountId, B)
  assert.equal(parsed.accounts.length, 3)
  assert.equal(JSON.stringify(parsed).includes('@example.com'), false)
  assert.deepEqual(
    parsed.accounts.map((a) => [a.shortId, a.active, a.sessionPercent]),
    [
      [A.slice(0, 6), true, 60],
      [B.slice(0, 6), false, 10],
      [C.slice(0, 6), false, 80]
    ]
  )
})

test('does not switch below the threshold, and skips accounts at or above it', () => {
  const below = parseAccountList(rawList({ session: 59 }), DEFAULT_SETTINGS, NOW)
  assert.equal(below.thresholdReached, false)
  assert.equal(below.nextAccountId, null)

  const allHigh = parseAccountList(rawList({ session: 60, inactive: { [B]: 60, [C]: 70 } }), DEFAULT_SETTINGS, NOW)
  assert.equal(allHigh.thresholdReached, true)
  assert.equal(allHigh.nextAccountId, null)
})

test('round-robins in account-list order and wraps around', () => {
  const raw = rawList({ activeId: B, session: 70, inactive: { [A]: 10, [C]: 15 } })
  const parsed = parseAccountList(raw, DEFAULT_SETTINGS, NOW)
  assert.equal(parsed.nextAccountId, C)

  const wrap = rawList({ activeId: C, session: 70, inactive: { [A]: 10, [B]: 15 } })
  assert.equal(parseAccountList(wrap, DEFAULT_SETTINGS, NOW).nextAccountId, A)
})

test('system default can switch to the first managed account', () => {
  const raw = rawList({ activeId: null, session: 70, inactive: { [A]: 10, [B]: 10, [C]: 10 } })
  const parsed = parseAccountList(raw, DEFAULT_SETTINGS, NOW)
  assert.equal(parsed.activeAccountId, SYSTEM_ACCOUNT_ID)
  assert.equal(parsed.accounts[0].id, SYSTEM_ACCOUNT_ID)
  assert.equal(parsed.nextAccountId, A)
  assert.equal(nextManagedAccount(parsed.accounts, SYSTEM_ACCOUNT_ID), A)
})

test('weekly window uses weekly percentages', () => {
  const settings = { ...DEFAULT_SETTINGS, window: 'weekly' as const, thresholdPercent: 30 }
  const raw = rawList({ session: 99 })
  const parsed = parseAccountList(raw, settings, NOW)
  assert.equal(parsed.activePercent, 20)
  assert.equal(parsed.thresholdReached, false)
  assert.equal(accountPercent(parsed.accounts[0], 'weekly'), 20)
})

test('a reset window is treated as zero usage', () => {
  const raw = rawList()
  raw.result.rateLimits.codex.session = { usedPercent: 99, resetsAt: NOW - 1 }
  const parsed = parseAccountList(raw, DEFAULT_SETTINGS, NOW)
  assert.equal(parsed.activePercent, 0)
  assert.equal(parsed.thresholdReached, false)
})

test('shouldSwitch respects the threshold, idle wait, enabled flag and cooldown', () => {
  const parsed = parseAccountList(rawList(), DEFAULT_SETTINGS, NOW)
  const status = { ...DEFAULT_SETTINGS, ...parsed, workingAgents: 0, lastSwitch: null, lastError: null, lastCheckedAt: NOW, busy: false } as RotatorStatus
  assert.equal(shouldSwitch(status, DEFAULT_SETTINGS, 0, NOW, 60_000), true)
  assert.equal(shouldSwitch(status, DEFAULT_SETTINGS, 1, NOW, 60_000), false)
  assert.equal(shouldSwitch({ ...status, lastSwitch: { at: NOW - 10_000, from: A, to: B } }, DEFAULT_SETTINGS, 0, NOW, 60_000), false)
  assert.equal(shouldSwitch(status, { ...DEFAULT_SETTINGS, enabled: false }, 0, NOW, 60_000), false)
  assert.equal(shouldSwitch(status, { ...DEFAULT_SETTINGS, waitForIdle: false }, 5, NOW, 60_000), true)
})

test('selects the next managed account even above the threshold for a manual switch', () => {
  const parsed = parseAccountList(rawList({ session: 10, inactive: { [B]: 90, [C]: 90 } }), DEFAULT_SETTINGS, NOW)
  assert.equal(nextManagedAccount(parsed.accounts, A), B)
  assert.equal(nextManagedAccount(parsed.accounts, C), A)
  assert.deepEqual(selectArgs(B), ['account', 'select', '--agent', 'codex', '--account', B])
  assert.equal(chooseNextAccount(parsed.accounts, A, 60, 'session'), null)
})
