// Pure account-usage parsing and rotation decisions for all managed-account providers Orca
// exposes. No Node imports, so this module can be unit-tested without Orca.
import type {
  AccountProvider,
  AccountStatus,
  ProviderStatus,
  RotatorSettings,
  RotatorStatus,
  RotationWindow
} from './protocol'

export const SYSTEM_ACCOUNT_ID = 'system'
export const SUPPORTED_PROVIDERS: AccountProvider[] = ['codex', 'claude', 'antigravity', 'opencode', 'devin']
export const PROVIDER_LABELS: Record<AccountProvider, string> = {
  codex: 'Codex',
  claude: 'Claude',
  antigravity: 'Antigravity',
  opencode: 'OpenCode',
  devin: 'Devin'
}
export const DEFAULT_SETTINGS: RotatorSettings = {
  enabled: true,
  thresholdPercent: 60,
  window: 'session',
  providerFilter: 'all',
  pollSeconds: 60,
  notify: true
}

export interface ParsedAccountList {
  providers: ProviderStatus[]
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

function textValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

export function normalizeSettings(raw: unknown): RotatorSettings {
  const rec = asRecord(raw)
  const providers = (textValue(rec.providers) || textValue(rec.providerFilter)).toLowerCase()
  return {
    enabled: booleanValue(rec.enabled, DEFAULT_SETTINGS.enabled),
    thresholdPercent: boundedNumber(rec.thresholdPercent, DEFAULT_SETTINGS.thresholdPercent, 1, 99),
    window: rec.window === 'weekly' ? 'weekly' : 'session',
    providerFilter: providers && providers !== 'all' ? providers : 'all',
    pollSeconds: boundedNumber(rec.pollSeconds, DEFAULT_SETTINGS.pollSeconds, 15, 3600),
    notify: booleanValue(rec.notify, DEFAULT_SETTINGS.notify)
  }
}

export function enabledProviders(settings: RotatorSettings): AccountProvider[] {
  const raw = settings.providerFilter.trim().toLowerCase()
  if (!raw || raw === 'all') return SUPPORTED_PROVIDERS
  const wanted = new Set(raw.split(',').map((part) => part.trim()).filter(Boolean))
  return SUPPORTED_PROVIDERS.filter((provider) => wanted.has(provider))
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
  // A past reset is not evidence of zero usage. Wait for a new reading.
  if (resetsAt !== null && resetsAt > 0 && resetsAt <= now) return null
  const percent = Math.max(0, Math.min(100, used))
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
  const status = textValue(rec.status) || 'unknown'
  const updatedAt = finiteNumber(rec.updatedAt) ?? 0
  const usageWarning = status !== 'ok' ? 'Usage unavailable; automatic selection is blocked.'
    : updatedAt <= 0 || now - updatedAt > 5 * 60_000 || updatedAt > now + 60_000
      ? 'Usage is stale; waiting for a fresh reading.'
      : (!session && asRecord(rec.session).usedPercent !== undefined) || (!weekly && asRecord(rec.weekly).usedPercent !== undefined)
        ? 'A usage window reset; waiting for a fresh reading.' : null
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
    status,
    updatedAt,
    usageWarning
  }
}

