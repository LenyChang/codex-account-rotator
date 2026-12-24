import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'
import { createWorker } from './worker'

const A = 'aaaaaaaa-1111-4111-8111-111111111111'
const B = 'bbbbbbbb-2222-4222-8222-222222222222'
const NOW = 1_000_000

function fakeCli(a = 65, b = 10) {
  const state = {
    active: A, reads: 0, calls: [] as string[][],
    fail: false, mismatch: false, staleOwner: false, changeDuringCheck: false, postSwitchFailure: false
  }
  function reading(accountId: string, used: number) {
    return { status: 'ok', updatedAt: NOW,
      session: { usedPercent: used, resetsAt: NOW + 3_600_000 },
      weekly: { usedPercent: 20, resetsAt: NOW + 3_600_000 },
      usageMetadata: { readingAccount: { accountId, runtime: 'host' } } }
  }
  const run = async (args: readonly string[]) => {
    state.calls.push([...args])
    if (args[1] === 'select') {
      if (state.fail) throw new Error('Selection failed')
      state.active = args[args.indexOf('--account') + 1]
      if (state.postSwitchFailure) throw new Error('Connection lost after selection')
      return JSON.stringify({ ok: true, result: { activeAccountId: state.mismatch ? A : state.active } })
    }
    state.reads++
    if (state.changeDuringCheck && state.reads === 2) state.active = B
    const top = state.staleOwner ? A : state.active
    return JSON.stringify({ ok: true, result: {
      codex: { activeAccountId: state.active, accounts: [{ id: A }, { id: B }] },
      rateLimits: {
        codex: reading(top, top === A ? a : b),
        inactiveCodexAccounts: [{ accountId: state.active === A ? B : A,
          rateLimits: reading(state.active === A ? B : A, state.active === A ? b : a) }]
      }
    } })
  }
  return { state, run, selections: () => state.calls.filter((args) => args[1] === 'select') }
}

function testHost(extra: Parameters<typeof mockHost>[0] = {}) {
  return mockHost({ settings: { waitForIdle: true }, results: {
    'statusBar.update': () => ({ ok: true }),
    'notifications.show': () => ({ ok: true }),
    'agents.list': () => ({ agents: [{ agent: 'codex', state: 'working' }, { agent: 'claude', state: 'working' }] })
  }, ...extra })
}

test('automatically changes the default at 60% despite working agents and the legacy idle setting', async () => {
  const cli = fakeCli(60)
  const host = testHost()
  const worker = await mountWorker(createWorker(cli.run, () => NOW), { host })
  try {
    const status = await worker.request('rotator.status')
    assert.equal(status.providers[0].activeAccountId, B)
    assert.equal(cli.selections().length, 1)
    assert.equal(cli.selections()[0].includes('--json'), true)
    assert.equal(host.callsOf('agents.list').length, 0)
    assert.equal(status.providers[0].lastSwitch?.reason, 'threshold')
    assert.ok(worker.logs.some((line) => line.includes('existing chats were not migrated')))
    assert.equal(worker.refusals.length, 0)
  } finally { await worker.deactivate() }
})

test('does not select before threshold and refuses an exhausted manual target', async () => {
  const cli = fakeCli(13, 100)
  const worker = await mountWorker(createWorker(cli.run, () => NOW), { host: testHost() })
  try {
    assert.equal(cli.selections().length, 0)
    await assert.rejects(() => worker.request('rotator.switchNow', { provider: 'codex' }))
    assert.equal(cli.selections().length, 0)
    assert.equal(cli.state.active, A)
  } finally { await worker.deactivate() }
})

test('keeps the cooldown across worker restarts', async () => {
  const cli = fakeCli()
  const host = testHost({ storage: { 'lastSwitches.v1': { codex: { provider: 'codex', at: NOW - 1, from: B, to: A } } } })
  const worker = await mountWorker(createWorker(cli.run, () => NOW), { host })
  try {
    assert.equal(cli.selections().length, 0)
    await assert.rejects(() => worker.request('rotator.switchNow', { provider: 'codex' }))
    assert.equal(cli.selections().length, 0)
  } finally { await worker.deactivate() }
})

test('a failed selection never records success or sends a success notification', async () => {
  for (const mode of ['fail', 'mismatch'] as const) {
    const cli = fakeCli()
    cli.state[mode] = true
    const host = testHost()
    const worker = await mountWorker(createWorker(cli.run, () => NOW), { host })
    try {
      const status = await worker.request('rotator.status')
      assert.ok(status.lastError)
      assert.equal(status.providers[0].lastSwitch, null)
      assert.equal(host.callsOf('notifications.show').length, 0)
    } finally { await worker.deactivate() }
  }
})

