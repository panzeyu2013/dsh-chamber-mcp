import { describe, expect, it } from 'vitest'
import { bootManager, stdioRow, waitFor } from '../support/manager-kit.js'
import { seedAbsentRowCleanupForTests } from '../../src/manager.js'

const CONNECTED = { state: 'connected' as const, toolCount: 0, connectedAt: 1 }
const codeOf = (b: any, name: string): string | undefined => (b.manager.runtimeStatus(name).servers[0] as any)?.error?.code
const phaseOf = (b: any, name: string): string => b.manager.runtimeStatus(name).servers[0]?.phase ?? 'missing'
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const deferred = (): { promise: Promise<void>; resolve: () => void } => {
  let resolve!: () => void
  const promise = new Promise<void>((r) => { resolve = r })
  return { promise, resolve }
}

describe('cleanup latch details', () => {
  it('latches an upstream-unconfirmed instance close on disconnect', async () => {
    const boot = await bootManager({
      doc: { servers: [stdioRow('unconfirmed')], overrides: {} },
      seat: { readyStatus: CONNECTED, disposeResult: { closeConfirmed: false, cleanupError: 'close hung' } },
    })
    try {
      boot.manager.reconcile()
      await boot.waitSeat('unconfirmed')
      await waitFor(() => codeOf(boot, 'unconfirmed') === undefined && boot.manager.runtimeStatus('unconfirmed').servers[0]?.phase === 'connected', 'connected')
      await boot.manager.disconnect('unconfirmed')
      expect(codeOf(boot, 'unconfirmed')).toBe('cleanup')
    } finally {
      await boot.dispose()
    }
  }, 15_000)

  it('routes an activation-failure disposal through the seat stop channel exactly once', async () => {
    const boot = await bootManager({
      doc: { servers: [stdioRow('actstop')], overrides: {} },
      seat: { readyError: new Error('boom') },
    })
    try {
      boot.manager.reconcile()
      const seat = await boot.waitSeat('actstop')
      await waitFor(() => seat.instance?.disposeCalls === 1, 'the activation-failure disposal')
      // A removal/definition change drops the seat AFTER the activation failure.
      // The seat's cached disposal must be reused, never a second dispose of the
      // same instance (which upstream reports as an unconfirmed close).
      boot.setDoc({ servers: [], overrides: {} })
      boot.manager.reconcile()
      await waitFor(() => seat.disposeSeatCalls === 1, 'the seat teardown')
      expect(seat.instance?.disposeCalls).toBe(1)
      expect(boot.manager.runtimeStatus().servers).toEqual([])
      expect(boot.lines.some((line) => line.message.includes('cleanup is incomplete'))).toBe(false)
    } finally {
      await boot.dispose()
    }
  }, 15_000)

  it('retains an orphan guard row when the seat teardown latches AFTER the instance teardown looked clean', async () => {
    const gate = deferred()
    const boot = await bootManager({
      doc: { servers: [stdioRow('orphan')], overrides: {} },
      seat: { readyStatus: CONNECTED, seatDisposeGate: gate.promise },
      budgets: { seatDisposeMs: 40, pluginDisposeMs: 300 },
    })
    try {
      boot.manager.reconcile()
      await boot.waitSeat('orphan')
      await waitFor(() => phaseOf(boot, 'orphan') === 'connected', 'connected')
      boot.setDoc({ servers: [], overrides: {} })
      boot.manager.reconcile()
      await waitFor(() => {
        const row = boot.manager.runtimeStatus().servers.find((entry: any) => entry.name === 'orphan')
        return row?.configured === false && row.error?.code === 'cleanup'
      }, 'the retained orphan row')
      expect(boot.lines.some((line) => line.message.includes('cleanup is incomplete'))).toBe(true)
    } finally {
      gate.resolve()
      await boot.dispose()
    }
  }, 15_000)

  it('releases a present-row seat-budget latch only after quiescence and a changed definition', async () => {
    const gate = deferred()
    const boot = await bootManager({
      doc: { servers: [stdioRow('present')], overrides: {}, disabled: { present: true } },
      seat: {
        seatDisposeGate: gate.promise,
        probeResult: { ok: true, toolNames: [], truncated: false, durationMs: 1, closeConfirmed: true },
      },
      budgets: { seatDisposeMs: 40, pluginDisposeMs: 300 },
    })
    try {
      const result = await boot.manager.test('present')
      expect(result).toMatchObject({ ok: false, code: 'cleanup' })
      expect(boot.lines.some((line) => line.message.includes('cause=seat-budget'))).toBe(true)
      // A present row records the live definition fingerprint (never ''): the
      // changed definition may release it once the abandoned seat proves silence.
      boot.setDoc({ servers: [stdioRow('present', { cwd: '/tmp' })], overrides: {} })
      boot.manager.reconcile()
      await sleep(120)
      expect(boot.seatHistory).toHaveLength(1)
      gate.resolve()
      await waitFor(() => boot.seatHistory.length >= 2, 'the quiescent changed-definition mount', 5_000)
      expect(codeOf(boot, 'present')).toBeUndefined()
    } finally {
      gate.resolve()
      await boot.dispose()
    }
  }, 15_000)

  it('never releases an absent-row latch with proven quiescence (no generation identity)', async () => {
    const boot = await bootManager({
      doc: { servers: [stdioRow('absent')], overrides: {} },
      seat: { readyStatus: CONNECTED },
    })
    try {
      // SF6 gives every transient/pending seat a creation fingerprint, so the
      // no-identity state is seeded directly: an absent-row latch whose
      // quiescence is ALREADY proven must still never release.
      seedAbsentRowCleanupForTests('absent')
      boot.manager.reconcile()
      await sleep(120)
      const row = boot.manager.runtimeStatus('absent').servers[0]
      expect(row?.phase).toBe('failed')
      expect(row?.error?.code).toBe('cleanup')
      // No mount on the FIRST pass (the row is present with a full definition).
      expect(boot.seatHistory).toHaveLength(0)
      // A later CHANGED definition can never release it either.
      boot.setDoc({ servers: [stdioRow('absent', { cwd: '/tmp' })], overrides: {} })
      boot.manager.reconcile()
      await sleep(150)
      expect(boot.manager.runtimeStatus('absent').servers[0]?.error?.code).toBe('cleanup')
      expect(boot.seatHistory).toHaveLength(0)
    } finally {
      await boot.dispose()
    }
  }, 15_000)
})
