// The panel <-> worker contract, declared once for both surfaces.
export {}

export type RotationWindow = 'session' | 'weekly'

export interface RotatorSettings {
  enabled: boolean
  thresholdPercent: number
  window: RotationWindow
  waitForIdle: boolean
  pollSeconds: number
  notify: boolean
}

export interface LastSwitch {
  at: number
  from: string
  to: string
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
}

export interface RotatorStatus extends RotatorSettings {
  activeAccountId: string
  accounts: AccountStatus[]
  activePercent: number | null
  thresholdReached: boolean
  nextAccountId: string | null
  workingAgents: number
  lastSwitch: LastSwitch | null
  lastError: string | null
  lastCheckedAt: number
  busy: boolean
}

declare module 'orca' {
  interface PluginRequests {
    'rotator.status': { output: RotatorStatus }
    'rotator.refresh': { output: RotatorStatus }
    'rotator.switchNow': { output: RotatorStatus }
  }
  interface PluginPanelEvents {
    'rotator.changed': RotatorStatus
  }
}