test('revalidates before selection and respects a concurrent user account change', async () => {
  const cli = fakeCli()
  cli.state.changeDuringCheck = true
  const worker = await mountWorker(createWorker(cli.run, () => NOW), { host: testHost() })
  try {
    assert.equal(cli.selections().length, 0)
    assert.equal((await worker.request('rotator.status')).providers[0].activeAccountId, B)
  } finally { await worker.deactivate() }
})

test('old-account usage after selection does not switch the new default back', async () => {
  const cli = fakeCli(100, 10)
  cli.state.staleOwner = true
  let time = NOW
  const worker = await mountWorker(createWorker(cli.run, () => time), { host: testHost() })
  try {
    time += 61_000
    const status = await worker.request('rotator.refresh')
    assert.equal(status.providers[0].activeAccountId, B)
    assert.equal(status.providers[0].activePercent, null)
    assert.equal(cli.selections().length, 1)
  } finally { await worker.deactivate() }
})

test('an ambiguous selection is reconciled by the next read without selecting twice', async () => {
  const cli = fakeCli()
  cli.state.postSwitchFailure = true
  const worker = await mountWorker(createWorker(cli.run, () => NOW), { host: testHost() })
  try {
    assert.ok((await worker.request('rotator.status')).lastError)
    const next = await worker.request('rotator.refresh')
    assert.equal(next.providers[0].activeAccountId, B)
    assert.equal(next.lastError, null)
    assert.equal(cli.selections().length, 1)
  } finally { await worker.deactivate() }
})

test('overlapping refreshes share one CLI read', async () => {
  const cli = fakeCli(13, 100)
  const worker = await mountWorker(createWorker(cli.run, () => NOW), { host: testHost() })
  try {
    const reads = cli.state.reads
    await Promise.all([worker.request('rotator.refresh'), worker.request('rotator.refresh')])
    assert.equal(cli.state.reads, reads + 1)
    assert.equal(cli.selections().length, 0)
  } finally { await worker.deactivate() }
})

test('manual selection records its reason and cannot immediately flip back', async () => {
  const cli = fakeCli(13, 10)
  const worker = await mountWorker(createWorker(cli.run, () => NOW), { host: testHost() })
  try {
    const status = await worker.request('rotator.switchNow', { provider: 'codex' })
    assert.equal(status.providers[0].lastSwitch?.reason, 'manual')
    assert.equal(status.providers[0].activeAccountId, B)
    await assert.rejects(() => worker.request('rotator.switchNow', { provider: 'codex' }))
    assert.equal(cli.selections().length, 1)
  } finally { await worker.deactivate() }
})

test('disabling automation while reading usage prevents the pending selection', async () => {
  const cli = fakeCli()
  const host = testHost()
  let reads = 0
  host.respond('settings.get', () => ({ settings: { enabled: ++reads === 1 } }))
  const worker = await mountWorker(createWorker(cli.run, () => NOW), { host })
  try {
    assert.ok(reads >= 2)
    assert.equal(cli.selections().length, 0)
    assert.equal(cli.state.active, A)
  } finally { await worker.deactivate() }
})

test('settings failure never falls back to enabled automation', async () => {
  const cli = fakeCli()
  const host = testHost()
  host.respond('settings.get', () => { throw new Error('Settings unavailable') })
  const worker = await mountWorker(createWorker(cli.run, () => NOW), { host })
  try {
    assert.equal(cli.state.calls.length, 0)
    assert.ok((await worker.request('rotator.status')).lastError)
  } finally { await worker.deactivate() }
})

test('reports a paused status without touching the CLI', async () => {
  const host = mockHost({
    settings: { enabled: false },
    results: { 'statusBar.update': () => ({ ok: true }) }
  })
  const worker = await mountWorker(main, { host })
  const status = await worker.request('rotator.status')
  assert.equal(status.enabled, false)
  assert.equal(status.thresholdPercent, 60)
  assert.equal(status.window, 'session')
  assert.equal(status.providers.length, 0)
  assert.equal(worker.refusals.length, 0)
  assert.ok(worker.posts.some((post) => post.event === 'rotator.changed'))
  await worker.deactivate()
})

test('a paused refresh stays paused and keeps the status bar in sync', async () => {
  const host = mockHost({
    settings: { enabled: false },
    results: { 'statusBar.update': () => ({ ok: true }) }
  })
  const worker = await mountWorker(main, { host })
  const status = await worker.request('rotator.refresh')
  assert.equal(status.enabled, false)
  assert.equal(status.lastError, null)
  assert.equal(host.callsOf('statusBar.update').length > 0, true)
  assert.equal(worker.refusals.length, 0)
  await worker.deactivate()
})
