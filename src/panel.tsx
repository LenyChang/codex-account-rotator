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
import type { AccountProvider, ProviderStatus, RotatorStatus } from './protocol'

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
  if (!s.providers.some((provider) => provider.thresholdReached)) return 'accent'
  return s.providers.some((provider) => provider.thresholdReached && provider.nextAccountId) ? 'warning' : 'danger'
}

function percentText(value: number | null): string {
  return value === null ? '—' : `${Math.round(value)}%`
}

function providerTone(provider: ProviderStatus): Tone {
  if (!provider.thresholdReached) return 'accent'
  return provider.nextAccountId ? 'warning' : 'danger'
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

async function switchNow(provider: AccountProvider): Promise<void> {
  set(busy, true)
  set(error, null)
  try {
    set(status, await plugin.request('rotator.switchNow', { provider }))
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
        <Heading>Agent Account Rotator</Heading>
        <Text muted>Reading Orca account usage…</Text>
        {e ? <Text tone="danger">{e}</Text> : null}
      </Stack>
    )
  }

  const windowText = s.window === 'weekly' ? 'weekly' : '5-hour'

  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>Agent Account Rotator</Heading>
        <Badge tone={badgeTone(s)}>{s.enabled ? `${s.thresholdPercent}% · ${windowText}` : 'Paused'}</Badge>
      </Row>
      <Text muted size="xs">
        Switches each provider's default account when its active account reaches {s.thresholdPercent}% of the {windowText} window
        {s.waitForIdle ? ', after working agents finish their current turn' : ''}. Existing chats keep their account until restarted.
      </Text>

      {e ? <Text tone="danger">{e}</Text> : null}
      {s.lastError ? (
        <Card title="Last error">
          <Text tone="danger">{s.lastError}</Text>
        </Card>
      ) : null}

      {s.providers.length === 0 ? (
        <Text muted size="xs">
          No managed accounts reported. Add accounts in Orca Settings → AI Provider Accounts, or set Providers to `all`.
        </Text>
      ) : (
        s.providers.map((provider) => {
          const active = provider.accounts.find((account) => account.active)
          const hasOtherManaged = provider.accounts.some((account) => account.managed && !account.active)
          return (
            <Card
              key={provider.provider}
              title={provider.label}
              description={`${provider.accounts.length} account${provider.accounts.length === 1 ? '' : 's'}`}
            >
              <Stack gap="xs">
                <Row justify="between">
                  <Text weight="semibold">{active ? active.label : 'No active account'}</Text>
                  <Badge tone={providerTone(provider)}>{percentText(provider.activePercent)}</Badge>
                </Row>
                <Progress label="5-hour window" value={active?.sessionPercent ?? 0} />
                <Progress label="Weekly window" value={active?.weeklyPercent ?? 0} />
                {provider.accounts.map((account) => (
                  <Row key={account.id} justify="between">
                    <Text muted size="xs">
                      {account.label} · {account.shortId}
                      {account.active ? ' · active' : ''}
                    </Text>
                    <Text size="xs">
                      {percentText(account.sessionPercent)} / {percentText(account.weeklyPercent)}
                    </Text>
                  </Row>
                ))}
                {provider.thresholdReached && provider.nextAccountId && s.workingAgents > 0 ? (
                  <Text muted size="xs">
                    Waiting for {s.workingAgents} working agent{s.workingAgents === 1 ? '' : 's'} to finish before switching.
                  </Text>
                ) : null}
                {provider.thresholdReached && provider.nextAccountId && s.workingAgents === 0 ? (
                  <Text muted size="xs">
                    Threshold reached; the next eligible account is queued.
                  </Text>
                ) : null}
                {provider.thresholdReached && !provider.nextAccountId ? (
                  <Text tone="danger" size="xs">
                    Threshold reached, but no other managed account is below the threshold.
                  </Text>
                ) : null}
                {provider.lastSwitch ? (
                  <Text muted size="xs">
                    Last switch: {new Date(provider.lastSwitch.at).toLocaleString()} · {provider.lastSwitch.from.slice(0, 6)} →{' '}
                    {provider.lastSwitch.to.slice(0, 6)}
                  </Text>
                ) : null}
                <Row gap="xs">
                  <Button
                    variant="outline"
                    onPress={() => void switchNow(provider.provider)}
                    disabled={b || !hasOtherManaged}
                  >
                    Switch {provider.label} now
                  </Button>
                </Row>
              </Stack>
            </Card>
          )
        })
      )}

      <Row gap="xs">
        <Button onPress={() => void refresh()} disabled={b}>
          {b ? 'Working…' : 'Refresh'}
        </Button>
      </Row>

      <Text muted size="xs">
        Polls every {s.pollSeconds}s · {s.notify ? 'notifications on' : 'notifications off'} ·{' '}
        {s.waitForIdle ? 'waits for idle' : 'switches immediately'} · providers: {s.providerFilter}
      </Text>
    </Stack>
  )
}
