// The plugin's worker. It polls Orca's own account list, watches agent turns, and rotates the
// default account for every enabled provider at the configured usage threshold. Account selection
// goes through Orca's CLI (`orca account select`) because the plugin host API does not expose
// account administration.
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import { runOrcaCli } from './cli'
import {
  accountPercent,
  DEFAULT_SETTINGS,
  nextManagedAccount,
  normalizeSettings,
  parseAccountList,
  PROVIDER_LABELS,
  selectArgs,
  shouldSwitch,
  SUPPORTED_PROVIDERS,
  SYSTEM_ACCOUNT_ID
} from './rotator'
import type {
  AccountProvider,
  AccountStatus,
  LastSwitch,
  ProviderStatus,
  RotatorSettings,
  RotatorStatus
} from './protocol'

const LAST_SWITCHES_KEY = 'lastSwitches.v1'
const STATUS_BAR_ID = 'account-rotation'
const MIN_COOLDOWN_MS = 60_000

let worker: OrcaWorkerApi | null = null
let lastSwitches: Partial<Record<AccountProvider, LastSwitch>> = {}
let lastError: string | null = null
let current: RotatorStatus = emptyStatus(DEFAULT_SETTINGS)
let checking = false
let switching = false
let pollTimer: ReturnType<typeof setInterval> | undefined
let pendingTimer: ReturnType<typeof setTimeout> | undefined

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function emptyStatus(settings: RotatorSettings): RotatorStatus {
  return {
    ...settings,
    providers: [],
    workingAgents: 0,
    lastError: null,
    lastCheckedAt: 0,
    busy: false
  }
}

function describeError(error: unknown): string {
  if (error && typeof error === 'object') {
    const rec = error as { code?: unknown; message?: unknown }
    const code = typeof rec.code === 'string' ? rec.code : ''
    const message = typeof rec.message === 'string' ? rec.message.split('\n')[0].slice(0, 220) : ''
    return [code, message].filter(Boolean).join(': ') || 'Unknown error'
  }
  return String(error).slice(0, 220)
}

function shortId(id: string): string {
  return id === SYSTEM_ACCOUNT_ID ? 'system' : id.slice(0, 6)
}

function providerOf(status: RotatorStatus, provider: AccountProvider): ProviderStatus | null {
  return status.providers.find((entry) => entry.provider === provider) ?? null
}

function labelFor(provider: AccountProvider, id: string): string {
  const status = providerOf(current, provider)
  return status?.accounts.find((account) => account.id === id)?.label ?? shortId(id)
}

async function loadSettings(): Promise<RotatorSettings> {
  if (!worker) return DEFAULT_SETTINGS
  try {
    return normalizeSettings(await worker.settings.get())
  } catch {
    return DEFAULT_SETTINGS
  }
}

async function loadLastSwitches(orca: OrcaWorkerApi): Promise<void> {
  try {
    const rec = asRecord(await orca.storage.get(LAST_SWITCHES_KEY))
    const loaded: Partial<Record<AccountProvider, LastSwitch>> = {}
    for (const provider of SUPPORTED_PROVIDERS) {
      const item = asRecord(rec[provider])
      const at = typeof item.at === 'number' && Number.isFinite(item.at) ? item.at : 0
      const from = typeof item.from === 'string' ? item.from : ''
      const to = typeof item.to === 'string' ? item.to : ''
      if (at > 0 && from && to) loaded[provider] = { provider, at, from, to }
    }
    lastSwitches = loaded
  } catch {
    // storage is optional for the first run; a missing record just means no previous switch
  }
}

async function readSnapshot(settings: RotatorSettings) {
  const stdout = await runOrcaCli(['account', 'list', '--json'])
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    throw new Error('Orca returned unreadable account data')
  }
  return parseAccountList(parsed, settings, Date.now())
}

/**
 * Count agents whose latest state is `working`. `workspace.list` with status is one call; only
 * workspaces that look busy are checked with `agents.list` so this stays cheap.
 */
async function countWorkingAgents(orca: OrcaWorkerApi): Promise<number> {
  try {
    const list = await orca.host.call('workspace.list', { includeStatus: true })
    const workspaces = list.workspaces ?? []
    if (workspaces.length === 0) {
      const focused = await orca.host.call('agents.list', {})
      return (focused.agents ?? []).filter((agent) => agent.state === 'working').length
    }
    const candidates = workspaces.filter((ws) => ws.status === undefined || ws.status.state === 'working')
    if (candidates.length === 0) return 0
    let count = 0
    await Promise.all(
      candidates.map(async (ws) => {
        try {
          const agents = await orca.host.call('agents.list', { workspaceId: ws.id })
          count += (agents.agents ?? []).filter((agent) => agent.state === 'working').length
        } catch {
          // one unreadable workspace must not hide the others
        }
      })
    )
    return count
  } catch {
    try {
      const focused = await orca.host.call('agents.list', {})
      return (focused.agents ?? []).filter((agent) => agent.state === 'working').length
    } catch {
      return 0
    }
  }
}

