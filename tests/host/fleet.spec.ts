/**
 * Fleet reader: the structural projection of the official manager plane onto
 * the frozen `HostFleetView` (src/shared/wire.ts).
 *
 * The reader is pure, so every case is a plain fake manager plus a plain object
 * context — no Cordis boot, no live manager, no seat.
 */

import { describe, expect, it } from 'vitest'
import { HOST_FLEET_MAX, readHostFleet, type HostFleetContext } from '../../src/fleet.js'
import type { HostFleetView, HostServerView } from '../../src/shared/wire.js'

const AT = 1_700_000_000_000

/** A plain object context that serves one fake manager under `mcpManager`. */
function contextOf(manager: unknown): HostFleetContext {
  return {
    get(service: string): unknown {
      return service === 'mcpManager' ? manager : undefined
    },
  }
}

/** Read a fleet from a fake manager whose `list()` returns `entries`. */
function fleetOf(entries: unknown, now: number = AT): HostFleetView {
  return readHostFleet(contextOf({ list: () => entries }), now)
}

/** The single row of a one-entry fleet. */
function rowOf(entry: unknown): HostServerView {
  const fleet = fleetOf([entry])
  expect(fleet.servers).toHaveLength(1)
  return fleet.servers[0] as HostServerView
}

/** A structurally valid entry with an optional status and extra (hostile) fields. */
function entry(name: string, status?: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { name, configured: true, ...(status === undefined ? {} : { status }), ...extra }
}

/** A closed status (the cheapest well-formed one). */
const CLOSED = { state: 'closed', result: { closeConfirmed: true } }

const UNAVAILABLE_BASE = {
  v: 1,
  at: AT,
  available: false,
  servers: [],
  truncated: false,
  total: 0,
}

describe('unavailable official plane', () => {
  it('is absent when the service is missing, not an object, or has no list()', () => {
    const absent = { ...UNAVAILABLE_BASE, reason: 'absent' }
    expect(readHostFleet({ get: () => undefined }, AT)).toEqual(absent)
    expect(readHostFleet({ get: () => null }, AT)).toEqual(absent)
    expect(readHostFleet({ get: () => 'mcpManager' }, AT)).toEqual(absent)
    expect(readHostFleet({ get: () => ({ list: 42 }) }, AT)).toEqual(absent)
    expect(readHostFleet({ get: () => [] }, AT)).toEqual(absent)
  })

  it('is absent (never throws) when the service locator itself throws', () => {
    const absent = { ...UNAVAILABLE_BASE, reason: 'absent' }
    const broken: HostFleetContext = {
      get() {
        throw new Error('locator broke')
      },
    }
    expect(readHostFleet(broken, AT)).toEqual(absent)
  })

  it('is an error when list() throws or returns a non-array, without leaking the cause', () => {
    const errored = { ...UNAVAILABLE_BASE, reason: 'error' }
    const throwing = contextOf({
      list() {
        throw new Error('Bearer SECRET-LIST-ERROR')
      },
    })
    expect(readHostFleet(throwing, AT)).toEqual(errored)
    expect(JSON.stringify(readHostFleet(throwing, AT))).not.toContain('SECRET')
    for (const bad of [undefined, null, 'rows', 7, { length: 1 }]) {
      expect(readHostFleet(contextOf({ list: () => bad }), AT)).toEqual(errored)
    }
  })

  it('defaults at to Date.now() when no timestamp is supplied', () => {
    const before = Date.now()
    const view = readHostFleet({ get: () => undefined })
    const after = Date.now()
    expect(view.at).toBeGreaterThanOrEqual(before)
    expect(view.at).toBeLessThanOrEqual(after)
  })
})

describe('structural read', () => {
  it('accepts a plain object context and a fake manager with only list()', () => {
    const manager = {
      entries: [{ name: 'alpha', status: { state: 'disabled' } }],
      list(this: { entries: unknown[] }): unknown {
        return this.entries
      },
    }
    const fleet = readHostFleet({ get: () => manager }, AT)
    expect(fleet).toEqual({
      v: 1,
      at: AT,
      available: true,
      servers: [{ name: 'alpha', configured: true, phase: 'disabled' }],
      truncated: false,
      total: 1,
    })
  })
})

describe('entry validation', () => {
  it('skips every malformed entry instead of failing the fleet', () => {
    const fleet = fleetOf([
      null,
      42,
      'alpha',
      [],
      ['alpha'],
      {},
      { name: 42 },
      { name: '' },
      { name: 'bad name' },
      { name: 'x'.repeat(33) },
      entry('good', CLOSED),
    ])
    expect(fleet.servers.map((row) => row.name)).toEqual(['good'])
    expect(fleet.total).toBe(1)
    expect(fleet.truncated).toBe(false)
  })

  it('dedupes by name with the first entry winning and counts each name once', () => {
    const fleet = fleetOf([
      entry('dup', CLOSED),
      entry('dup', { state: 'failed', reason: 'gave-up' }),
      entry('other', { state: 'disabled' }),
    ])
    expect(fleet.servers.map((row) => [row.name, row.phase])).toEqual([
      ['dup', 'stopped'],
      ['other', 'disabled'],
    ])
    expect(fleet.total).toBe(2)
  })

  it('defaults configured to true and keeps an explicit boolean', () => {
    const fleet = fleetOf([
      entry('default', CLOSED),
      { name: 'retained', configured: false, status: CLOSED },
      entry('junk', CLOSED, { configured: 'yes' }),
    ])
    expect(fleet.servers.map((row) => [row.name, row.configured])).toEqual([
      ['default', true],
      ['retained', false],
      ['junk', true],
    ])
  })
})

