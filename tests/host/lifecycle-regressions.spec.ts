import { describe, expect, it } from 'vitest'
import { bootManager, stdioRow, waitFor } from '../support/manager-kit.js'
import { deriveInstBudget, deriveSeatBudgets } from '../../src/manager.js'

const CONNECTED = { state: 'connected' as const, toolCount: 0, connectedAt: 1 }
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const never = () => new Promise<void>(() => {})
const deferred = (): { promise: Promise<void>; resolve: () => void } => {
  let resolve!: () => void
  const promise = new Promise<void>((r) => { resolve = r })
  return { promise, resolve }
}
const phaseOf = (b: any, name: string): string => b.manager.runtimeStatus(name).servers[0]?.phase ?? 'missing'
const codeOf = (b: any, name: string): string | undefined => (b.manager.runtimeStatus(name).servers[0] as any)?.error?.code

describe('lifecycle regressions (M1/M2/M3)', () => {
  it('derives budgets from the definition, not from the live document', () => {
    const def = stdioRow('budget', { closeTimeoutMs: 9_000, startupTimeoutMs: 20_000 })
    expect(deriveInstBudget(def)).toBe(11_000)
    expect(deriveInstBudget(def, { teardownMs: 123 })).toBe(123)
    expect(deriveSeatBudgets(def).mountMs).toBe(20_000)
    expect(deriveSeatBudgets(def).seatDisposeMs).toBe(11_000)
    // A later document edit cannot rewrite the snapshot a generation was built with.
    expect(deriveInstBudget(undefined)).toBe(7_000)
  })

  it('does not quarantine a slow close with the deleted-row fallback budget', async () => {
    const boot = await bootManager({
      doc: { servers: [stdioRow('slow', { closeTimeoutMs: 9_000 })], overrides: {} },
      seat: { readyStatus: CONNECTED, disposeGate: never() },
      budgets: { pluginDisposeMs: 300 },
    })
    try {
      boot.manager.reconcile()
      const seat = await boot.waitSeat('slow')
      await waitFor(() => phaseOf(boot, 'slow') === 'connected', 'connected')
      boot.setDoc({ servers: [], overrides: {} })
      void boot.manager.reconcile()
      await waitFor(() => (seat.instance?.disposeCalls ?? 0) === 1, 'teardown started')
      await sleep(7_300) // > the 7 s fallback, < the mounted 11 s budget
      expect(codeOf(boot, 'slow')).not.toBe('cleanup')
      expect(phaseOf(boot, 'slow')).not.toBe('failed')
    } finally {
      await boot.dispose()
    }
  }, 20_000)

  it('never reports stopped for a disconnect the queue abandoned (intent lives in the lane)', async () => {
    let seat: any
    let factoryEntered = false
    const gate = (() => { let resolve!: () => void; const promise = new Promise<void>((r) => { resolve = r }); return { promise, resolve } })()
    const boot = await bootManager({
      doc: { servers: [stdioRow('alpha')], overrides: {} },
      budgets: { queueDeadlineMs: 60, mountMs: 2_000, pluginDisposeMs: 500 },
      seatFactory: async (deps) => {
        factoryEntered = true
        await gate.promise
        const { FakeSeat } = await import('../support/fake-seat.js')
        seat = new FakeSeat(deps.serverName, deps.epoch, { readyStatus: CONNECTED }, deps.onCaptureChanged)
        return seat
      },
    })
    try {
      boot.manager.reconcile()
      await waitFor(() => factoryEntered, 'seat factory entered')
      const disconnect = boot.manager.disconnect('alpha').then(() => 'resolved', (error: any) => error.code)
      await sleep(150) // let the 60 ms queue deadline abandon the job
      gate.resolve()
      expect(await disconnect).toBe('timeout')
      await waitFor(() => (seat?.instances.length ?? 0) === 1, 'instance mounted')
      expect(phaseOf(boot, 'alpha')).not.toBe('stopped')
      expect(seat.instances[0].disposeCalls).toBe(0)
      expect(boot.applier.removals).toHaveLength(0)
      // A real retry now runs and stops the server.
      await boot.manager.disconnect('alpha')
      await waitFor(() => phaseOf(boot, 'alpha') === 'stopped', 'stopped after retry')
      expect(seat.instances[0].disposeCalls).toBeGreaterThan(0)
    } finally {
      await boot.dispose()
    }
  }, 15_000)


  it('budgets an activation-failure instance disposal and latches the unconfirmed close', async () => {
    const gate = (() => { let resolve!: () => void; const promise = new Promise<void>((r) => { resolve = r }); return { promise, resolve } })()
    const boot = await bootManager({
      doc: { servers: [stdioRow('actfail')], overrides: {} },
      seat: { readyError: new Error('boom'), disposeGate: gate.promise },
      budgets: { teardownMs: 100, pluginDisposeMs: 300 },
    })
    try {
      boot.manager.reconcile()
      await boot.waitSeat('actfail')
      await waitFor(() => phaseOf(boot, 'actfail') === 'failed', 'activation failed')
      // Keep the disposal gated past its 100 ms budget: the breach must latch.
      await sleep(300)
      expect(codeOf(boot, 'actfail')).toBe('cleanup')
      gate.resolve()
    } finally {
      await boot.dispose()
    }
  }, 15_000)

  it('latches a probe whose cleanup was not confirmed', async () => {
    const boot = await bootManager({
      doc: { servers: [], overrides: {}, disabled: { probefail: true } },
      seat: { probeResult: { ok: true, toolNames: [], truncated: false, durationMs: 1, closeConfirmed: false } },
    })
    try {
      // A disabled row is still probeable (official parity); its transient seat closes unconfirmed.
      boot.setDoc({ servers: [stdioRow('probefail')], overrides: {}, disabled: { probefail: true } })
      const result = await boot.manager.test('probefail')
      expect(result.ok).toBe(false)
      // Re-enable the row so the cleanup latch is visible (disabled outranks cleanup).
      boot.setDoc({ servers: [stdioRow('probefail')], overrides: {} })
      boot.manager.reconcile()
      await waitFor(() => codeOf(boot, 'probefail') === 'cleanup', 'probe cleanup latched')
    } finally {
      await boot.dispose()
    }
  }, 15_000)


  it('does not report stopped when the lane rejects the disconnect', async () => {
    let seat: any
    let factoryEntered = false
    const gate = (() => { let resolve!: () => void; const promise = new Promise<void>((r) => { resolve = r }); return { promise, resolve } })()
    const boot = await bootManager({
      doc: { servers: [stdioRow('queued')], overrides: {} },
      budgets: { laneCapacity: 1, mountMs: 2_000, pluginDisposeMs: 300 },
      seatFactory: async (deps) => {
        factoryEntered = true
        await gate.promise
        const { FakeSeat } = await import('../support/fake-seat.js')
        seat = new FakeSeat(deps.serverName, deps.epoch, { readyStatus: CONNECTED }, deps.onCaptureChanged)
        return seat
      },
    })
    try {
      boot.manager.reconcile()
      await waitFor(() => factoryEntered, 'mount entered')
      const queued = boot.manager.restart('queued').then(() => 'resolved', (error: any) => error.code)
      const disconnect = boot.manager.disconnect('queued').then(() => 'resolved', (error: any) => error.code)
      expect(await disconnect).toBe('conflict')
      expect(phaseOf(boot, 'queued')).not.toBe('stopped')
      gate.resolve()
      await queued
    } finally {
      gate.resolve()
      await boot.dispose()
    }
  }, 15_000)


  it('keeps a deleted name latched after re-adding the same definition', async () => {
    const boot = await bootManager({
      doc: { servers: [stdioRow('readd')], overrides: {} },
      seat: { readyStatus: CONNECTED, disposeGate: never() },
      budgets: { teardownMs: 100, pluginDisposeMs: 300 },
    })
    try {
      boot.manager.reconcile()
      await boot.waitSeat('readd')
      await waitFor(() => phaseOf(boot, 'readd') === 'connected', 'connected')
      boot.setDoc({ servers: [], overrides: {} })
      boot.manager.reconcile()
      await waitFor(() => codeOf(boot, 'readd') === 'cleanup', 'removal latch')
      boot.setDoc({ servers: [stdioRow('readd')], overrides: {} })
      boot.manager.reconcile()
      await sleep(250)
      expect(codeOf(boot, 'readd')).toBe('cleanup')
      expect(boot.seatHistory).toHaveLength(1)
    } finally {
      await boot.dispose()
    }
  }, 15_000)

  it('rejects a journaled action whose definition changed while it waited', async () => {
    let factoryEntered = false
    const gate = (() => { let resolve!: () => void; const promise = new Promise<void>((r) => { resolve = r }); return { promise, resolve } })()
    const boot = await bootManager({
      doc: { servers: [stdioRow('bound', { args: ['one.mjs'] })], overrides: {} },
      budgets: { mountMs: 2_000, pluginDisposeMs: 300 },
      seatFactory: async (deps) => {
        factoryEntered = true
        await gate.promise
        const { FakeSeat } = await import('../support/fake-seat.js')
        return new FakeSeat(deps.serverName, deps.epoch, { readyStatus: CONNECTED }, deps.onCaptureChanged)
      },
    })
    try {
      boot.manager.reconcile()
      await waitFor(() => factoryEntered, 'mount entered')
      const action = boot.manager.runAction({ server: 'bound', action: 'connect', actionId: 'bound-1' }).then(
        () => 'resolved',
        (error: any) => error.code,
      )
      boot.setDoc({ servers: [stdioRow('bound', { args: ['two.mjs'] })], overrides: {} })
      gate.resolve()
      expect(await action).toBe('stale')
    } finally {
      gate.resolve()
      await boot.dispose()
    }
  }, 15_000)

  it('releases a budget latch only after quiescence, then remounts the changed definition', async () => {
    const gate = (() => { let resolve!: () => void; const promise = new Promise<void>((r) => { resolve = r }); return { promise, resolve } })()
    const boot = await bootManager({
      doc: { servers: [stdioRow('gamma', { args: ['one.mjs'] })], overrides: {} },
      seat: { readyStatus: CONNECTED, disposeGate: gate.promise },
      budgets: { teardownMs: 300, pluginDisposeMs: 300 },
    })
    try {
      boot.manager.reconcile()
      await boot.waitSeat('gamma')
      await waitFor(() => phaseOf(boot, 'gamma') === 'connected', 'connected')
      boot.setDoc({ servers: [stdioRow('gamma', { args: ['two.mjs'] })], overrides: {} })
      boot.manager.reconcile()
      await waitFor(() => codeOf(boot, 'gamma') === 'cleanup', 'budget latch', 4_000)
      // Held gate: a further definition change must NOT mount.
      boot.setDoc({ servers: [stdioRow('gamma', { args: ['three.mjs'] })], overrides: {} })
      boot.manager.reconcile()
      await sleep(200)
      expect(codeOf(boot, 'gamma')).toBe('cleanup')
      expect(boot.seatHistory).toHaveLength(1)
      // Quiescence: the abandoned teardown confirms, the scheduled reconcile mounts.
      gate.resolve()
      await waitFor(() => boot.seatHistory.length >= 2, 'quiescent remount', 5_000)
      expect(codeOf(boot, 'gamma')).toBeUndefined()
    } finally {
      await boot.dispose()
    }
  }, 15_000)

  it('withdraws the wire phase at revoke time, before the slow teardown settles', async () => {
    const gate = (() => { let resolve!: () => void; const promise = new Promise<void>((r) => { resolve = r }); return { promise, resolve } })()
    const boot = await bootManager({
      doc: { servers: [stdioRow('stopwindow')], overrides: {} },
      seat: { readyStatus: CONNECTED, disposeGate: gate.promise },
      budgets: { teardownMs: 5_000, pluginDisposeMs: 300 },
    })
    try {
      boot.manager.reconcile()
      const seat = await boot.waitSeat('stopwindow')
      await waitFor(() => phaseOf(boot, 'stopwindow') === 'connected', 'connected')
      const stopping = boot.manager.disconnect('stopwindow')
      await waitFor(() => (seat.instance?.disposeCalls ?? 0) === 1, 'teardown started')
      // The tools are already revoked; the wire must not keep reporting the
      // revoked generation as connected for the whole teardown budget.
      expect(boot.applier.removals).toContain('stopwindow')
      expect(phaseOf(boot, 'stopwindow')).toBe('stopped')
      gate.resolve()
      await stopping
      expect(phaseOf(boot, 'stopwindow')).toBe('stopped')
    } finally {
      gate.resolve()
      await boot.dispose()
    }
  }, 15_000)

  it('re-arms a reconcile wake that lands while the intent waits for a global slot', async () => {
    const disposeGate = (() => { let resolve!: () => void; const promise = new Promise<void>((r) => { resolve = r }); return { promise, resolve } })()
    const seatGate = (() => { let resolve!: () => void; const promise = new Promise<void>((r) => { resolve = r }); return { promise, resolve } })()
    const wakeSeats = (boot: any): any[] => boot.seatHistory.filter((seat: any) => seat.serverName === 'wake')
    const boot = await bootManager({
      doc: { servers: [stdioRow('wake', { args: ['one.mjs'] })], overrides: {} },
      seatFactory: async (deps) => {
        const { FakeSeat } = await import('../support/fake-seat.js')
        if (deps.serverName === 'hog') await seatGate.promise
        return new FakeSeat(
          deps.serverName,
          deps.epoch,
          deps.serverName === 'wake'
            ? { readyStatus: CONNECTED, disposeGate: disposeGate.promise }
            : { readyStatus: CONNECTED },
          deps.onCaptureChanged,
        )
      },
      budgets: { maxConcurrentJobs: 1, queueDeadlineMs: 60, teardownMs: 50, mountMs: 5_000, pluginDisposeMs: 300 },
    })
    try {
      boot.manager.reconcile()
      await waitFor(() => wakeSeats(boot).length === 1, 'the first wake seat')
      await waitFor(() => phaseOf(boot, 'wake') === 'connected', 'wake connected')
      await boot.manager.restart('wake')
      await waitFor(() => codeOf(boot, 'wake') === 'cleanup', 'the teardown-budget latch')
      // Another server's slow mount holds the ONE global slot.
      boot.setDoc({ servers: [stdioRow('wake', { args: ['two.mjs'] }), stdioRow('hog')], overrides: {} })
      const hog = boot.manager.connect('hog')
      await waitFor(() => (boot.manager.runtimeStatus().chain?.running.length ?? 0) === 1, 'hog holds the slot')
      boot.manager.reconcile()
      await sleep(100) // the queued wake intent passes its queue deadline
      // Late quiescence: the abandoned instance teardown confirms while the
      // intent is still queued behind the slot (its queue entry is not consumed).
      disposeGate.resolve()
      await sleep(30)
      seatGate.resolve()
      await waitFor(() => wakeSeats(boot).length >= 2, 'the re-armed reconcile remounts', 5_000)
      await hog
      expect(codeOf(boot, 'wake')).toBeUndefined()
    } finally {
      seatGate.resolve()
      disposeGate.resolve()
      await boot.dispose()
    }
  }, 20_000)

  it('projects stopped during the probe drain of a manual disconnect (SF7)', async () => {
    const probeGate = deferred()
    const boot = await bootManager({
      doc: { servers: [stdioRow('drainstop')], overrides: {} },
      seat: {
        readyStatus: CONNECTED,
        probeGate: probeGate.promise,
        ignoreAbortProbe: true,
        probeResult: { ok: true, toolNames: [], truncated: false, durationMs: 1, closeConfirmed: true },
      },
      budgets: { probeDrainMs: 5_000, pluginDisposeMs: 500 },
    })
    try {
      boot.manager.reconcile()
      await boot.waitSeat('drainstop')
      await waitFor(() => phaseOf(boot, 'drainstop') === 'connected', 'connected')
      const probing = boot.manager.test('drainstop', { fresh: true })
      await waitFor(() => (boot.seats.get('drainstop')?.probeCalls.length ?? 0) === 1, 'probe started')
      const stopping = boot.manager.disconnect('drainstop')
      // The revoke has happened and the (ignoring) probe is draining: the manual
      // stop must already project `stopped`, never `unknown`.
      await waitFor(() => boot.applier.removals.includes('drainstop'), 'revoked')
      expect(phaseOf(boot, 'drainstop')).toBe('stopped')
      probeGate.resolve()
      await stopping
      expect(phaseOf(boot, 'drainstop')).toBe('stopped')
      await probing.catch(() => undefined)
    } finally {
      probeGate.resolve()
      await boot.dispose()
    }
  }, 20_000)

  it('retries an abandoned reconcile intent after the queue deadline (SF5)', async () => {
    const disposeGate = deferred()
    const seatGate = deferred()
    const wakeSeats = (boot: any): any[] => boot.seatHistory.filter((seat: any) => seat.serverName === 'wake')
    const boot = await bootManager({
      doc: { servers: [stdioRow('wake', { args: ['one.mjs'] })], overrides: {} },
      seatFactory: async (deps) => {
        const { FakeSeat } = await import('../support/fake-seat.js')
        if (deps.serverName === 'hog') await seatGate.promise
        return new FakeSeat(
          deps.serverName,
          deps.epoch,
          deps.serverName === 'wake'
            ? { readyStatus: CONNECTED, disposeGate: disposeGate.promise }
            : { readyStatus: CONNECTED },
          deps.onCaptureChanged,
        )
      },
      budgets: { maxConcurrentJobs: 1, queueDeadlineMs: 60, teardownMs: 40, mountMs: 5_000, pluginDisposeMs: 300 },
    })
    try {
      boot.manager.reconcile()
      await waitFor(() => wakeSeats(boot).length === 1, 'the first wake seat')
      await waitFor(() => phaseOf(boot, 'wake') === 'connected', 'wake connected')
      await boot.manager.restart('wake')
      await waitFor(() => codeOf(boot, 'wake') === 'cleanup', 'the teardown-budget latch')
      // Quiescence proves BEFORE the retried pass is enqueued, so the coalesced
      // re-arm has nothing left to deliver: only the bounded retry can remount.
      disposeGate.resolve()
      await sleep(80)
      expect(wakeSeats(boot)).toHaveLength(1)
      boot.setDoc({ servers: [stdioRow('wake', { args: ['two.mjs'] }), stdioRow('hog')], overrides: {} })
      const hog = boot.manager.connect('hog')
      await waitFor(() => (boot.manager.runtimeStatus().chain?.running.length ?? 0) === 1, 'hog holds the slot')
      boot.manager.reconcile()
      await sleep(140) // the wake intent passes its queue deadline while waiting
      seatGate.resolve()
      await hog
      await waitFor(() => wakeSeats(boot).length >= 2, 'the bounded retry remounts', 5_000)
      expect(codeOf(boot, 'wake')).toBeUndefined()
    } finally {
      seatGate.resolve()
      disposeGate.resolve()
      await boot.dispose()
    }
  }, 20_000)

  it('records the CREATED seat definition so an A to B edit releases a stalled seat teardown (SF6)', async () => {
    const seatGate = deferred()
    const probeGate = deferred()
    const boot = await bootManager({
      doc: { servers: [stdioRow('preseat', { args: ['A.mjs'] })], overrides: {}, disabled: { preseat: true } },
      seat: {
        seatDisposeGate: seatGate.promise,
        probeGate: probeGate.promise,
        ignoreAbortProbe: true,
        probeResult: { ok: true, toolNames: [], truncated: false, durationMs: 1, closeConfirmed: true },
      },
      budgets: { seatDisposeMs: 40, probeDrainMs: 10, pluginDisposeMs: 300 },
    })
    try {
      const probing = boot.manager.test('preseat', { timeoutMs: 20 })
      await boot.waitSeat('preseat')
      await waitFor(() => (boot.seats.get('preseat')?.probeCalls.length ?? 0) === 1, 'probe started')
      // Edit A to B while the probe/seat is live: the transient seat still belongs
      // to A, so the latch must name A (not the live B).
      boot.setDoc({ servers: [stdioRow('preseat', { args: ['B.mjs'] })], overrides: {}, disabled: { preseat: true } })
      probeGate.resolve()
      await probing.catch(() => undefined)
      await waitFor(() => boot.seats.get('preseat')?.disposeSeatCalls === 1, 'the seat teardown')
      await waitFor(() => boot.lines.some((line) => line.message.includes('cause=seat-budget')), 'the seat-budget latch')
      // Enabling B (the SAME definition the row now has) must still wait for
      // quiescence, then release without a further edit.
      boot.setDoc({ servers: [stdioRow('preseat', { args: ['B.mjs'] })], overrides: {} })
      boot.manager.reconcile()
      await sleep(120)
      expect(boot.seatHistory).toHaveLength(1)
      seatGate.resolve()
      await waitFor(() => boot.seatHistory.length >= 2, 'the released mount on definition B', 5_000)
      expect(codeOf(boot, 'preseat')).toBeUndefined()
    } finally {
      probeGate.resolve()
      seatGate.resolve()
      await boot.dispose()
    }
  }, 20_000)

  it('does not mount a new generation when the seat teardown itself latches (M5)', async () => {
    const gate = deferred()
    const boot = await bootManager({
      doc: { servers: [stdioRow('afterlatch', { args: ['A.mjs'] })], overrides: {} },
      seat: { readyStatus: CONNECTED, seatDisposeGate: gate.promise },
      budgets: { seatDisposeMs: 40, mountMs: 5_000, pluginDisposeMs: 300 },
    })
    try {
      boot.manager.reconcile()
      await boot.waitSeat('afterlatch')
      await waitFor(() => phaseOf(boot, 'afterlatch') === 'connected', 'connected')
      boot.setDoc({ servers: [stdioRow('afterlatch', { args: ['B.mjs'] })], overrides: {} })
      boot.manager.reconcile()
      await waitFor(() => (boot.seatHistory[0]?.disposeSeatCalls ?? 0) === 1, 'old seat teardown')
      await waitFor(() => codeOf(boot, 'afterlatch') === 'cleanup', 'the seat-budget latch')
      expect(boot.seatHistory).toHaveLength(1)
      expect(boot.applier.removals).toContain('afterlatch')
      expect(phaseOf(boot, 'afterlatch')).toBe('failed')
    } finally {
      gate.resolve()
      await boot.dispose()
    }
  }, 20_000)

  it('queues a coalesced reconcile intent past a full action lane (SF5 capacity bypass)', async () => {
    const gate = deferred()
    const boot = await bootManager({
      doc: { servers: [stdioRow('caprec')], overrides: {} },
      seat: { readyStatus: CONNECTED, disposeGate: gate.promise },
      budgets: { laneCapacity: 1, teardownMs: 5_000, queueDeadlineMs: 2_000, pluginDisposeMs: 500 },
    })
    try {
      boot.manager.reconcile()
      await boot.waitSeat('caprec')
      await waitFor(() => phaseOf(boot, 'caprec') === 'connected', 'connected')
      const before = boot.applier.reconciles
      const first = boot.manager.restart('caprec')
      await waitFor(() => (boot.seats.get('caprec')?.instance?.disposeCalls ?? 0) >= 1, 'first teardown')
      const second = boot.manager.restart('caprec')
      // The lane holds one queued action: a second action is capacity-refused...
      await expect(boot.manager.restart('caprec')).rejects.toMatchObject({ code: 'conflict' })
      // ...but the coalesced reconcile intent is never refused at capacity.
      boot.manager.reconcile()
      gate.resolve()
      await first
      await second
      await waitFor(() => boot.applier.reconciles > before, 'the queued reconcile pass ran', 5_000)
    } finally {
      gate.resolve()
      await boot.dispose()
    }
  }, 20_000)
})
