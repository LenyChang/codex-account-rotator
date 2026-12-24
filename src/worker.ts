// Only the default for future launches is selectable through Orca's public CLI.
// Never wait for running chats: selection does not migrate or interrupt them.
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import { runOrcaCli } from './cli'
import {
  DEFAULT_SETTINGS, nextManagedAccount, normalizeSettings, parseAccountList,
  PROVIDER_LABELS, selectArgs, shouldSwitch, SUPPORTED_PROVIDERS, SYSTEM_ACCOUNT_ID,
  chooseNextAccount
} from './rotator'
import type { AccountProvider, LastSwitch, RotatorSettings, RotatorStatus } from './protocol'

const LAST_SWITCHES_KEY = 'lastSwitches.v1'
const STATUS_BAR_ID = 'account-rotation'

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function emptyStatus(settings: RotatorSettings): RotatorStatus {
  return { ...settings, providers: [], workingAgents: 0, lastError: null, lastCheckedAt: 0, busy: false }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message.split('\n')[0].slice(0, 220) : String(error).slice(0, 220)
}

function shortId(id: string): string {
  return id === SYSTEM_ACCOUNT_ID ? 'system' : id.slice(0, 6)
}

function response(stdout: string): Record<string, unknown> {
  let parsed: Record<string, unknown>
  try { parsed = asRecord(JSON.parse(stdout)) } catch { throw new Error('Orca returned unreadable account data') }
  if (parsed.ok !== true) throw new Error('Orca did not confirm the account operation')
  return asRecord(parsed.result)
}

