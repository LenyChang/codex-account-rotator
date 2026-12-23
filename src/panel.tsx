// No build step: Orca transpiles this TSX when the panel loads.
import {
  atom,
  Badge,
  Button,
  Card,
  Heading,
  plugin,
  Progress,
  read,
  Row,
  set,
  Stack,
  Text,
  type PanelContext
} from 'orca'
import type { RotatorStatus } from './protocol'

const status = atom<RotatorStatus | null>(null)
const busy = atom(false)
const error = atom<string | null>(null)

type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

function errorText(value: unknown): string {
  const rec = value && typeof value === 'object' ? (value as { code?: unknown; message?: unknown }) : {}
  const code = typeof rec.code === 'string' ? rec.code : ''
  const message = typeof rec.message === 'string' ? rec.message : 'Could not reach the plugin worker.'
  return code ? `${code}: ${message}` : message
}

function badgeTone(s: RotatorStatus): Tone {
  if (!s.enabled) return 'neutral'
  if (!s.thresholdReached) return 'accent'
  return s.nextAccountId ? 'warning' : 'danger'
}

async function refresh(): Promise<void> {
  set(busy, true)
  set(error, null)
  try {
    set(status, await plugin.request('rotator.refresh'))
  } catch (e) {
    set(error, errorText(e))
  } finally {
    set(busy, false)
  }
}

async function switchNow(): Promise<void> {
  set(busy, true)
  set(error, null)
  try {
    set(status, await plugin.request('rotator.switchNow'))
  } catch (e) {
    set(error, errorText(e))
  } finally {
    set(busy, false)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('rotator.changed', (next) => set(status, next)))
  void plugin
    .request('rotator.status')
    .then((next) => set(status, next))
    .catch((e) => set(error, errorText(e)))
}

export default function Panel() {
  const s = read(status)
  const b = read(busy)
  const e = read(error)

  if (!s) {
    return (
      <Stack gap="sm">
        <Heading>Codex Account Rotator</Heading>
        <Text muted>Reading Orca account usage…</Text>
        {e ? <Text tone="danger">{e}</Text> : null}
      </Stack>
    )
  }

  const active = s.accounts.find((account) => account.active)
  const windowText = s.window === 'weekly' ? 'weekly' : '5-hour'
  const hasOtherManaged = s.accounts.some((account) => account.managed && !account.active)

  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>Codex Account Rotator</Heading>
        <Badge tone={badgeTone(s)}>{s.enabled ? `${s.thresholdPercent}% · ${windowText}` : 'Paused'}</Badge>
      </Row>
      <Text muted size="xs">
        Switches the default Codex account when the active account reaches {s.thresholdPercent}% of the {windowText} window
        {s.waitForIdle ? ', after working agents finish their current turn' : ''}. Existing chats keep their account until restarted.
      </Text>

      {e ? <Text tone="danger">{e}</Text> : null}
      {s.lastError ? (
        <Card title="Last error">
          <Text tone="danger">{s.lastError}</Text>
        </Card>
      ) : null}

      <Card title="Active account" description={active ? active.label : 'No active Codex account'}>
        {active ? (
          <Stack gap="xs">
            <Row justify="between">
              <Text weight="semibold">{active.label}</Text>
              <Text muted size="xs">
                {active.shortId}
              </Text>
            </Row>
            <Progress label="5-hour window" value={active.sessionPercent ?? 0} />
            <Progress label="Weekly window" value={active.weeklyPercent ?? 0} />
            <Text muted size="xs">
              {active.sessionPercent === null && active.weeklyPercent === null
                ? 'Usage unavailable'
                : 'Usage as last reported by Orca'}
            </Text>
          </Stack>
        ) : (
          <Text muted size="xs">
            Orca did not report an active Codex account.
          </Text>
        )}
      </Card>

      <Stack gap="xs">
        <Text weight="semibold">Accounts</Text>
        {s.accounts.length === 0 ? (
          <Text muted size="xs">
            No managed Codex accounts reported.
          </Text>
        ) : (
          s.accounts.map((account) => (
            <Card key={account.id} title={account.label} description={account.active ? 'Active' : account.managed ? 'Managed' : 'System'}>
              <Row justify="between">
                <Text muted size="xs">
                  5-hour
                </Text>
                <Text>{account.sessionPercent === null ? '—' : `${Math.round(account.sessionPercent)}%`}</Text>
              </Row>
              <Row justify="between">
                <Text muted size="xs">
                  Weekly
                </Text>
                <Text>{account.weeklyPercent === null ? '—' : `${Math.round(account.weeklyPercent)}%`}</Text>
              </Row>
            </Card>
          ))
        )}
      </Stack>

      <Row gap="xs">
        <Button onPress={() => void refresh()} disabled={b}>
          {b ? 'Working…' : 'Refresh'}
        </Button>
        <Button variant="outline" onPress={() => void switchNow()} disabled={b || !hasOtherManaged}>
          Switch now
        </Button>
      </Row>

      {s.thresholdReached && s.nextAccountId ? (
        <Text muted size="xs">
          {s.workingAgents > 0
            ? `Waiting for ${s.workingAgents} working agent${s.workingAgents === 1 ? '' : 's'} to finish before switching.`
            : 'Threshold reached; the next eligible account is queued.'}
        </Text>
      ) : null}
      {s.thresholdReached && !s.nextAccountId ? (
        <Text tone="danger" size="xs">
          Threshold reached, but no other managed account is below the threshold.
        </Text>
      ) : null}
      {s.lastSwitch ? (
        <Text muted size="xs">
          Last switch: {new Date(s.lastSwitch.at).toLocaleString()} · {s.lastSwitch.from.slice(0, 6)} → {s.lastSwitch.to.slice(0, 6)}
        </Text>
      ) : null}
      <Text muted size="xs">
        Polls every {s.pollSeconds}s · {s.notify ? 'notifications on' : 'notifications off'} ·{' '}
        {s.waitForIdle ? 'waits for idle' : 'switches immediately'}
      </Text>
    </Stack>
  )
}
