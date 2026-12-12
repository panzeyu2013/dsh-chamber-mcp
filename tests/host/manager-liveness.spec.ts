/**
 * Manager liveness / scheduler / action-journal fault-injection suite (host lane).
 *
 * Turns the systemic-audit probes (H1–H7, H2b, H5b, N0) into permanent specs for
 * the 0.2.8 bounded-teardown + journal + per-server-lane design:
 * - every seam is budgeted, so a wedged await lets the lane advance (never a
 *   permanent pending action) and converts to failed{cleanup} when unconfirmed;
 * - a per-server lane keeps one server's wedge away from another server's
 *   actions and from the ready→connected status continuation (H1/H4);
 * - runAction journals received/queued/started/settled + actionId join/replay,
 *   projects lastAction/actions/chain into the status wire;
 * - the process cleanup latch survives one manager generation.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'
import type { McpConnectionStatus } from '@deepseek-ai/dsh-mcp-client'
import type { McpScopeDoc, ServerDef, StreamableHttpServerDef } from '../../src/shared/model.js'
import { bootManager, stdioRow, waitFor, type BootedManager } from '../support/manager-kit.js'
import { FakeSeat } from '../support/fake-seat.js'
import { makeLogger } from '../support/fixture-kit.js'

const CONNECTED: McpConnectionStatus = { state: 'connected', toolCount: 0, connectedAt: 1_000 }

interface Deferred<T> { promise: Promise<T>; resolve(value: T): void }

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((onResolve) => { resolve = onResolve })
  return { promise, resolve }
}

function docOf(servers: ServerDef[]): McpScopeDoc {
  return { servers, overrides: {} }
}

/** One streamable-http OAuth row (explicit block enables authorization). */
function oauthRow(serverName: string): StreamableHttpServerDef {
  return { serverName, transport: 'streamable-http', url: 'http://127.0.0.1:1/mcp', headers: [], oauth: {} }
}

function phaseOf(b: BootedManager, name: string): string {
  return b.manager.runtimeStatus(name).servers[0]?.phase ?? 'missing'
}