// Explicit dependencies keep worker tests entirely off the user's real accounts.
export function createWorker(runCli = runOrcaCli, now = Date.now) {
  let worker: OrcaWorkerApi | null = null
  let lastSwitches: Partial<Record<AccountProvider, LastSwitch>> = {}
  let current = emptyStatus(DEFAULT_SETTINGS)
  let operation: Promise<void> | null = null
  let settingsChangedDuringOperation = false
  let stopping = false
  let pollTimer: ReturnType<typeof setInterval> | undefined
  let pendingTimer: ReturnType<typeof setTimeout> | undefined

  async function settings(): Promise<RotatorSettings> {
    if (!worker) throw new Error('Worker is not running')
    // A settings read failure must not silently turn automation back on.
    return normalizeSettings(await worker.settings.get())
  }

  async function readSnapshot(config: RotatorSettings) {
    const result = response(await runCli(['account', 'list', '--json']))
    if (!Object.keys(result).length || !result.rateLimits) throw new Error('Orca returned incomplete account data')
    return parseAccountList(result, config, now())
  }

  function rememberSnapshot(parsed: ReturnType<typeof parseAccountList>, config: RotatorSettings): void {
    current = {
      ...config, providers: parsed.providers.map((entry) => ({ ...entry, lastSwitch: lastSwitches[entry.provider] ?? null })),
      workingAgents: 0, lastError: null, lastCheckedAt: now(), busy: false
    }
  }

  async function publish(): Promise<void> {
    if (!worker) return
    try { worker.panels.post('rotator.changed', current) } catch { /* closed panel */ }
    const high = current.providers.find((p) => p.thresholdReached)
    const oldHigh = current.providers.find((p) => p.accounts.some((a) =>
      !a.active && ((configPercent(a) ?? 0) >= current.thresholdPercent || (a.sessionPercent ?? 0) >= 100 || (a.weeklyPercent ?? 0) >= 100)))
    const worst = [...current.providers].filter((p) => p.activePercent !== null)
      .sort((a, b) => (b.activePercent ?? 0) - (a.activePercent ?? 0))[0]
    let text = !current.enabled ? 'Accounts paused' : worst ? `${worst.label} ${Math.round(worst.activePercent ?? 0)}% used` : 'Accounts ?'
    let tone: 'neutral' | 'accent' | 'warning' | 'danger' = current.enabled ? 'accent' : 'neutral'
    let tooltip = 'Defaults for new launches only. Existing chats keep their account until switched or restarted.'
    if (current.lastError) { text = 'Accounts error'; tone = 'danger'; tooltip = current.lastError }
    else if (current.enabled && high) {
      tone = high.nextAccountId ? 'warning' : 'danger'
      tooltip = high.nextAccountId ? `${high.label}: threshold reached; checking switch cooldown.`
        : `${high.label}: no other account has fresh, available quota below ${current.thresholdPercent}% used.`
    } else if (current.enabled && oldHigh) {
      tone = 'warning'
      tooltip = `${oldHigh.label}: another account is above threshold. Existing chats may still use it; switch their account or restart them.`
    }
    try { await worker.host.call('statusBar.update', { id: STATUS_BAR_ID, text, tone, tooltip }) } catch { /* no window */ }
  }

  function configPercent(account: { sessionPercent: number | null; weeklyPercent: number | null }) {
    return current.window === 'weekly' ? account.weeklyPercent : account.sessionPercent
  }

  function cooldown(config: RotatorSettings): number {
    return Math.max(60_000, config.pollSeconds * 1000)
  }

  function manualTarget(provider: AccountProvider, parsed: ReturnType<typeof parseAccountList>, config: RotatorSettings): string | null {
    const p = parsed.providers.find((entry) => entry.provider === provider)
    if (!p) return null
    // Only providers without percentage usage support permit a quota-unknown manual choice.
    return provider === 'opencode' || provider === 'devin'
      ? nextManagedAccount(p.accounts, p.activeAccountId)
      : chooseNextAccount(p.accounts, p.activeAccountId, config.thresholdPercent, config.window)
  }

  async function performSwitch(provider: AccountProvider, fromId: string, toId: string, config: RotatorSettings, reason: 'threshold' | 'manual') {
    if (!worker) return
    // Recheck immediately before selection; the user or Orca may have selected another default.
    const fresh = await readSnapshot(config)
    const p = fresh.providers.find((entry) => entry.provider === provider)
    const target = reason === 'manual' ? manualTarget(provider, fresh, config) : p?.nextAccountId
    if (!p || p.activeAccountId !== fromId || target !== toId || (reason === 'threshold' && !p.thresholdReached)) {
      rememberSnapshot(fresh, config)
      throw new Error(`${PROVIDER_LABELS[provider]} account state changed; selection skipped. Refresh to check again.`)
    }
    const latestSettings = await settings()
    if (stopping || JSON.stringify(latestSettings) !== JSON.stringify(config)) {
      throw new Error('Settings changed during the check; selection skipped')
    }
    const result = response(await runCli(selectArgs(provider, toId)))
    if (result.activeAccountId !== toId) throw new Error(`${PROVIDER_LABELS[provider]} did not confirm the requested default account`)
    const record: LastSwitch = { provider, at: now(), from: fromId, to: toId, reason }
    lastSwitches[provider] = record
    try { await worker.storage.set(LAST_SWITCHES_KEY, lastSwitches as unknown as JsonValue) } catch { /* memory cooldown remains */ }
    // Reflect the confirmed selection even if the following usage refresh fails.
    current.providers = current.providers.map((entry) => entry.provider !== provider ? entry : {
      ...entry, activeAccountId: toId, accounts: entry.accounts.map((a) => ({ ...a, active: a.id === toId })),
      activePercent: null, thresholdReached: false, nextAccountId: null, lastSwitch: record
    })
    worker.log(`default switched (${reason}) ${provider} ${shortId(fromId)} -> ${shortId(toId)}; existing chats were not migrated`)
    if (config.notify) {
      try {
        await worker.host.call('notifications.show', {
          title: `${PROVIDER_LABELS[provider]} default changed`,
          body: `${shortId(fromId)} → ${shortId(toId)} for new launches. Existing chats keep their account; switch or restart them to move.`
        })
      } catch { /* optional notification */ }
    }
    rememberSnapshot(await readSnapshot(config), config)
  }

  async function checkOnce(): Promise<void> {
    const config = await settings()
    if (!config.enabled) { current = { ...emptyStatus(config), lastCheckedAt: now() }; return }
    rememberSnapshot(await readSnapshot(config), config)
    const targets = current.providers.filter((p) => shouldSwitch(p, config, now(), cooldown(config)))
    const errors: string[] = []
    for (const p of targets) {
      try { await performSwitch(p.provider, p.activeAccountId, p.nextAccountId!, config, 'threshold') }
      catch (error) { errors.push(describeError(error)) }
    }
    if (errors.length) throw new Error(errors.join('; '))
  }

  function start(task: () => Promise<void>, propagate = false): Promise<void> {
    if (operation) return propagate ? Promise.reject(new Error('An account check or switch is already in progress')) : operation
    current = { ...current, busy: true }
    operation = Promise.resolve().then(task).catch((error) => {
      current = { ...current, lastError: describeError(error), lastCheckedAt: now() }
      worker?.log(`account check failed: ${current.lastError}`)
      if (propagate) throw error
    }).finally(async () => {
      current = { ...current, busy: false }
      await publish()
      operation = null
      if (settingsChangedDuringOperation && !stopping) {
        settingsChangedDuringOperation = false
        void runCheck().then(() => schedulePoll(current))
      }
    })
    return operation
  }

  const runCheck = () => start(checkOnce)

  async function manualSwitch(provider?: AccountProvider): Promise<void> {
    return start(async () => {
      const config = await settings()
      const parsed = await readSnapshot(config)
      rememberSnapshot(parsed, config)
      const p = provider ? parsed.providers.find((entry) => entry.provider === provider)
        : parsed.providers.find((entry) => manualTarget(entry.provider, parsed, config))
      if (!p) throw new Error('No provider has another eligible managed account')
      const next = manualTarget(p.provider, parsed, config)
      if (!next) throw new Error(`No other ${p.label} account has fresh, available quota below ${config.thresholdPercent}% used`)
      const previous = lastSwitches[p.provider]
      if (previous && now() - previous.at < cooldown(config)) throw new Error('Account switch cooldown is active; try again after one check interval')
      await performSwitch(p.provider, p.activeAccountId, next, config, 'manual')
    }, true)
  }

  function schedulePoll(config: RotatorSettings): void {
    if (pollTimer) clearInterval(pollTimer)
    pollTimer = setInterval(() => void runCheck(), config.pollSeconds * 1000)
  }

  async function activate(orca: OrcaWorkerApi): Promise<void> {
    worker = orca
    stopping = false
    lastSwitches = {}
    try {
      const saved = asRecord(await orca.storage.get(LAST_SWITCHES_KEY))
      for (const provider of SUPPORTED_PROVIDERS) {
        const entry = asRecord(saved[provider])
        if (typeof entry.at === 'number' && Number.isFinite(entry.at) && entry.at > 0 &&
          typeof entry.from === 'string' && typeof entry.to === 'string') {
          lastSwitches[provider] = { provider, at: entry.at, from: entry.from, to: entry.to,
            ...(entry.reason === 'manual' || entry.reason === 'threshold' ? { reason: entry.reason } : {}) }
        }
      }
    } catch { /* first run */ }
    orca.panels.handle('rotator.status', () => current)
    orca.panels.handle('rotator.refresh', async () => { await runCheck(); return current })
    orca.panels.handle('rotator.switchNow', async ({ provider }) => { await manualSwitch(provider); return current })
    orca.commands.register('account-rotator.refresh', async () => { await runCheck(); return 'Account usage checked.' })
    orca.commands.register('account-rotator.switchNext', async () => { await manualSwitch(); return 'Default changed for new launches. Existing chats were not migrated.' })
    orca.events.on('agent.status.changed', () => {
      // Leading-edge scheduling avoids starvation under a stream of agent events.
      if (!pendingTimer) pendingTimer = setTimeout(() => { pendingTimer = undefined; void runCheck() }, 800)
    })
    orca.settings.onDidChange(() => {
      if (operation) settingsChangedDuringOperation = true
      else void runCheck().then(() => schedulePoll(current))
    })
    await runCheck()
    schedulePoll(current)
  }

  async function deactivate(): Promise<void> {
    stopping = true
    if (pollTimer) clearInterval(pollTimer)
    if (pendingTimer) clearTimeout(pendingTimer)
    pollTimer = undefined
    pendingTimer = undefined
    await operation?.catch(() => {})
    worker = null
  }
  return { default: activate, deactivate }
}

const main = createWorker()
export default main.default
export const deactivate = main.deactivate
