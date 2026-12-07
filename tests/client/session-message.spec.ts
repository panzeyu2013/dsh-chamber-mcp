import { describe, expect, it } from 'vitest'
import { sessionMessage } from '../../src/client/section.js'
import type { RuntimeActionSessionView } from '../../src/client/runtime.js'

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
