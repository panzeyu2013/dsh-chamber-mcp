import { describe, expect, it } from 'vitest'
import { redactDiagnostic, safeErrorText, sanitizeLogText } from '../../src/log.js'

describe('log redaction', () => {
  it('keeps ordinary text readable', () => {
    expect(redactDiagnostic('connection refused')).toBe('connection refused')
    expect(redactDiagnostic('MCP server returned HTTP 500')).toBe('MCP server returned HTTP 500')
  })

  it('drops URL query/fragment values and userinfo', () => {
    expect(redactDiagnostic('https://user:pass@example.com/mcp')).not.toContain('pass')
    const text = redactDiagnostic('GET https://example.com/mcp?token=SECRET&x=1#frag failed')
    expect(text).not.toContain('SECRET')
    expect(text).not.toContain('frag')
    expect(text).toContain('https://example.com/mcp')
    expect(text).toContain('[redacted]')
  })

  it('redacts bearer and basic authorization values', () => {
    expect(redactDiagnostic('Authorization: Bearer abc.def-123')).not.toContain('abc.def-123')
    expect(redactDiagnostic('authorization=Basic dXNlcjpwYXNz')).not.toContain('dXNlcjpwYXNz')
    expect(redactDiagnostic('sent Bearer sk-live-SECRET to server')).not.toContain('sk-live-SECRET')
  })

  it('redacts credential-shaped assignments including quoted JSON keys', () => {
    const json = redactDiagnostic('{"access_token":"SECRET","password":"hunter2"}')
    expect(json).not.toContain('SECRET')
    expect(json).not.toContain('hunter2')
    expect(json).toContain('access_token=[redacted]')
    const text = redactDiagnostic('token=SECRET password: hunter2 api_key="abc" client_secret=xyz')
    expect(text).not.toContain('SECRET')
    expect(text).not.toContain('hunter2')
    expect(text).not.toContain('abc')
    expect(text).not.toContain('xyz')
    expect(text).toContain('token=[redacted]')
    expect(text).toContain('password=[redacted]')
    const spaced = redactDiagnostic('password: "hunter 2 SECRET"')
    expect(spaced).not.toContain('SECRET')
    expect(redactDiagnostic('cookie: abc123')).not.toContain('abc123')
    expect(redactDiagnostic('x-api-key: abc123')).not.toContain('abc123')
    expect(redactDiagnostic('Authorization: Token SECRET')).not.toContain('SECRET')
  })

  it('strips control characters and caps the line', () => {
    const text = sanitizeLogText('a\nb\u0000c', 10)
    expect(text).toBe('a?b?c')
    expect(sanitizeLogText('a\u202eb')).toBe('a?b')
    expect(sanitizeLogText('x'.repeat(400))).toHaveLength(300)
  })

  it('preserves the HTTP status suffix after redaction', () => {
    const error = Object.assign(new Error('token=SECRET'), { data: { status: 401 } })
    const text = safeErrorText(error)
    expect(text).not.toContain('SECRET')
    expect(text).toContain('(HTTP 401)')
  })

  it('keeps the plain error text when nothing secret-shaped is present', () => {
    expect(safeErrorText(new Error('timeout after 1000ms'))).toBe('Error: timeout after 1000ms')
  })
})
