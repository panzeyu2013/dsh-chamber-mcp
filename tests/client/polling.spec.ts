/** Polling-plan unit tests: fast no-long-poll frames only during a transition. */
import { describe, expect, it } from 'vitest'
import { pollingPlan } from '../../src/client/section.tsx'
import type { RuntimeSnapshot } from '../../src/client/runtime.ts'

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