describe('status state -> frozen phase', () => {
  const cases: Array<[string, unknown, Partial<HostServerView>]> = [
    ['closed', CLOSED, { phase: 'stopped' }],
    [
      'waiting-credentials',
      { state: 'waiting-credentials', lastError: 'credential TOKEN is not configured' },
      { phase: 'waiting-credentials' },
    ],
    ['connecting', { state: 'connecting', attempt: 2 }, { phase: 'connecting', attempts: 2 }],
    [
      'connected',
      { state: 'connected', toolCount: 3, connectedAt: 111 },
      { phase: 'connected', toolCount: 3, connectedAt: 111 },
    ],
    ['disabled', { state: 'disabled' }, { phase: 'disabled' }],
    ['unknown state', { state: 'teleporting' }, { phase: 'failed', error: { code: 'load' } }],
    ['unknown failed reason', { state: 'failed', reason: 'melted' }, { phase: 'failed', error: { code: 'load' } }],
  ]
  for (const [label, status, expected] of cases) {
    it('maps ' + label, () => {
      expect(rowOf(entry('srv', status))).toMatchObject(expected)
    })
  }

  it('degrades a missing or non-object status to failed{load}', () => {
    expect(rowOf(entry('srv'))).toMatchObject({ phase: 'failed', error: { code: 'load' } })
    expect(rowOf(entry('srv', 'connected'))).toMatchObject({ phase: 'failed', error: { code: 'load' } })
  })

  it('maps the five fixed authorization reasons and omits an unknown one', () => {
    const reasons = ['missing', 'expired', 'binding', 'rejected', 'scope'] as const
    for (const reason of reasons) {
      const row = rowOf(entry('srv', { state: 'waiting-authorization', reason, lastError: 'Bearer SECRET' }))
      expect(row.phase).toBe('waiting-authorization')
      expect(row.authReason).toBe(reason)
    }
    const unknown = rowOf(entry('srv', { state: 'waiting-authorization', reason: 'quantum' }))
    expect(unknown.phase).toBe('waiting-authorization')
    expect(unknown).not.toHaveProperty('authReason')
  })

  it('maps reconnecting attempts and classifies lastError into a fixed code', () => {
    const row = rowOf(
      entry('srv', {
        state: 'reconnecting',
        attempt: 2,
        maxAttempts: 5,
        nextRetryAtMs: 1234,
        lastError: 'connect timed out',
      }),
    )
    expect(row).toMatchObject({
      phase: 'reconnecting',
      attempts: 2,
      maxAttempts: 5,
      nextRetryAt: 1234,
      error: { code: 'timeout' },
    })
    // No diagnostic text: the row carries the code only (no error without one).
    const quiet = rowOf(entry('srv', { state: 'reconnecting', attempt: 1, maxAttempts: 5, nextRetryAtMs: 1 }))
    expect(quiet.phase).toBe('reconnecting')
    expect(quiet).not.toHaveProperty('error')
  })

  it('maps every failed reason onto a fixed code', () => {
    const cases: Array<[unknown, string]> = [
      ['gave-up', 'gave-up'],
      ['reconnect-disabled', 'reconnect-disabled'],
      ['unclosed-generation', 'generation-stuck'],
      ['load', 'load'],
      ['cleanup', 'cleanup'],
      ['future-reason', 'load'],
    ]
    for (const [reason, code] of cases) {
      const row = rowOf(
        entry('srv', {
          state: 'failed',
          reason,
          lastError: 'Bearer SECRET',
          result: { closeConfirmed: false, cleanupError: 'SECRET-CLEANUP' },
        }),
      )
      expect(row.phase).toBe('failed')
      expect(row.error?.code).toBe(code)
      expect(JSON.stringify(row)).not.toContain('SECRET')
    }
  })

  it('drops non-number attempt/tool fields instead of putting junk on the wire', () => {
    const connected = rowOf(entry('srv', { state: 'connected', toolCount: 'many', connectedAt: Number.NaN }))
    expect(connected.phase).toBe('connected')
    expect(connected).not.toHaveProperty('toolCount')
    expect(connected).not.toHaveProperty('connectedAt')

    const reconnecting = rowOf(
      entry('srv', {
        state: 'reconnecting',
        attempt: '2',
        maxAttempts: Number.POSITIVE_INFINITY,
        nextRetryAtMs: 'soon',
        lastError: 'connect timed out',
      }),
    )
    expect(reconnecting).toMatchObject({ phase: 'reconnecting', error: { code: 'timeout' } })
    expect(reconnecting).not.toHaveProperty('attempts')
    expect(reconnecting).not.toHaveProperty('maxAttempts')
    expect(reconnecting).not.toHaveProperty('nextRetryAt')
  })
})

