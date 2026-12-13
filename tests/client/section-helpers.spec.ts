import { describe, expect, it } from 'vitest'
import { pollingPlan } from '../../src/client/section.tsx'
import { sessionMessage } from '../../src/client/section.js'
import type { RuntimeSnapshot } from '../../src/client/runtime.ts'
import type { RuntimeActionSessionView } from '../../src/client/runtime.js'

/** Polling-plan and action-session copy unit tests (section helpers). */

const snapshot = (servers: Record<string, string>, phase: RuntimeSnapshot['phase'] = 'ready'): RuntimeSnapshot =>
  ({
    phase,
    at: 0,
    servers: Object.fromEntries(
      Object.entries(servers).map(([name, value]) => [name, { name, phase: value }]),
    ),
  }) as unknown as RuntimeSnapshot

describe('pollingPlan', () => {
  it('polls a connecting row fast without the long-poll', () => {
    expect(pollingPlan(snapshot({ a: 'connecting' }), 1, false)).toEqual({ delayMs: 1_000, longPoll: false })
    expect(pollingPlan(snapshot({ a: 'reconnecting' }), 1, false)).toEqual({ delayMs: 3_000, longPoll: false })
    expect(pollingPlan(snapshot({ a: 'connected', b: 'connecting' }), 2, false)).toEqual({
      delayMs: 1_000,
      longPoll: false,
    })
  })
  it('keeps the 10 s frame plus the long-poll in a steady state', () => {
    expect(pollingPlan(snapshot({ a: 'connected' }), 1, false)).toEqual({ delayMs: 10_000, longPoll: true })
    expect(pollingPlan(snapshot({ a: 'stopped' }), 1, false)).toEqual({ delayMs: 10_000, longPoll: true })
  })
  it('backs off after a failed pass and keeps the long-poll', () => {
    expect(pollingPlan(snapshot({ a: 'connected' }, 'error'), 1, false)).toEqual({
      delayMs: 30_000,
      longPoll: true,
    })
    expect(pollingPlan(snapshot({}, 'unavailable'), 0, false)).toEqual({ delayMs: 30_000, longPoll: false })
  })
  it('never long-polls on the Host tab or an empty document', () => {
    expect(pollingPlan(snapshot({ a: 'connected' }), 1, true)).toEqual({ delayMs: 10_000, longPoll: false })
    expect(pollingPlan(snapshot({}, 'ready'), 0, false)).toEqual({ delayMs: 30_000, longPoll: false })
  })
})

const t = ((key: string) => key) as any
const session = (patch: Partial<RuntimeActionSessionView>): RuntimeActionSessionView => patch as RuntimeActionSessionView

describe('action-session copy', () => {
  it('never renders the raw code of an unknown failure', () => {
    expect(sessionMessage(t, session({ state: 'failed', code: 'future-code' }))).toBe('runtime.actionFailed')
    expect(sessionMessage(t, session({ state: 'failed', code: 'unavailable' }))).toBe('runtime.actionFailed')
    expect(sessionMessage(t, session({ state: 'failed', code: 'error' }))).toBe('runtime.actionFailed')
    expect(sessionMessage(t, session({ state: 'failed', code: 'cleanup' }))).toBe('runtime.error.cleanup')
    // A host `config` refusal (foreign/duplicate credential key, invalid row)
    // keeps its fixed sentence; the client never renders raw host prose.
    expect(sessionMessage(t, session({ state: 'failed', code: 'config' }))).toBe('runtime.error.config')
    // The additive `stale` code (definition changed while queued) keeps its own
    // fixed sentence instead of the generic action failure.
    expect(sessionMessage(t, session({ state: 'failed', code: 'stale' }))).toBe('runtime.error.stale')
  })

  it('degrades an unknown reconciled code to the generic action failure', () => {
    expect(sessionMessage(t, session({ state: 'reconciled', hostState: 'failed', code: 'future-code' }))).toBe(
      'runtime.actionFailed',
    )
    expect(sessionMessage(t, session({ state: 'reconciled', code: 'conflict' }))).toBe('runtime.error.conflict')
    // The additive `stale` code keeps its fixed sentence after reconciliation.
    expect(sessionMessage(t, session({ state: 'reconciled', hostState: 'failed', code: 'stale' }))).toBe(
      'runtime.error.stale',
    )
    expect(sessionMessage(t, session({ state: 'reconciled' }))).toBe('runtime.actionSettled')
  })
})
