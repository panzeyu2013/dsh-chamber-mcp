import { describe, expect, it } from 'vitest'
import { classifyActivationFailure, classifyTestFailure } from '../../src/status.js'

describe('fixed RuntimeActionError codes survive classification', () => {
  it('does not re-classify cleanup/timeout/conflict from prose', () => {
    expect(classifyActivationFailure({ code: 'cleanup' })).toBe('cleanup')
    expect(classifyActivationFailure({ code: 'timeout' })).toBe('timeout')
    expect(classifyActivationFailure({ code: 'conflict' })).toBe('conflict')
    expect(classifyActivationFailure({ code: 'load' })).toBe('load')
    expect(classifyTestFailure({ code: 'cleanup' })).toBe('cleanup')
    expect(classifyTestFailure({ code: 'timeout' })).toBe('timeout')
    expect(classifyTestFailure(new Error('boom'))).toBe('internal')
  })
})