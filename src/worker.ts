// The plugin's worker. It polls Orca's own account list, watches agent turns, and rotates the
// default Codex account at the configured usage threshold. Account selection goes through Orca's
// CLI (`orca account select`) because the plugin host API does not expose account administration.
import type { OrcaWorkerApi } from 'orca/worker'
import { runOrcaCli } from './cli'
import {
  accountPercent,
  DEFAULT_SETTINGS,
  nextManagedAccount,
  normalizeSettings,
  parseAccountList,
  selectArgs,
  shouldSwitch,
  SYSTEM_ACCOUNT_ID
} from './rotator'
import type { AccountStatus, LastSwitch, RotatorSettings, RotatorStatus } from './protocol'

const LAST_SWITCH_KEY = 'lastSwitch.v1'
const STATUS_BAR_ID = 'codex-rotation'
const MIN_COOLDOWN_MS = 60_000

let worker: OrcaWorkerApi | null = null
let lastSwitch: LastSwitch | null = null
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
    activeAccountId: SYSTEM_ACCOUNT_ID,
    accounts: [],
    activePercent: null,
    thresholdReached: false,
    nextAccountId: null,
    workingAgents: 0,
    lastSwitch,
    lastError,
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

function labelFor(id: string): string {
  return current.accounts.find((account) => account.id === id)?.label ?? shortId(id)
}

async function loadSettings(): Promise<RotatorSettings> {
  if (!worker) return DEFAULT_SETTINGS
  try {
    return normalizeSettings(await worker.settings.get())
  } catch {
    return DEFAULT_SETTINGS
  }
}

async function loadLastSwitch(orca: OrcaWorkerApi): Promise<void> {
  try {
    const rec = asRecord(await orca.storage.get(LAST_SWITCH_KEY))
    const at = typeof rec.at === 'number' && Number.isFinite(rec.at) ? rec.at : 0
    const from = typeof rec.from === 'string' ? rec.from : ''
    const to = typeof rec.to === 'string' ? rec.to : ''
    if (at > 0 && from && to) lastSwitch = { at, from, to }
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
  let text = 'Codex off'
  let tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' = 'neutral'
  let tooltip = 'Codex Account Rotator'
  if (current.enabled) {
    const active = current.accounts.find((account) => account.active)
    const percent = active ? accountPercent(active, current.window) : null
    if (percent === null) {
      text = 'Codex ?'
      tooltip = 'Codex usage is unavailable'
    } else if (current.thresholdReached) {
      text = `Codex ${Math.round(percent)}% →`
      tone = current.nextAccountId ? 'warning' : 'danger'
      tooltip = current.nextAccountId
        ? `At ${current.thresholdPercent}% on the ${current.window === 'weekly' ? 'weekly' : '5-hour'} window; waiting to switch`
        : `At ${current.thresholdPercent}% but no eligible Codex account is below the threshold`
    } else {
      text = `Codex ${Math.round(percent)}%`
      tooltip = `Active account at ${Math.round(percent)}% of the ${current.window === 'weekly' ? 'weekly' : '5-hour'} window; switch at ${current.thresholdPercent}%`
    }
  }
  try {
    await worker.host.call('statusBar.update', { id: STATUS_BAR_ID, text, tone, tooltip })
  } catch {
    // the desktop window may be closed; the panel still works
  }
}

async function performSwitch(toId: string, fromId: string, settings: RotatorSettings): Promise<{ ok: boolean; error?: string }> {
  if (!worker || switching) return { ok: false, error: 'A switch is already in progress' }
  switching = true
  const fromLabel = labelFor(fromId)
  const toLabel = labelFor(toId)
  try {
    await runOrcaCli(selectArgs(toId))
    const at = Date.now()
    lastSwitch = { at, from: fromId, to: toId }
    try {
      await worker.storage.set(LAST_SWITCH_KEY, { at, from: fromId, to: toId })
    } catch {
      // the in-memory guard still protects this run
    }
    const accounts = current.accounts.map((account) => ({ ...account, active: account.id === toId }))
    const nextActive = accounts.find((account) => account.id === toId)
    const activePercent = nextActive ? accountPercent(nextActive, settings.window) : null
    current = {
      ...current,
      activeAccountId: toId,
      accounts,
      activePercent,
      thresholdReached: activePercent !== null && activePercent >= settings.thresholdPercent,
      nextAccountId: null,
      lastSwitch,
      lastError: null,
      lastCheckedAt: at,
      busy: false
    }
    lastError = null
    worker.log(`switched Codex account ${shortId(fromId)} -> ${shortId(toId)}`)
    if (settings.notify) {
      try {
        await worker.host.call('notifications.show', {
          title: 'Codex account rotated',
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
    worker.log(`switch failed: ${lastError}`)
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
    current = { ...emptyStatus(settings), lastSwitch, lastError, lastCheckedAt: Date.now(), busy: false }
    checking = false
    publish()
    return
  }
  try {
    const parsed = await readSnapshot(settings)
    let workingAgents = 0
    if (parsed.thresholdReached && settings.waitForIdle) workingAgents = await countWorkingAgents(worker)
    const now = Date.now()
    current = {
      ...settings,
      ...parsed,
      workingAgents,
      lastSwitch,
      lastError: null,
      lastCheckedAt: now,
      busy: false
    }
    lastError = null
    if (shouldSwitch(current, settings, workingAgents, now, cooldownMs(settings)) && parsed.nextAccountId) {
      await performSwitch(parsed.nextAccountId, parsed.activeAccountId, settings)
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

async function manualSwitch(): Promise<void> {
  if (!worker) throw new Error('Worker is not running')
  if (switching) throw new Error('A switch is already in progress')
  const settings = await loadSettings()
  const parsed = await readSnapshot(settings)
  const next = nextManagedAccount(parsed.accounts, parsed.activeAccountId)
  if (!next) throw new Error('No other managed Codex account is available')
  current = { ...current, ...settings, ...parsed, lastSwitch, lastError, busy: true }
  const result = await performSwitch(next, parsed.activeAccountId, settings)
  if (!result.ok) throw new Error(result.error ?? 'Could not switch Codex account')
  publish()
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
  await loadLastSwitch(orca)
  const settings = await loadSettings()
  current = emptyStatus(settings)

  orca.panels.handle('rotator.status', () => current)
  orca.panels.handle('rotator.refresh', async () => {
    await runCheck()
    return current
  })
  orca.panels.handle('rotator.switchNow', async () => {
    await manualSwitch()
    return current
  })
  orca.commands.register('codex-rotator.refresh', () => {
    void runCheck()
    return 'Checking Codex usage…'
  })
  orca.commands.register('codex-rotator.switchNow', async () => {
    await manualSwitch()
    return 'Switched to the next Codex account.'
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
