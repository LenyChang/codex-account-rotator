// Pure account-usage parsing and rotation decisions. No Node imports, so this module can be
// unit-tested without Orca and shared by the worker without touching the panel bundle.
import type { AccountStatus, RotatorSettings, RotatorStatus, RotationWindow } from './protocol'

export const SYSTEM_ACCOUNT_ID = 'system'
export const DEFAULT_SETTINGS: RotatorSettings = {
  enabled: true,
  thresholdPercent: 60,
  window: 'session',
  waitForIdle: true,
  pollSeconds: 60,
  notify: true
}

export interface ParsedAccountList {
  accounts: AccountStatus[]
  activeAccountId: string
  activePercent: number | null
  thresholdReached: boolean
  nextAccountId: string | null
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function boundedNumber(value: unknown, fallback: number, min: number, max: number): number {
  const n = finiteNumber(value)
  if (n === null) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

function booleanValue(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

export function normalizeSettings(raw: unknown): RotatorSettings {
  const rec = asRecord(raw)
  return {
    enabled: booleanValue(rec.enabled, DEFAULT_SETTINGS.enabled),
    thresholdPercent: boundedNumber(rec.thresholdPercent, DEFAULT_SETTINGS.thresholdPercent, 1, 100),
    window: rec.window === 'weekly' ? 'weekly' : 'session',
    waitForIdle: booleanValue(rec.waitForIdle, DEFAULT_SETTINGS.waitForIdle),
    pollSeconds: boundedNumber(rec.pollSeconds, DEFAULT_SETTINGS.pollSeconds, 15, 3600),
    notify: booleanValue(rec.notify, DEFAULT_SETTINGS.notify)
  }
}

interface WindowReading {
  percent: number
  resetsAt: number | null
}

function windowReading(raw: unknown, now: number): WindowReading | null {
  const rec = asRecord(raw)
  const used = finiteNumber(rec.usedPercent)
  if (used === null) return null
  const resetsAt = finiteNumber(rec.resetsAt)
  // A window whose reset time passed describes a period that is over.
  const percent = resetsAt !== null && resetsAt > 0 && resetsAt <= now ? 0 : Math.max(0, Math.min(100, used))
  return { percent, resetsAt: resetsAt !== null && resetsAt > 0 ? resetsAt : null }
}

function accountFrom(
  id: string,
  label: string,
  managed: boolean,
  active: boolean,
  usage: unknown,
  now: number
): AccountStatus {
  const rec = asRecord(usage)
  const session = windowReading(rec.session, now)
  const weekly = windowReading(rec.weekly, now)
  return {
    id,
    shortId: id === SYSTEM_ACCOUNT_ID ? 'system' : id.slice(0, 6),
    label,
    managed,
    active,
    sessionPercent: session?.percent ?? null,
    weeklyPercent: weekly?.percent ?? null,
    sessionResetsAt: session?.resetsAt ?? null,
    weeklyResetsAt: weekly?.resetsAt ?? null,
    status: typeof rec.status === 'string' ? rec.status : 'unknown',
    updatedAt: finiteNumber(rec.updatedAt) ?? 0
  }
}

function usageKey(accountId: unknown): string | null {
  if (accountId === 'codex-system-default') return SYSTEM_ACCOUNT_ID
  return typeof accountId === 'string' && accountId.length > 0 ? accountId : null
}

export function accountPercent(account: AccountStatus, window: RotationWindow): number | null {
  return window === 'weekly' ? account.weeklyPercent : account.sessionPercent
}

function candidatesFor(accounts: AccountStatus[], activeAccountId: string): AccountStatus[] {
  const managed = accounts.filter((a) => a.managed)
  if (activeAccountId === SYSTEM_ACCOUNT_ID) return managed
  const index = managed.findIndex((a) => a.id === activeAccountId)
  if (index < 0) return managed
  return [...managed.slice(index + 1), ...managed.slice(0, index)]
}

/** Next managed account below the threshold, in Orca's account-list order, wrapping around. */
export function chooseNextAccount(
  accounts: AccountStatus[],
  activeAccountId: string,
  thresholdPercent: number,
  window: RotationWindow
): string | null {
  for (const candidate of candidatesFor(accounts, activeAccountId)) {
    const percent = accountPercent(candidate, window)
    if (percent !== null && percent < thresholdPercent) return candidate.id
  }
  return null
}

/** Next managed account for a manual "Switch now", regardless of usage. */
export function nextManagedAccount(accounts: AccountStatus[], activeAccountId: string): string | null {
  return candidatesFor(accounts, activeAccountId)[0]?.id ?? null
}

export function parseAccountList(raw: unknown, settings: RotatorSettings, now: number): ParsedAccountList {
  const root = asRecord(raw)
  const result = asRecord(root.result ?? root)
  const codex = asRecord(result.codex)
  const rateLimits = asRecord(result.rateLimits)
  const managedRaw = Array.isArray(codex.accounts) ? codex.accounts : []

  const rawActive = typeof codex.activeAccountId === 'string' && codex.activeAccountId ? codex.activeAccountId : null
  const activeKey = rawActive === null || rawActive === 'codex-system-default' ? SYSTEM_ACCOUNT_ID : rawActive

  const usageByKey = new Map<string, unknown>()
  const activeUsage = asRecord(rateLimits.codex)
  if (Object.keys(activeUsage).length > 0) usageByKey.set(activeKey, activeUsage)

  const inactive = Array.isArray(rateLimits.inactiveCodexAccounts) ? rateLimits.inactiveCodexAccounts : []
  for (const entry of inactive) {
    const rec = asRecord(entry)
    const key = usageKey(rec.accountId)
    const usage = asRecord(rec.rateLimits)
    if (key && Object.keys(usage).length > 0 && !usageByKey.has(key)) usageByKey.set(key, usage)
  }

  const accounts: AccountStatus[] = []
  if (activeKey === SYSTEM_ACCOUNT_ID) {
    accounts.push(accountFrom(SYSTEM_ACCOUNT_ID, 'System default', false, true, usageByKey.get(SYSTEM_ACCOUNT_ID), now))
  }

  for (const item of managedRaw) {
    const rec = asRecord(item)
    const id = typeof rec.id === 'string' && rec.id ? rec.id : ''
    if (!id) continue
    const label = typeof rec.workspaceLabel === 'string' && rec.workspaceLabel.trim() ? rec.workspaceLabel.trim() : 'Codex account'
    accounts.push(accountFrom(id, label, true, id === activeKey, usageByKey.get(id), now))
  }

  if (activeKey !== SYSTEM_ACCOUNT_ID && !accounts.some((a) => a.id === activeKey)) {
    accounts.push(accountFrom(activeKey, 'Active Codex account', false, true, usageByKey.get(activeKey), now))
  }

  const active = accounts.find((a) => a.active) ?? null
  const activePercent = active ? accountPercent(active, settings.window) : null
  const thresholdReached = activePercent !== null && activePercent >= settings.thresholdPercent
  const nextAccountId = thresholdReached
    ? chooseNextAccount(accounts, activeKey, settings.thresholdPercent, settings.window)
    : null

  return { accounts, activeAccountId: activeKey, activePercent, thresholdReached, nextAccountId }
}

export function shouldSwitch(
  status: RotatorStatus,
  settings: RotatorSettings,
  workingAgents: number,
  now: number,
  cooldownMs: number
): boolean {
  if (!settings.enabled || !status.thresholdReached || !status.nextAccountId) return false
  if (settings.waitForIdle && workingAgents > 0) return false
  if (status.lastSwitch && now - status.lastSwitch.at < cooldownMs) return false
  return true
}

export function selectArgs(accountId: string): string[] {
  return ['account', 'select', '--agent', 'codex', '--account', accountId]
}

export function windowLabel(window: RotationWindow): string {
  return window === 'weekly' ? 'weekly' : '5-hour'
}