function cooldownMs(settings: RotatorSettings): number {
  return Math.max(MIN_COOLDOWN_MS, settings.pollSeconds * 1000)
}

function publish(): void {
  if (!worker) return
  try {
    worker.panels.post('rotator.changed', current)
  } catch {
    // a closed panel must not break the worker
  }
  void updateStatusBar()
}

async function updateStatusBar(): Promise<void> {
  if (!worker) return
  let text = 'Accounts —'
  let tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' = 'neutral'
  let tooltip = 'Agent Account Rotator'
  if (current.enabled) {
    const activeProviders = current.providers.filter((entry) => entry.activePercent !== null)
    const worst = [...activeProviders].sort((a, b) => (b.activePercent ?? 0) - (a.activePercent ?? 0))[0]
    if (!worst) {
      text = 'Accounts ?'
      tooltip = 'Account usage is unavailable'
    } else if (worst.thresholdReached) {
      text = `${worst.label} ${Math.round(worst.activePercent ?? 0)}% →`
      tone = worst.nextAccountId ? 'warning' : 'danger'
      tooltip = worst.nextAccountId
        ? `${worst.label} reached ${current.thresholdPercent}%; waiting to switch`
        : `${worst.label} reached ${current.thresholdPercent}% but no eligible account is below it`
    } else {
      text = `${worst.label} ${Math.round(worst.activePercent ?? 0)}%`
      tooltip = `${worst.label} active account at ${Math.round(worst.activePercent ?? 0)}% of the ${current.window === 'weekly' ? 'weekly' : '5-hour'} window; switch at ${current.thresholdPercent}%`
    }
  }
  try {
    await worker.host.call('statusBar.update', { id: STATUS_BAR_ID, text, tone, tooltip })
  } catch {
    // the desktop window may be closed; the panel still works
  }
}

async function performSwitch(
  provider: AccountProvider,
  toId: string,
  fromId: string,
  settings: RotatorSettings
): Promise<{ ok: boolean; error?: string }> {
  if (!worker || switching) return { ok: false, error: 'A switch is already in progress' }
  switching = true
  const providerLabel = PROVIDER_LABELS[provider]
  const fromLabel = labelFor(provider, fromId)
  const toLabel = labelFor(provider, toId)
  try {
    await runOrcaCli(selectArgs(provider, toId))
    const at = Date.now()
    const record: LastSwitch = { provider, at, from: fromId, to: toId }
    lastSwitches = { ...lastSwitches, [provider]: record }
    try {
      await worker.storage.set(LAST_SWITCHES_KEY, lastSwitches as unknown as JsonValue)
    } catch {
      // the in-memory guard still protects this run
    }
    current = {
      ...current,
      providers: current.providers.map((entry) => {
        if (entry.provider !== provider) return entry
        const accounts = entry.accounts.map((account) => ({ ...account, active: account.id === toId }))
        const active = accounts.find((account) => account.id === toId)
        const activePercent = active ? accountPercent(active, settings.window) : null
        return {
          ...entry,
          activeAccountId: toId,
          accounts,
          activePercent,
          thresholdReached: activePercent !== null && activePercent >= settings.thresholdPercent,
          nextAccountId: null,
          lastSwitch: record
        }
      }),
      lastError: null,
      lastCheckedAt: at,
      busy: false
    }
    lastError = null
    worker.log(`switched ${provider} account ${shortId(fromId)} -> ${shortId(toId)}`)
    if (settings.notify) {
      try {
        await worker.host.call('notifications.show', {
          title: `${providerLabel} account rotated`,
          body: `Switched from ${fromLabel} to ${toLabel} at ${settings.thresholdPercent}% usage.`
        })
      } catch {
        // notifications are optional
      }
    }
    scheduleCheck(1500)
    return { ok: true }
  } catch (error) {
    lastError = describeError(error)
    worker.log(`switch failed for ${provider}: ${lastError}`)
    current = { ...current, lastError, busy: false }
    return { ok: false, error: lastError }
  } finally {
    switching = false
  }
}