function usageKey(provider: AccountProvider, accountId: unknown): string | null {
  if (accountId === `${provider}-system-default`) return SYSTEM_ACCOUNT_ID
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

export function eligibleAccount(account: AccountStatus, thresholdPercent: number, window: RotationWindow): boolean {
  const percent = accountPercent(account, window)
  return account.managed && !account.usageWarning && account.status === 'ok' &&
    percent !== null && percent < thresholdPercent &&
    (account.sessionPercent === null || account.sessionPercent < 100) &&
    (account.weeklyPercent === null || account.weeklyPercent < 100)
}

/** Lowest observed usage below the threshold; list order breaks ties. */
export function chooseNextAccount(
  accounts: AccountStatus[],
  activeAccountId: string,
  thresholdPercent: number,
  window: RotationWindow
): string | null {
  return candidatesFor(accounts, activeAccountId)
    .filter((candidate) => eligibleAccount(candidate, thresholdPercent, window))
    .sort((a, b) => (accountPercent(a, window) ?? 100) - (accountPercent(b, window) ?? 100))[0]?.id ?? null
}

/** Next managed account for a manual "Switch now", regardless of usage. */
export function nextManagedAccount(accounts: AccountStatus[], activeAccountId: string): string | null {
  return candidatesFor(accounts, activeAccountId)[0]?.id ?? null
}

function labelOf(account: Record<string, unknown>, provider: AccountProvider): string {
  const label = textValue(account.workspaceLabel) || textValue(account.displayName) || textValue(account.label) || textValue(account.name)
  return label || `${PROVIDER_LABELS[provider]} account`
}

function usageMapFor(provider: AccountProvider, rateLimits: Record<string, unknown>, activeKey: string): Map<string, unknown> {
  const usage = new Map<string, unknown>()
  function add(fallbackKey: string, value: unknown) {
    const reading = asRecord(value)
    if (!Object.keys(reading).length) return
    const metadata = asRecord(reading.usageMetadata)
    const owner = asRecord(metadata.readingAccount)
    // Top-level usage can still belong to the previous account after selection.
    const key = Object.prototype.hasOwnProperty.call(owner, 'accountId')
      ? owner.accountId === null ? SYSTEM_ACCOUNT_ID : usageKey(provider, owner.accountId)
      : fallbackKey
    if (!key || (owner.runtime && owner.runtime !== 'host')) return
    const previous = asRecord(usage.get(key))
    if (!usage.has(key) || (finiteNumber(reading.updatedAt) ?? 0) >= (finiteNumber(previous.updatedAt) ?? 0)) {
      usage.set(key, reading)
    }
  }
  const top = asRecord(rateLimits[provider])
  add(activeKey, top)

  const cap = provider.charAt(0).toUpperCase() + provider.slice(1)
  const inactive = Array.isArray(rateLimits[`inactive${cap}Accounts`])
    ? (rateLimits[`inactive${cap}Accounts`] as unknown[])
    : []
  for (const entry of inactive) {
    const rec = asRecord(entry)
    const key = usageKey(provider, rec.accountId)
    const reading = asRecord(rec.rateLimits)
    if (key) add(key, reading)
  }

  // Antigravity publishes its per-account readings in a separate array.
  const perAccount = Array.isArray(rateLimits[`${provider}Accounts`])
    ? (rateLimits[`${provider}Accounts`] as unknown[])
    : []
  for (const entry of perAccount) {
    const rec = asRecord(entry)
    const key = usageKey(provider, rec.accountId)
    const reading = asRecord(rec.rateLimits)
    if (key) add(key, reading)
  }
  return usage
}

function parseProvider(
  provider: AccountProvider,
  result: Record<string, unknown>,
  rateLimits: Record<string, unknown>,
  settings: RotatorSettings,
  now: number
): ProviderStatus | null {
  const data = asRecord(result[provider])
  const managedRaw = Array.isArray(data.accounts) ? data.accounts : []
  if (managedRaw.length === 0) return null
  const rawActive = textValue(data.activeAccountId)
  const activeKey = rawActive && rawActive !== `${provider}-system-default` ? rawActive : SYSTEM_ACCOUNT_ID
  const usage = usageMapFor(provider, rateLimits, activeKey)
  const accounts: AccountStatus[] = []

  if (activeKey === SYSTEM_ACCOUNT_ID && (managedRaw.length > 0 || usage.has(SYSTEM_ACCOUNT_ID))) {
    accounts.push(accountFrom(SYSTEM_ACCOUNT_ID, 'System default', false, true, usage.get(SYSTEM_ACCOUNT_ID), now))
  }

  for (const item of managedRaw) {
    const rec = asRecord(item)
    const id = textValue(rec.id)
    if (!id) continue
    accounts.push(accountFrom(id, labelOf(rec, provider), true, id === activeKey, usage.get(id), now))
  }

  if (activeKey !== SYSTEM_ACCOUNT_ID && !accounts.some((a) => a.id === activeKey) && usage.has(activeKey)) {
    accounts.push(accountFrom(activeKey, `Active ${PROVIDER_LABELS[provider]} account`, false, true, usage.get(activeKey), now))
  }

  const active = accounts.find((a) => a.active) ?? null
  const activePercent = active ? accountPercent(active, settings.window) : null
  const thresholdReached = !!active && !active.usageWarning &&
    ((activePercent !== null && activePercent >= settings.thresholdPercent) ||
      (active.sessionPercent ?? 0) >= 100 || (active.weeklyPercent ?? 0) >= 100)
  const nextAccountId = thresholdReached
    ? chooseNextAccount(accounts, activeKey, settings.thresholdPercent, settings.window)
    : null

  return {
    provider,
    label: PROVIDER_LABELS[provider],
    activeAccountId: activeKey,
    accounts,
    activePercent,
    thresholdReached,
    nextAccountId,
    lastSwitch: null
  }
}

export function parseAccountList(raw: unknown, settings: RotatorSettings, now: number): ParsedAccountList {
  const root = asRecord(raw)
  const result = asRecord(root.result ?? root)
  const rateLimits = asRecord(result.rateLimits)
  const providers: ProviderStatus[] = []
  for (const provider of enabledProviders(settings)) {
    const parsed = parseProvider(provider, result, rateLimits, settings, now)
    if (parsed) providers.push(parsed)
  }
  return { providers }
}

export function shouldSwitch(
  status: ProviderStatus,
  settings: RotatorSettings,
  now: number,
  cooldownMs: number
): boolean {
  if (!settings.enabled || !status.thresholdReached || !status.nextAccountId) return false
  if (status.lastSwitch && now - status.lastSwitch.at < cooldownMs) return false
  return true
}

export function selectArgs(provider: AccountProvider, accountId: string): string[] {
  return ['account', 'select', '--agent', provider, '--account', accountId, '--json']
}

export function windowLabel(window: RotationWindow): string {
  return window === 'weekly' ? 'weekly' : '5-hour'
}

export function statusForProvider(status: RotatorStatus, provider: AccountProvider): ProviderStatus | null {
  return status.providers.find((entry) => entry.provider === provider) ?? null
}
