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
import { chooseNextAccount, accountPercent } from './rotator'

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
  return value === null ? 'Unknown' : `${Math.round(value)}% used`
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
        Changes the default for new launches at {s.thresholdPercent}% used in the {windowText} window. Checks every {s.pollSeconds}s.
      </Text>
      <Card title="Existing chats are not migrated">
        <Text tone="warning" size="xs">
          Existing chats can keep using the old account past the threshold. Switch their account in Orca or restart them to move.
          This plugin cannot enforce a per-chat limit. Used quota only falls when the provider's usage window resets.
        </Text>
      </Card>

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
          const hasOtherManaged = provider.provider === 'opencode' || provider.provider === 'devin'
            ? provider.accounts.some((account) => account.managed && !account.active)
            : !!chooseNextAccount(provider.accounts, provider.activeAccountId, s.thresholdPercent, s.window)
          const oldHigh = provider.accounts.filter((account) => !account.active &&
            ((accountPercent(account, s.window) ?? 0) >= s.thresholdPercent ||
              (account.sessionPercent ?? 0) >= 100 || (account.weeklyPercent ?? 0) >= 100))
          return (
            <Card
              key={provider.provider}
              title={provider.label}
              description={`${provider.accounts.length} account${provider.accounts.length === 1 ? '' : 's'}`}
            >
              <Stack gap="xs">
                <Row justify="between">
                  <Text weight="semibold">{active ? `${active.label} · default` : 'No default account'}</Text>
                  <Badge tone={providerTone(provider)}>{percentText(provider.activePercent)}</Badge>
                </Row>
                {active?.sessionPercent !== null && active?.sessionPercent !== undefined
                  ? <Progress label="5-hour used" value={active.sessionPercent} /> : <Text muted size="xs">5-hour usage unavailable</Text>}
                {active?.weeklyPercent !== null && active?.weeklyPercent !== undefined
                  ? <Progress label="Weekly used" value={active.weeklyPercent} /> : <Text muted size="xs">Weekly usage unavailable</Text>}
                {provider.accounts.map((account) => (
                  <Stack key={account.id} gap="xs">
                    <Text muted size="xs">
                      {account.label} · {account.shortId}
                      {account.active ? ' · default for new launches' : ''}
                    </Text>
                    <Text size="xs">
                      5h: {percentText(account.sessionPercent)} · Week: {percentText(account.weeklyPercent)}
                    </Text>
                    {account.usageWarning ? <Text tone="warning" size="xs">{account.usageWarning}</Text> : null}
                    {account.sessionResetsAt ? <Text muted size="xs">5h reset: {new Date(account.sessionResetsAt).toLocaleString()}</Text> : null}
                  </Stack>
                ))}
                {oldHigh.length > 0 ? <Text tone="warning" size="xs">
                  {oldHigh.map((account) => account.shortId).join(', ')} above threshold. Existing chats may still use these accounts.
                </Text> : null}
                {provider.thresholdReached && provider.nextAccountId ? (
                  <Text muted size="xs">
                    Threshold reached; checking the switch cooldown and current account state.
                  </Text>
                ) : null}
                {provider.thresholdReached && !provider.nextAccountId ? (
                  <Text tone="danger" size="xs">
                    Threshold reached, but no other account has fresh, available quota below it.
                  </Text>
                ) : null}
                {provider.lastSwitch ? (
                  <Text muted size="xs">
                    Last default switch{provider.lastSwitch.reason ? ` (${provider.lastSwitch.reason})` : ''}: {new Date(provider.lastSwitch.at).toLocaleString()} · {provider.lastSwitch.from.slice(0, 6)} →{' '}
                    {provider.lastSwitch.to.slice(0, 6)}
                  </Text>
                ) : null}
                <Row gap="xs">
                  <Button
                    variant="outline"
                    onPress={() => void switchNow(provider.provider)}
                    disabled={b || s.busy || !hasOtherManaged}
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
        defaults only · providers: {s.providerFilter}
      </Text>
    </Stack>
  )
}