async function runCheck(): Promise<void> {
  if (checking || switching || !worker) return
  checking = true
  const settings = await loadSettings()
  if (!settings.enabled) {
    current = { ...emptyStatus(settings), lastError, lastCheckedAt: Date.now(), busy: false }
    checking = false
    publish()
    return
  }
  try {
    const parsed = await readSnapshot(settings)
    const providers = parsed.providers.map((provider) => ({
      ...provider,
      lastSwitch: lastSwitches[provider.provider] ?? null
    }))
    const anyThreshold = providers.some((provider) => provider.thresholdReached)
    const workingAgents = anyThreshold && settings.waitForIdle ? await countWorkingAgents(worker) : 0
    const now = Date.now()
    current = {
      ...settings,
      providers,
      workingAgents,
      lastError: null,
      lastCheckedAt: now,
      busy: false
    }
    lastError = null
    const targets = current.providers.filter((provider) =>
      shouldSwitch(provider, settings, workingAgents, now, cooldownMs(settings))
    )
    for (const target of targets) {
      if (!target.nextAccountId) continue
      await performSwitch(target.provider, target.nextAccountId, target.activeAccountId, settings)
    }
    publish()
  } catch (error) {
    lastError = describeError(error)
    current = { ...current, lastError, lastCheckedAt: Date.now(), busy: switching }
    publish()
  } finally {
    checking = false
  }
}

async function manualSwitch(provider: AccountProvider): Promise<void> {
  if (!worker) throw new Error('Worker is not running')
  if (switching) throw new Error('A switch is already in progress')
  if (!SUPPORTED_PROVIDERS.includes(provider)) throw new Error(`Unsupported provider: ${provider}`)
  const settings = await loadSettings()
  const parsed = await readSnapshot(settings)
  const status = parsed.providers.find((entry) => entry.provider === provider)
  if (!status) throw new Error(`No ${PROVIDER_LABELS[provider]} account is available`)
  const next = nextManagedAccount(status.accounts, status.activeAccountId)
  if (!next) throw new Error(`No other managed ${PROVIDER_LABELS[provider]} account is available`)
  current = {
    ...current,
    ...settings,
    providers: parsed.providers.map((entry) => ({
      ...entry,
      lastSwitch: lastSwitches[entry.provider] ?? null
    })),
    lastError,
    busy: true
  }
  const result = await performSwitch(provider, next, status.activeAccountId, settings)
  if (!result.ok) throw new Error(result.error ?? `Could not switch ${PROVIDER_LABELS[provider]} account`)
  publish()
}

async function manualSwitchFirst(): Promise<void> {
  if (!worker) throw new Error('Worker is not running')
  const settings = await loadSettings()
  const parsed = await readSnapshot(settings)
  for (const provider of parsed.providers) {
    if (nextManagedAccount(provider.accounts, provider.activeAccountId)) {
      await manualSwitch(provider.provider)
      return
    }
  }
  throw new Error('No provider has another managed account to switch to')
}

function scheduleCheck(delayMs: number): void {
  if (pendingTimer) clearTimeout(pendingTimer)
  pendingTimer = setTimeout(() => {
    pendingTimer = undefined
    void runCheck()
  }, Math.max(100, delayMs))
}

function schedulePoll(settings: RotatorSettings): void {
  if (pollTimer) clearInterval(pollTimer)
  pollTimer = setInterval(() => void runCheck(), Math.max(15, settings.pollSeconds) * 1000)
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  worker = orca
  await loadLastSwitches(orca)
  const settings = await loadSettings()
  current = emptyStatus(settings)

  orca.panels.handle('rotator.status', () => current)
  orca.panels.handle('rotator.refresh', async () => {
    await runCheck()
    return current
  })
  orca.panels.handle('rotator.switchNow', async ({ provider }) => {
    await manualSwitch(provider)
    return current
  })
  orca.commands.register('account-rotator.refresh', () => {
    void runCheck()
    return 'Checking account usage…'
  })
  orca.commands.register('account-rotator.switchNext', async () => {
    await manualSwitchFirst()
    return 'Switched to the next managed account.'
  })
  orca.events.on('agent.status.changed', () => scheduleCheck(800))
  orca.settings.onDidChange(() => {
    void (async () => {
      const nextSettings = await loadSettings()
      schedulePoll(nextSettings)
      await runCheck()
    })()
  })

  await runCheck()
  schedulePoll(settings)
}

export async function deactivate(): Promise<void> {
  if (pollTimer) clearInterval(pollTimer)
  if (pendingTimer) clearTimeout(pendingTimer)
  pollTimer = undefined
  pendingTimer = undefined
  worker = null
}