describe('authorization attempt view', () => {
  it('maps each fixed phase and copies nothing else', () => {
    const phases = ['starting', 'waiting-browser', 'exchanging', 'committing', 'authorized', 'cancelled', 'failed'] as const
    for (const phase of phases) {
      const row = rowOf(
        entry('srv', { state: 'waiting-authorization', reason: 'missing' }, {
          authorization: {
            id: 'SECRET-ATTEMPT-ID',
            phase,
            authorizationUrl: 'https://SECRET.example/authorize',
            lastError: 'Bearer SECRET',
          },
        }),
      )
      expect(row.authorizationPhase).toBe(phase)
      expect(row).not.toHaveProperty('id')
      expect(row).not.toHaveProperty('authorizationUrl')
      expect(JSON.stringify(row)).not.toContain('SECRET')
    }
  })

  it('omits an unknown or malformed attempt view', () => {
    for (const authorization of [undefined, null, 'starting', 7, {}, { phase: 42 }, { phase: 'unknown' }]) {
      const row = rowOf(entry('srv', CLOSED, { authorization }))
      expect(row).not.toHaveProperty('authorizationPhase')
    }
  })

  it('accepts an already-folded status.authorization projection (same phase whitelist)', () => {
    const row = rowOf(
      entry('srv', { state: 'connected', toolCount: 0, connectedAt: 1, authorization: { phase: 'waiting-browser' } }),
    )
    expect(row.authorizationPhase).toBe('waiting-browser')
  })
})

describe('fleet cap', () => {
  function validEntries(count: number): unknown[] {
    return Array.from({ length: count }, (_, index) => entry('srv-' + index, CLOSED))
  }

  it('caps rows while total counts every valid entry', () => {
    const fleet = fleetOf(validEntries(HOST_FLEET_MAX + 5))
    expect(fleet.servers).toHaveLength(HOST_FLEET_MAX)
    expect(fleet.total).toBe(HOST_FLEET_MAX + 5)
    expect(fleet.truncated).toBe(true)
    expect(fleet.servers[0]?.name).toBe('srv-0')
    expect(fleet.servers.at(-1)?.name).toBe('srv-' + (HOST_FLEET_MAX - 1))
  })

  it('does not truncate at exactly the cap and ignores malformed/duplicate surplus', () => {
    const atCap = fleetOf(validEntries(HOST_FLEET_MAX))
    expect(atCap.servers).toHaveLength(HOST_FLEET_MAX)
    expect(atCap.total).toBe(HOST_FLEET_MAX)
    expect(atCap.truncated).toBe(false)

    const withJunk = fleetOf([...validEntries(HOST_FLEET_MAX), null, 42, { name: 'bad name' }, { name: 'srv-0' }])
    expect(withJunk.servers).toHaveLength(HOST_FLEET_MAX)
    expect(withJunk.total).toBe(HOST_FLEET_MAX)
    expect(withJunk.truncated).toBe(false)
  })

  it('reports one unique server over the cap as truncated', () => {
    const fleet = fleetOf(validEntries(HOST_FLEET_MAX + 1))
    expect(fleet.servers).toHaveLength(HOST_FLEET_MAX)
    expect(fleet.total).toBe(HOST_FLEET_MAX + 1)
    expect(fleet.truncated).toBe(true)
  })
})

describe('wire canary', () => {
  it('never forwards diagnostics, cleanup text, server info, attempts, or config fields', () => {
    const hostile = {
      name: 'canary',
      configured: true,
      lastError: 'Bearer SECRET-LAST-ERROR',
      cleanupError: 'SECRET-CLEANUP',
      message: 'SECRET-MESSAGE',
      serverInfo: { name: 'SECRET-SERVER', version: 'SECRET-VERSION' },
      toolNames: ['SECRET_TOOL'],
      transport: {
        command: 'SECRET-COMMAND',
        url: 'https://SECRET.example',
        headers: { Authorization: 'Bearer SECRET' },
      },
      env: { SECRET_KEY: 'SECRET-VALUE' },
      status: {
        state: 'failed',
        reason: 'load',
        lastError: 'Bearer SECRET-STATUS-ERROR',
        result: { closeConfirmed: false, cleanupError: 'SECRET-STATUS-CLEANUP' },
      },
      authorization: {
        id: 'SECRET-ATTEMPT-ID',
        phase: 'failed',
        authorizationUrl: 'https://SECRET.example/authorize?token=SECRET',
        lastError: 'Bearer SECRET-AUTH',
      },
    }
    const fleet = readHostFleet(contextOf({ list: () => [hostile] }), AT)
    expect(fleet.servers[0]).toEqual({
      name: 'canary',
      configured: true,
      phase: 'failed',
      authorizationPhase: 'failed',
      error: { code: 'load' },
    })
    const text = JSON.stringify(fleet)
    for (const marker of [
      'SECRET',
      'lastError',
      'cleanupError',
      'serverInfo',
      'authorizationUrl',
      'command',
      'headers',
      'env',
    ]) {
      expect(text).not.toContain(marker)
    }
  })
})
