// The panel <-> worker contract, declared once for both surfaces.
export {}

export type RotationWindow = 'session' | 'weekly'
export type AccountProvider = 'codex' | 'claude' | 'antigravity' | 'opencode' | 'devin'

export interface RotatorSettings {
  enabled: boolean
  thresholdPercent: number
  window: RotationWindow
  /** Comma-separated provider ids, or `all`. */
  providerFilter: string
  pollSeconds: number
  notify: boolean
}

export interface LastSwitch {
  provider: AccountProvider
  at: number
  from: string
  to: string
  reason?: 'threshold' | 'manual'
}

export interface AccountStatus {
  id: string
  shortId: string
  label: string
  managed: boolean
  active: boolean
  sessionPercent: number | null
  weeklyPercent: number | null
  sessionResetsAt: number | null
  weeklyResetsAt: number | null
  status: string
  updatedAt: number
  usageWarning: string | null
}

export interface ProviderStatus {
  provider: AccountProvider
  label: string
  activeAccountId: string
  accounts: AccountStatus[]
  activePercent: number | null
  thresholdReached: boolean
  nextAccountId: string | null
  lastSwitch: LastSwitch | null
}

export interface RotatorStatus extends RotatorSettings {
  providers: ProviderStatus[]
  workingAgents: number
  lastError: string | null
  lastCheckedAt: number
  busy: boolean
}

declare module 'orca' {
  interface PluginRequests {
    'rotator.status': { output: RotatorStatus }
    'rotator.refresh': { output: RotatorStatus }
    'rotator.switchNow': { input: { provider: AccountProvider }; output: RotatorStatus }
  }
  interface PluginPanelEvents {
    'rotator.changed': RotatorStatus
  }
}