describe('manager liveness: bounded teardown lets the lane advance', () => {
  it('keeps an unconfirmed seat teardown latched across subsequent definition changes', async () => {
    const name = 'throwing-seat'
    const b = await bootManager({ doc: docOf([stdioRow(name)]), seat: { readyStatus: CONNECTED } })
    try {
      await b.manager.connect(name)
      const seat = b.seats.get(name)!
      const dispose = vi.spyOn(seat, 'disposeSeat').mockRejectedValueOnce(new Error('close failed'))
      b.setDoc(docOf([stdioRow(name, { cwd: '/changed' })]))
      b.manager.reconcile()
      await waitFor(() => b.manager.runtimeStatus(name).servers[0]?.error?.code === 'cleanup', 'unconfirmed seat')
      expect(dispose).toHaveBeenCalledTimes(1)
      expect(b.applier.captures.has(name)).toBe(false)
      b.setDoc(docOf([stdioRow(name, { cwd: '/again' })]))
      b.manager.reconcile()
      await expect(b.manager.connect(name)).rejects.toMatchObject({ code: 'cleanup' })
      expect(b.seatHistory).toHaveLength(1)
    } finally {
      await b.dispose()
    }
  })

  it('settles a restart whose instance teardown is wedged and quarantines only that server (H1)', async () => {
    const gate = deferred<void>()
    const alpha = stdioRow('alpha1', { closeTimeoutMs: 5 })
    const b = await bootManager({
      doc: docOf([alpha, stdioRow('beta1')]),
      seat: (name: string) => (name === 'alpha1'
        ? { readyStatus: CONNECTED, disposeGate: gate.promise }
        : { readyStatus: CONNECTED }),
      budgets: { teardownMs: 80 },
    })
    try {
      b.manager.reconcile()
      await waitFor(() => phaseOf(b, 'alpha1') === 'connected' && phaseOf(b, 'beta1') === 'connected', 'both connected')
      const startedAt = Date.now()
      const alphaRestart = b.manager.restart('alpha1')
      // The wedged alpha teardown must not delay the other server's action.
      const betaStartedAt = Date.now()
      await b.manager.restart('beta1')
      expect(Date.now() - betaStartedAt).toBeLessThan(1_000)
      await expect(alphaRestart).resolves.toMatchObject({ name: 'alpha1' })
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(70)
      const row = b.manager.runtimeStatus('alpha1').servers[0]!
      expect(row.phase).toBe('failed')
      expect(row.error?.code).toBe('cleanup')
      // The OTHER server is untouched by the quarantine.
      expect(['connected', 'connecting']).toContain(phaseOf(b, 'beta1'))
      expect(b.manager.runtimeStatus('beta1').servers[0]?.error).toBeUndefined()
      // Later actions on the quarantined server answer the fixed cleanup code.
      await expect(b.manager.restart('alpha1')).rejects.toMatchObject({ code: 'cleanup' })
    } finally {
      gate.resolve()
      await b.dispose()
    }
  }, 30_000)

  it('never opens a second live seat while a seat teardown is pending (H2b)', async () => {
    const gate = deferred<void>()
    const b = await bootManager({
      doc: docOf([stdioRow('seatlane')]),
      seat: { readyStatus: CONNECTED, seatDisposeGate: gate.promise },
      budgets: { mountMs: 120, seatDisposeMs: 60 },
    })
    try {
      b.manager.reconcile()
      await waitFor(() => phaseOf(b, 'seatlane') === 'connected', 'connected')
      // A definition change retires the seat (gated teardown) before mounting.
      b.setDoc(docOf([stdioRow('seatlane', { cwd: '/tmp' })]))
      b.manager.reconcile()
      await waitFor(() => (b.seats.get('seatlane')?.disposeSeatCalls ?? 0) === 1, 'seat teardown started')
      const probe = await b.manager.test('seatlane', { fresh: true })
      expect(probe.ok).toBe(false)
      // H2b: no second live seat/host for the same serverName.
      expect(b.seatHistory).toHaveLength(1)
      await waitFor(
        () => b.manager.runtimeStatus('seatlane').servers[0]?.error?.code === 'cleanup',
        'the cleanup latch after the seat budget expired',
      )
    } finally {
      gate.resolve()
      await b.dispose()
    }
  }, 30_000)

  it('aborts a wedged fresh probe at the combined deadline and leaves the live mount intact', async () => {
    const gate = deferred<void>()
    const b = await bootManager({
      doc: docOf([stdioRow('probe-clock', { closeTimeoutMs: 500 })]),
      seat: { readyStatus: CONNECTED, probeGate: gate.promise, ignoreAbortProbe: true },
    })
    try {
      await b.manager.connect('probe-clock')
      await waitFor(() => phaseOf(b, 'probe-clock') === 'connected', 'connected')
      vi.useFakeTimers()
      const probe = b.manager.test('probe-clock', { timeoutMs: 1_000 })
      // Probe + close + the 5s host margin.
      await vi.advanceTimersByTimeAsync(6_499)
      const seat = b.seats.get('probe-clock')!
      const signal = seat.probeCalls[0]?.options?.signal
      expect(signal?.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await expect(probe).resolves.toEqual({ ok: false, stage: 'connect', code: 'timeout' })
      expect(signal?.aborted).toBe(true)
      gate.resolve()
      await vi.advanceTimersByTimeAsync(0)
      await expect(b.manager.test('probe-clock')).resolves.toMatchObject({ ok: true })
      expect(seat.mounts).toBe(1)
      expect(seat.probeCalls).toHaveLength(1)
    } finally {
      vi.useRealTimers()
      gate.resolve()
      await b.dispose()
    }
  })

  it.each(['before', 'during'])('releases the disabled server’s temporary seat on caller abort (%s probe)', async mode => {
    const gate = deferred<void>()
    const b = await bootManager({
      doc: { ...docOf([stdioRow('temporary')]), disabled: { temporary: true } },
      seat: { probeGate: gate.promise },
    })
    const caller = new AbortController()
    try {
      if (mode === 'before') caller.abort()
      const pending = b.manager.test('temporary', undefined, caller.signal)
      const seat = await b.waitSeat('temporary')
      await waitFor(() => seat.probeCalls.length === 1, 'temporary probe')
      if (mode === 'during') caller.abort()
      await expect(pending).resolves.toMatchObject({ ok: false, stage: 'connect' })
      expect(seat.probeCalls[0]?.options?.signal?.aborted).toBe(true)
      expect(seat.disposeSeatCalls).toBe(1)
      expect(seat.mounts).toBe(0)
      expect(b.applier.captures.size).toBe(0)
    } finally {
      gate.resolve()
      await b.dispose()
    }
  })

  it('bounds the probe drain before a teardown even when the probe ignores abort (H3)', async () => {
    const probeGate = deferred<void>()
    const b = await bootManager({
      doc: docOf([stdioRow('drain')]),
      seat: {
        readyStatus: CONNECTED,
        probeGate: probeGate.promise,
        ignoreAbortProbe: true,
        probeResult: { ok: true, toolNames: ['add'], truncated: false, durationMs: 1, closeConfirmed: true },
      },
      budgets: { probeDrainMs: 40 },
    })
    try {
      b.manager.reconcile()
      await waitFor(() => phaseOf(b, 'drain') === 'connected', 'connected')
      const probing = b.manager.test('drain', { fresh: true })
      await waitFor(() => (b.seats.get('drain')?.probeCalls.length ?? 0) === 1, 'probe started')
      const startedAt = Date.now()
      await b.manager.disconnect('drain')
      expect(Date.now() - startedAt).toBeLessThan(2_000)
      expect(phaseOf(b, 'drain')).toBe('stopped')
      probeGate.resolve()
      await probing.catch(() => undefined)
    } finally {
      probeGate.resolve()
      await b.dispose()
    }
  }, 30_000)

  it('answers plugin dispose within its cap when a teardown is wedged (H5b)', async () => {
    const gate = deferred<void>()
    const b = await bootManager({
      doc: docOf([stdioRow('unload')]),
      seat: { readyStatus: CONNECTED, disposeGate: gate.promise },
      budgets: { pluginDisposeMs: 80 },
    })
    b.manager.reconcile()
    await waitFor(() => phaseOf(b, 'unload') === 'connected', 'connected')
    const startedAt = Date.now()
    await b.dispose()
    expect(Date.now() - startedAt).toBeLessThan(2_000)
    // The records are gone (the document row projects as unknown, not a live
    // phase) and the abandoned teardown is recorded as such.
    expect(b.manager.runtimeStatus().servers[0]?.phase).toBe('unknown')
    expect(b.lines.some((line) => line.message.includes('mcp-scope(dispose): event=abandoned'))).toBe(true)
    expect(b.applier.disposed).toBe(true)
    gate.resolve()
  }, 30_000)
})

describe('manager liveness: ready continuation and per-server isolation (H4)', () => {
  it('attaches a ready generation while another server lane is blocked', async () => {
    const gate = deferred<void>()
    const readyGate = deferred<void>()
    const b = await bootManager({
      doc: docOf([stdioRow('blocker'), stdioRow('readyish')]),
      seat: (name: string) => (name === 'blocker'
        ? { readyStatus: CONNECTED, disposeGate: gate.promise }
        : { readyGate: readyGate.promise, readyStatus: CONNECTED }),
      budgets: { teardownMs: 400 },
    })
    try {
      b.manager.reconcile()
      await waitFor(() => phaseOf(b, 'blocker') === 'connected', 'blocker connected')
      const wedged = b.manager.restart('blocker')
      await waitFor(() => phaseOf(b, 'readyish') === 'connecting', 'readyish mounting')
      readyGate.resolve()
      // The ready continuation must NOT queue behind the wedged blocker lane.
      await waitFor(() => phaseOf(b, 'readyish') === 'connected', 'readyish connected while blocker is wedged')
      gate.resolve()
      await wedged
    } finally {
      gate.resolve()
      await b.dispose()
    }
  }, 30_000)
})

describe('manager liveness: sign-out seams are bounded (H6)', () => {
  it('bounds a wedged grant deletion and still remounts, keeping the lane usable', async () => {
    const gate = deferred<void>()
    const b = await bootManager({
      doc: docOf([oauthRow('gh1')]),
      credentials: { deleteRecord: async () => { await gate.promise } },
      budgets: { deleteRecordMs: 40 },
    })
    try {
      b.manager.reconcile()
      const seat = await b.waitSeat('gh1')
      await waitFor(() => seat.instances.length === 1, 'the reconcile mount')
      const startedAt = Date.now()
      await expect(b.manager.signOut('gh1')).rejects.toMatchObject({ code: 'oauth-failed' })
      expect(Date.now() - startedAt).toBeLessThan(2_000)
      // The finally-remount still ran on the same lane.
      await waitFor(() => seat.instances.length === 2, 'the sign-out remount')
      // The lane advanced: a later restart settles normally.
      await b.manager.restart('gh1')
    } finally {
      gate.resolve()
      await b.dispose()
    }
  }, 30_000)
})

describe('manager action journal + chain projection (C1)', () => {
  it.each(['queued', 'running'])('records a departed caller while a %s restart still executes only once', async state => {
    const gate = deferred<void>()
    const caller = new AbortController()
    let now = 1_000
    const b = await bootManager({
      doc: docOf([stdioRow('abandon')]),
      seat: { readyStatus: CONNECTED, disposeGate: gate.promise },
      now: () => now,
    })
    try {
      await b.manager.connect('abandon')
      const seat = b.seats.get('abandon')!
      const request = { action: 'restart', server: 'abandon', actionId: 'one-restart' } as const
      if (state === 'queued') caller.abort()
      const first = b.manager.runAction(request, { signal: caller.signal })
      await waitFor(() => seat.instances[0]?.disposeCalls === 1, 'restart entered teardown')
      now = 1_250
      if (state === 'running') caller.abort()
      const abandonedAt = state === 'queued' ? 1_000 : 1_250
      expect(b.manager.runtimeStatus('abandon').servers[0]?.lastAction).toMatchObject({ state: 'running', abandonedAt })
      const joined = b.manager.runAction(request)
      gate.resolve()
      const [left, right] = await Promise.all([first, joined])
      expect(right).toEqual(left)
      expect(b.manager.runtimeStatus('abandon').servers[0]?.lastAction).toMatchObject({ state: 'settled', abandonedAt })
      await expect(b.manager.runAction(request)).resolves.toMatchObject({ outcome: 'replayed' })
      expect(b.lines.filter(line => line.message.includes('reason=caller-gone'))).toHaveLength(1)
      expect(seat.mounts).toBe(2)
    } finally {
      gate.resolve()
      await b.dispose()
    }
  })

  it('journals settled actions, replays a settled id and rejects a rebound id', async () => {
    const b = await bootManager({ doc: docOf([stdioRow('journal')]), seat: { readyStatus: CONNECTED } })
    try {
      b.manager.reconcile()
      await waitFor(() => phaseOf(b, 'journal') === 'connected', 'connected')
      const seat = b.seats.get('journal')!
      const first = await b.manager.runAction({ action: 'restart', server: 'journal', actionId: 'abc-1' })
      expect(first).toMatchObject({ name: 'journal', actionId: 'abc-1', outcome: 'settled' })
      const mountsAfterFirst = seat.mounts
      const replay = await b.manager.runAction({ action: 'restart', server: 'journal', actionId: 'abc-1' })
      expect(replay).toMatchObject({ actionId: 'abc-1', outcome: 'replayed' })
      expect(seat.mounts).toBe(mountsAfterFirst)
      await expect(
        b.manager.runAction({ action: 'connect', server: 'journal', actionId: 'abc-1' }),
      ).rejects.toMatchObject({ code: 'conflict' })
      // Same server/action but a CHANGED definition: the bound id is stale, not
      // rebound — the additive 409 tells the caller to retry with a fresh id.
      b.setDoc(docOf([stdioRow('journal', { cwd: '/tmp/other' })]))
      await expect(
        b.manager.runAction({ action: 'restart', server: 'journal', actionId: 'abc-1' }),
      ).rejects.toMatchObject({ code: 'stale' })
      const single = b.manager.runtimeStatus('journal').servers[0]!
      expect(single.lastAction).toMatchObject({ id: 'abc-1', action: 'restart', state: 'settled' })
      expect(single.actions).toHaveLength(1)
      const full = b.manager.runtimeStatus().servers[0]!
      expect(full.lastAction).toMatchObject({ id: 'abc-1' })
      expect(full.actions).toBeUndefined()
      expect(b.manager.runtimeStatus().chain).toMatchObject({ queued: 0, running: [], blocked: false })
    } finally {
      await b.dispose()
    }
  }, 30_000)

  it('joins a duplicate id that is still running instead of executing twice', async () => {
    const probeGate = deferred<void>()
    const b = await bootManager({
      doc: docOf([stdioRow('join')]),
      seat: {
        readyStatus: CONNECTED,
        probeGate: probeGate.promise,
        probeResult: { ok: true, toolNames: ['add'], truncated: false, durationMs: 1, closeConfirmed: true },
      },
    })
    try {
      b.manager.reconcile()
      await waitFor(() => phaseOf(b, 'join') === 'connected', 'connected')
      const seat = b.seats.get('join')!
      const first = b.manager.runAction({ action: 'test', server: 'join', probe: { fresh: true }, actionId: 'probe-1' })
      const second = b.manager.runAction({ action: 'test', server: 'join', probe: { fresh: true }, actionId: 'probe-1' })
      await waitFor(() => seat.probeCalls.length === 1, 'one probe execution')
      probeGate.resolve()
      const [left, right] = await Promise.all([first, second])
      expect(left).toMatchObject({ ok: true })
      expect(right).toEqual(left)
      expect(seat.probeCalls).toHaveLength(1)
    } finally {
      probeGate.resolve()
      await b.dispose()
    }
  }, 30_000)

  it('answers stale for a same-id retry while the original action is still queued', async () => {
    const gate = deferred<void>()
    const b = await bootManager({
      doc: docOf([stdioRow('joinstale')]),
      seat: { readyStatus: CONNECTED, disposeGate: gate.promise },
      budgets: { teardownMs: 5_000 },
    })
    try {
      b.manager.reconcile()
      await waitFor(() => phaseOf(b, 'joinstale') === 'connected', 'connected')
      const seat = b.seats.get('joinstale')!
      // A long teardown job (NO action id) holds the lane.
      const blocker = b.manager.restart('joinstale')
      await waitFor(() => (seat.instances[0]?.disposeCalls ?? 0) >= 1, 'teardown started')
      const queued = b.manager.runAction({ action: 'restart', server: 'joinstale', actionId: 'stale-queued' })
      b.setDoc(docOf([stdioRow('joinstale', { cwd: '/tmp/stale' })]))
      // The binding mismatch is detected BEFORE joining the queued entry.
      await expect(
        b.manager.runAction({ action: 'restart', server: 'joinstale', actionId: 'stale-queued' }),
      ).rejects.toMatchObject({ code: 'stale' })
      gate.resolve()
      await blocker
      // When the original job finally runs, the lane also refuses the stale binding.
      await expect(queued).rejects.toMatchObject({ code: 'stale' })
    } finally {
      gate.resolve()
      await b.dispose()
    }
  }, 30_000)

  it('caps the journal ring at eight newest-first entries', async () => {
    const b = await bootManager({ doc: docOf([stdioRow('ring')]), seat: { readyStatus: CONNECTED } })
    try {
      b.manager.reconcile()
      await waitFor(() => phaseOf(b, 'ring') === 'connected', 'connected')
      for (let index = 0; index < 10; index += 1) {
        const result = await b.manager.runAction({ action: 'restart', server: 'ring', actionId: 'ring-' + index })
        expect(result).toMatchObject({ actionId: 'ring-' + index })
      }
      const views = b.manager.runtimeStatus('ring').servers[0]!.actions!
      expect(views).toHaveLength(8)
      expect(views[0]!.id).toBe('ring-9')
      expect(views[7]!.id).toBe('ring-2')
    } finally {
      await b.dispose()
    }
  }, 30_000)

  it('prunes the journal after its TTL (a stale id executes again)', async () => {
    let clock = 1_000
    const b = await bootManager({
      doc: docOf([stdioRow('ttl')]),
      seat: { readyStatus: CONNECTED },
      now: () => clock,
      budgets: { actionJournalTtlMs: 100 },
    })
    try {
      b.manager.reconcile()
      await waitFor(() => phaseOf(b, 'ttl') === 'connected', 'connected')
      await b.manager.runAction({ action: 'restart', server: 'ttl', actionId: 'ttl-1' })
      expect(b.manager.runtimeStatus('ttl').servers[0]!.lastAction?.id).toBe('ttl-1')
      clock += 1_000
      const again = await b.manager.runAction({ action: 'restart', server: 'ttl', actionId: 'ttl-1' })
      expect(again).toMatchObject({ actionId: 'ttl-1', outcome: 'settled' })
    } finally {
      await b.dispose()
    }
  }, 30_000)
})

describe('manager lanes: capacity, queue deadline and logging (C2)', () => {
  it('answers a fixed conflict when the server queue is full', async () => {
    const gate = deferred<void>()
    let clock = 0
    const b = await bootManager({
      doc: docOf([stdioRow('cap')]),
      seat: { readyStatus: CONNECTED, disposeGate: gate.promise },
      now: () => clock,
      budgets: { teardownMs: 5_000, laneCapacity: 1 },
    })
    try {
      b.manager.reconcile()
      await waitFor(() => phaseOf(b, 'cap') === 'connected', 'connected')
      clock += 10
      const first = b.manager.restart('cap')
      await waitFor(() => (b.manager.runtimeStatus().chain?.running.length ?? 0) === 1, 'the running job')
      const second = b.manager.restart('cap')
      await expect(b.manager.restart('cap')).rejects.toMatchObject({ code: 'conflict' })
      gate.resolve()
      await Promise.all([first, second])
    } finally {
      gate.resolve()
      await b.dispose()
    }
  }, 30_000)

  it('logs a single heartbeat per blocked interval and stops after the queue drains', async () => {
    const gate = deferred<void>()
    const b = await bootManager({
      doc: docOf([stdioRow('heartbeat')]),
      seat: { readyStatus: CONNECTED, disposeGate: gate.promise },
      budgets: { blockedQueueMs: 1_000, teardownMs: 5_000, queueDeadlineMs: 4_000 },
    })
    const warnings = () => b.lines.filter(line => line.message.includes('event=blocked'))
    vi.useFakeTimers()
    try {
      await b.manager.connect('heartbeat')
      const running = b.manager.restart('heartbeat')
      await vi.advanceTimersByTimeAsync(0)
      const queued = b.manager.connect('heartbeat')
      await vi.advanceTimersByTimeAsync(999)
      expect(warnings()).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(1)
      expect(warnings()).toHaveLength(1)
      expect(warnings()[0]?.message).toContain('queued=1 oldestQueuedAgeMs=1000 running=1')
      gate.resolve()
      await Promise.all([running, queued])
      await vi.advanceTimersByTimeAsync(2_000)
      expect(warnings()).toHaveLength(1)
    } finally {
      vi.useRealTimers()
      gate.resolve()
      await b.dispose()
    }
  })

  it('abandons a job that sits queued past its deadline', async () => {
    const gate = deferred<void>()
    const b = await bootManager({
      doc: docOf([stdioRow('qdead')]),
      seat: { readyStatus: CONNECTED, disposeGate: gate.promise },
      budgets: { teardownMs: 5_000, queueDeadlineMs: 20 },
    })
    try {
      b.manager.reconcile()
      await waitFor(() => phaseOf(b, 'qdead') === 'connected', 'connected')
      const first = b.manager.restart('qdead')
      await waitFor(() => (b.manager.runtimeStatus().chain?.running.length ?? 0) === 1, 'the running job')
      const second = b.manager.restart('qdead')
      // Let the queue deadline fire, then release the running teardown.
      await new Promise((resolve) => setTimeout(resolve, 60))
      gate.resolve()
      await expect(second).rejects.toMatchObject({ code: 'timeout' })
      await first
    } finally {
      gate.resolve()
      await b.dispose()
    }
  }, 30_000)

  it('emits fixed queued/started/settled action log fields (N0)', async () => {
    const logger = makeLogger()
    const b = await bootManager({ doc: docOf([stdioRow('logs')]), seat: { readyStatus: CONNECTED }, logger })
    try {
      b.manager.reconcile()
      await waitFor(() => phaseOf(b, 'logs') === 'connected', 'connected')
      await b.manager.runAction({ action: 'restart', server: 'logs', actionId: 'log-1' })
      const messages = b.lines.map((line) => line.message)
      for (const event of ['queued', 'started', 'settled']) {
        expect(
          messages.some((message) => message.includes('event=' + event) && message.includes('action=restart') && message.includes('server=logs') && message.includes('id=log-1')),
          event + ' line',
        ).toBe(true)
      }
      expect(messages.some((message) => message.includes('event=settled') && message.includes('runMs=') && message.includes('totalMs='))).toBe(true)
    } finally {
      await b.dispose()
    }
  }, 30_000)
})

describe('manager process cleanup latch (I5)', () => {
  it('keeps one server blocked across a manager generation until the definition changes', async () => {
    const gate = deferred<void>()
    const first = await bootManager({
      doc: docOf([stdioRow('latch1')]),
      seat: { readyStatus: CONNECTED, disposeGate: gate.promise },
      budgets: { teardownMs: 40 },
    })
    try {
      first.manager.reconcile()
      await waitFor(() => phaseOf(first, 'latch1') === 'connected', 'first connected')
      await first.manager.restart('latch1')
      expect(first.manager.runtimeStatus('latch1').servers[0]?.error?.code).toBe('cleanup')
      // The plugin also waits on the seat's cached stop. Exercise its
      // entire default budget without holding a real worker for seven seconds.
      vi.useFakeTimers()
      const closing = first.dispose()
      // First the 40 ms instance retry, then the default 7 s seat budget.
      await vi.advanceTimersByTimeAsync(40 + 6_999)
      expect(first.applier.disposed).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(first.applier.disposed).toBe(true)
      await closing
    } finally {
      vi.useRealTimers()
      gate.resolve()
      await first.dispose()
    }
    const second = await bootManager({ doc: docOf([stdioRow('latch1')]), seat: { readyStatus: CONNECTED } })
    try {
      second.manager.reconcile()
      await waitFor(
        () => second.manager.runtimeStatus('latch1').servers[0]?.error?.code === 'cleanup',
        'the process latch is re-materialised',
      )
      await expect(second.manager.connect('latch1')).rejects.toMatchObject({ code: 'cleanup' })
      expect(second.seatHistory).toHaveLength(0)
      // A changed definition names new resources and releases the stale latch.
      second.setDoc(docOf([stdioRow('latch1', { cwd: '/tmp' })]))
      second.manager.reconcile()
      await waitFor(() => second.seatHistory.length === 1, 'the changed-definition mount')
    } finally {
      await second.dispose()
    }
  }, 30_000)
})

describe('manager seat single-flight (M1)', () => {
  it.each(['resolve', 'reject'])('retires a late factory result (%s) and retries on a fresh seat', async (outcome) => {
    const name = 'late-seat'
    const gate = deferred<void>()
    let calls = 0
    const b = await bootManager({
      doc: docOf([stdioRow(name)]),
      budgets: { mountMs: 250 },
      seatFactory: async (deps) => {
        if (++calls === 1) {
          await gate.promise
          if (outcome === 'reject') throw new Error('late factory failure')
        }
        return new FakeSeat(name, deps.epoch, { readyStatus: CONNECTED }, deps.onCaptureChanged)
      },
    })
    vi.useFakeTimers()
    try {
      const first = b.manager.connect(name)
      await vi.advanceTimersByTimeAsync(250)
      await expect(first).resolves.toMatchObject({ phase: 'failed' })
      gate.resolve()
      await vi.advanceTimersByTimeAsync(0)
      if (outcome === 'resolve') {
        expect(b.seatHistory[0]).toMatchObject({ alive: false, mounts: 0, disposeSeatCalls: 1 })
      } else {
        expect(b.seatHistory).toHaveLength(0)
      }
      expect(b.applier.captures.has(name)).toBe(false)
      await b.manager.connect(name)
      await vi.advanceTimersByTimeAsync(0)
      expect(calls).toBe(2)
      expect(b.seatHistory.at(-1)).toMatchObject({ alive: true, mounts: 1 })
      expect(phaseOf(b, name)).toBe('connected')
    } finally {
      vi.useRealTimers()
      gate.resolve()
      await b.dispose()
    }
  })

  it.each(['rejected', 'disposed'])('discards a %s seat creation before allowing another connect', async (failure) => {
    const name = 'unusable'
    let calls = 0
    const b = await bootManager({
      doc: docOf([stdioRow(name)]),
      seatFactory: async (deps) => {
        const seat = new FakeSeat(name, deps.epoch, { readyStatus: CONNECTED }, deps.onCaptureChanged)
        if (++calls === 1) {
          if (failure === 'rejected') throw new Error('failed')
          await seat.disposeSeat()
        }
        return seat
      },
    })
    try {
      await expect(b.manager.connect(name)).resolves.toMatchObject({ phase: 'failed' })
      expect(b.applier.captures.has(name)).toBe(false)
      await b.manager.connect(name)
      expect(calls).toBe(2)
      await waitFor(() => phaseOf(b, name) === 'connected', 'fresh seat connected')
    } finally {
      await b.dispose()
    }
  })

  it('creates one seat when a probe lease and a lane mount race for the same name', async () => {
    const gate = deferred<void>()
    const entered = deferred<void>()
    const b = await bootManager({
      doc: docOf([stdioRow('seatrace')]),
      seatFactory: async (deps) => {
        entered.resolve()
        await gate.promise
        return new FakeSeat(deps.serverName, deps.epoch, { readyStatus: CONNECTED }, deps.onCaptureChanged)
      },
    })
    try {
      const probe = b.manager.test('seatrace')
      const connect = b.manager.connect('seatrace')
      await entered.promise
      gate.resolve()
      const [probeResult] = await Promise.all([probe, connect])
      expect(probeResult.ok).toBe(true)
      expect(b.seatHistory).toHaveLength(1)
      expect(b.seatHistory[0]?.mounts).toBe(1)
    } finally {
      gate.resolve()
      await b.dispose()
    }
  }, 30_000)
})

describe('manager stale activation cleanup (M2)', () => {
  it('never merges a detached activation failure into a remounted generation', async () => {
    const gate = deferred<void>()
    const b = await bootManager({
      doc: docOf([stdioRow('stale')]),
      seat: { readyError: new Error('boom'), disposeGate: gate.promise },
    })
    try {
      b.manager.reconcile()
      await waitFor(() => phaseOf(b, 'stale') === 'failed', 'the first activation failed')
      const seat = b.seats.get('stale')
      expect(seat).toBeDefined()
      if (seat !== undefined) {
        // The next mount activates successfully and owns a fresh epoch.
        seat.options.readyError = undefined
        seat.options.readyStatus = CONNECTED
      }
      // connect() on the failed record mounts a fresh generation WITHOUT an
      // unmount, so the old activation-failure disposal is still in flight when
      // the new epoch publishes; its late result must be dropped (not merged).
      await b.manager.connect('stale')
      await waitFor(() => phaseOf(b, 'stale') === 'connected', 'the remounted generation connected')
      gate.resolve()
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(phaseOf(b, 'stale')).toBe('connected')
      expect(b.manager.runtimeStatus('stale').servers[0]?.error).toBeUndefined()
    } finally {
      gate.resolve()
      await b.dispose()
    }
  }, 30_000)
})

describe('manager plugin-dispose cleanup latch (M5)', () => {
  it('latches a server whose teardown is abandoned at the plugin dispose cap', async () => {
    const gate = deferred<void>()
    const first = await bootManager({
      doc: docOf([stdioRow('unloadlatch')]),
      seat: { readyStatus: CONNECTED, disposeGate: gate.promise },
      budgets: { pluginDisposeMs: 60 },
    })
    first.manager.reconcile()
    await waitFor(() => phaseOf(first, 'unloadlatch') === 'connected', 'the first generation connected')
    await first.dispose()
    expect(first.lines.some((line) => line.message.includes('mcp-scope(dispose): event=abandoned'))).toBe(true)
    const second = await bootManager({ doc: docOf([stdioRow('unloadlatch')]), seat: { readyStatus: CONNECTED } })
    try {
      second.manager.reconcile()
      await waitFor(
        () => second.manager.runtimeStatus('unloadlatch').servers[0]?.error?.code === 'cleanup',
        'the abandoned teardown latched the name',
      )
      await expect(second.manager.connect('unloadlatch')).rejects.toMatchObject({ code: 'cleanup' })
      expect(second.seatHistory).toHaveLength(0)
      // A changed definition may release the latch only AFTER the abandoned
      // teardown proves quiescence: with the gate still held nothing mounts.
      second.setDoc(docOf([stdioRow('unloadlatch', { cwd: '/tmp' })]))
      second.manager.reconcile()
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect(second.seatHistory).toHaveLength(0)
      gate.resolve()
      await waitFor(() => second.seatHistory.length === 1, 'the quiescent changed-definition mount')
    } finally {
      gate.resolve()
      await second.dispose()
    }
  }, 30_000)

  it('latches the record even when the abandoned teardown is in the dropSeat phase', async () => {
    const gate = deferred<void>()
    const first = await bootManager({
      doc: docOf([stdioRow('seathole')]),
      seat: { readyStatus: CONNECTED, seatDisposeGate: gate.promise },
      budgets: { pluginDisposeMs: 60, seatDisposeMs: 5_000 },
    })
    first.manager.reconcile()
    await waitFor(() => phaseOf(first, 'seathole') === 'connected', 'the first generation connected')
    // A definition change remounts: beginMount drops the old seat, and
    // dropSeat clears seatRef BEFORE awaiting seat.disposeSeat() (the M5 hole).
    first.setDoc(docOf([stdioRow('seathole', { cwd: '/tmp' })]))
    first.manager.reconcile()
    await waitFor(() => first.seatHistory[0]?.disposeSeatCalls === 1, 'the old seat teardown started')
    await first.dispose()
    expect(first.lines.some((line) => line.message.includes('mcp-scope(dispose): event=abandoned'))).toBe(true)
    const second = await bootManager({
      doc: docOf([stdioRow('seathole', { cwd: '/tmp' })]),
      seat: { readyStatus: CONNECTED },
    })
    try {
      second.manager.reconcile()
      await waitFor(
        () => second.manager.runtimeStatus('seathole').servers[0]?.error?.code === 'cleanup',
        'the dropSeat-phase teardown latched the name',
      )
      expect(second.seatHistory).toHaveLength(0)
    } finally {
      gate.resolve()
      await second.dispose()
    }
  }, 30_000)
})

describe('manager global slot queue (I2)', () => {
  it('keeps a slot-starved job visible and abandons it at the queue deadline', async () => {
    const gate = deferred<void>()
    const b = await bootManager({
      doc: docOf([stdioRow('slothog'), stdioRow('slotwait')]),
      seat: (name: string) => (name === 'slothog'
        ? { readyStatus: CONNECTED, disposeGate: gate.promise }
        : { readyStatus: CONNECTED }),
      budgets: { maxConcurrentJobs: 1, queueDeadlineMs: 60, teardownMs: 300 },
    })
    try {
      b.manager.reconcile()
      await waitFor(() => phaseOf(b, 'slothog') === 'connected' && phaseOf(b, 'slotwait') === 'connected', 'both connected')
      const hog = b.manager.restart('slothog')
      await waitFor(() => b.seats.get('slothog')?.instance?.disposeCalls === 1, 'first lane acquired its slot')
      const waiting = b.manager.restart('slotwait')
      // The waiter is still visible as queued while it waits for the slot.
      expect(b.manager.runtimeStatus().chain?.queued ?? 0).toBeGreaterThanOrEqual(1)
      // The queue deadline covers the slot wait (not just the lane wait).
      await expect(waiting).rejects.toMatchObject({ code: 'timeout' })
      gate.resolve()
      await hog
    } finally {
      gate.resolve()
      await b.dispose()
    }
  }, 30_000)
})

describe('manager global slot release (quarantine guard)', () => {
  it('releases the slot when a queued action is rejected by the cleanup guard', async () => {
    const gate = deferred<void>()
    const b = await bootManager({
      doc: docOf([stdioRow('leaky'), stdioRow('cleanone')]),
      seat: (name: string) => (name === 'leaky'
        ? { readyStatus: CONNECTED, disposeGate: gate.promise }
        : { readyStatus: CONNECTED }),
      budgets: { maxConcurrentJobs: 1, queueDeadlineMs: 200, teardownMs: 40, pluginDisposeMs: 300 },
    })
    try {
      b.manager.reconcile()
      await waitFor(() => phaseOf(b, 'leaky') === 'connected' && phaseOf(b, 'cleanone') === 'connected', 'both connected')
      const first = b.manager.restart('leaky')
      const queued = b.manager.restart('leaky')
      await expect(queued).rejects.toMatchObject({ code: 'cleanup' })
      await first
      // The rejected queued job must not keep the global slot: a clean server
      // settles instead of waiting forever on a leaked slot.
      const startedAt = Date.now()
      await b.manager.restart('cleanone')
      expect(Date.now() - startedAt).toBeLessThan(1_000)
    } finally {
      gate.resolve()
      await b.dispose()
    }
  }, 30_000)
})
