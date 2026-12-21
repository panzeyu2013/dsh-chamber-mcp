/**
 * Manager status projection matrix: upstream McpConnectionStatus -> the frozen
 * wire phases/codes (src/shared/wire.ts) plus the cleanup guard projection.
 *
 * The production manager runs over a deterministic fake seat, so every status
 * variant and every cleanup record is reproducible; the REAL connection path is
 * pinned separately by upstream-mount-gate.spec.ts.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'
import { nextTask } from '../support/wait.js'
import { type ManagerHandle } from '../../src/manager.js'
import {
  TOOL_LIST_MAX,
  capToolList,
  classifyActivationFailure,
  classifyStatusError,
  classifyTestFailure,
  projectStatus,
  type StatusProjectionRecord,
} from '../../src/status.js'
import type { HostFleetView, HostServerView, RuntimeStatusView, ServerRuntimeView } from '../../src/shared/wire.js'
import { HOST_FLEET_MAX, readHostFleet, type HostFleetContext } from '../../src/fleet.js'
import { RECONNECT_DEFAULTS } from '../../src/shared/defaults.js'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { bootManager, stdioRow, waitFor, type BootedManager } from '../support/manager-kit.js'
import { captureOf, toolDef } from '../support/fixture-kit.js'
import type { FakeInstance, FakeSeat } from '../support/fake-seat.js'

function viewOf(manager: ManagerHandle, name: string): ServerRuntimeView {
  const view = manager.runtimeStatus(name).servers.find((entry) => entry.name === name)
  if (view === undefined) throw new Error('server ' + name + ' is not in the projection')
  return view
}

interface Booted {
  b: BootedManager
  seat: FakeSeat
  instance: FakeInstance
}

/** Boot the fake-seat manager, reconcile and wait for the first mount. */
async function bootSeat(options: {
  toolLoading?: 'eager' | 'on-demand'
  reconnect?: { maxAttempts?: number }
  captureTools?: ToolDefinition[]
  version?: number
  disposeResult?: { closeConfirmed: boolean; cleanupError?: string }
} = {}): Promise<Booted> {
  const b = await bootManager({
    doc: {
      servers: [
        stdioRow('fix', {
          ...(options.toolLoading === undefined ? {} : { toolLoading: options.toolLoading }),
          ...(options.reconnect === undefined ? {} : { reconnect: options.reconnect }),
        }),
      ],
      overrides: {},
    },
    seat: { ...(options.disposeResult === undefined ? {} : { disposeResult: options.disposeResult }) },
  })
  b.manager.reconcile()
  const seat = await b.waitSeat('fix')
  await waitFor(() => seat.instances.length === 1, 'the first mount')
  if (options.captureTools !== undefined) {
    seat.setCapture(captureOf(options.captureTools, { version: options.version ?? 1 }))
  }
  return { b, seat, instance: seat.instance! }
}

describe('upstream status -> runtime phase', () => {
  it('maps every connection state, including both waiting phases', async () => {
    const { b, seat, instance } = await bootSeat()
    try {
      // Optimistic seed before activation settles: connecting, nothing synced.
      const seeded = viewOf(b.manager, 'fix')
      expect(seeded.phase).toBe('connecting')
      expect(seeded.toolCount).toBe(0)

      instance.resolveReady({ state: 'connected', toolCount: 0, connectedAt: 111 })
      await waitFor(() => viewOf(b.manager, 'fix').phase === 'connected', 'connected projection')
      expect(viewOf(b.manager, 'fix').connectedAt).toBe(111)

      const cases: Array<[Parameters<FakeInstance['emit']>[0], string, string?]> = [
        [{ state: 'waiting-credentials', lastError: 'credential TOKEN is not configured' }, 'waiting-credentials'],
        [{ state: 'waiting-authorization', reason: 'missing', lastError: 'no grant saved' }, 'waiting-authorization'],
        [{ state: 'connecting', attempt: 2 }, 'connecting'],
        [{ state: 'reconnecting', attempt: 1, maxAttempts: 4, nextRetryAtMs: 999, lastError: 'timed out' }, 'reconnecting'],
        [{ state: 'reconnecting', attempt: 2, maxAttempts: 4, nextRetryAtMs: 5, lastError: 'credential ref "TOKEN" resolved to an invalid value (CR/LF/NUL)' }, 'waiting-credentials'],
        [{ state: 'failed', reason: 'gave-up', lastError: 'secret-token-xyz' }, 'failed', 'gave-up'],
        [{ state: 'failed', reason: 'reconnect-disabled' }, 'failed'],
        [{ state: 'closed', result: { closeConfirmed: true } }, 'stopped'],
      ]
      for (const [status, phase, errorCode] of cases) {
        instance.emit(status)
        await waitFor(() => viewOf(b.manager, 'fix').phase === phase, 'projection ' + phase)
        if (errorCode !== undefined) {
          // Failed variants keep their fixed identity, never upstream prose.
          await waitFor(() => viewOf(b.manager, 'fix').error?.code === errorCode, 'error code ' + errorCode)
          expect(JSON.stringify(b.manager.runtimeStatus('fix'))).not.toContain('secret-token-xyz')
        }
      }
      expect(b.lines.filter((line) => line.level === 'error')).toEqual([])
      void seat
    } finally {
      await b.dispose()
    }
  }, 30_000)

  it('maps the five authorization reasons and never puts attempt prose on the wire', async () => {
    const { b, seat, instance } = await bootSeat()
    try {
      instance.resolveReady({ state: 'connected', toolCount: 0, connectedAt: 1 })
      await waitFor(() => viewOf(b.manager, 'fix').phase === 'connected', 'connected projection')
      const reasons = ['missing', 'expired', 'binding', 'rejected', 'scope'] as const
      for (const reason of reasons) {
        instance.emit({ state: 'waiting-authorization', reason, lastError: 'refresh failed for secret-token-abc' })
        await waitFor(
          () => viewOf(b.manager, 'fix').phase === 'waiting-authorization',
          'waiting-authorization ' + reason,
        )
        const view = viewOf(b.manager, 'fix')
        expect(view.authReason).toBe(reason)
        expect(view.toolCount).toBe(0)
        expect(JSON.stringify(view)).not.toContain('secret-token-abc')
      }
      void seat
    } finally {
      await b.dispose()
    }
  }, 30_000)

  it('derives attempts/maxAttempts/nextRetryAt from the resolved policy and status', async () => {
    const { b, instance } = await bootSeat({ reconnect: { maxAttempts: 3 } })
    try {
      instance.resolveReady({ state: 'connected', toolCount: 0, connectedAt: 1 })
      await waitFor(() => viewOf(b.manager, 'fix').phase === 'connected', 'connected projection')
      instance.emit({ state: 'connecting', attempt: 2 })
      await waitFor(() => viewOf(b.manager, 'fix').phase === 'connecting', 'connecting projection')
      const connecting = viewOf(b.manager, 'fix')
      expect(connecting.attempts).toBe(2)
      // The manager's resolved policy comes from our own reconnect defaults
      // materialized by the adapter; assert against the frozen table.
      expect(connecting.maxAttempts).toBe(3)
      expect(connecting.nextRetryAt).toBeUndefined()

      instance.emit({ state: 'reconnecting', attempt: 1, maxAttempts: 7, nextRetryAtMs: 4242, lastError: 'boom' })
      await waitFor(() => viewOf(b.manager, 'fix').phase === 'reconnecting', 'reconnecting projection')
      const reconnecting = viewOf(b.manager, 'fix')
      expect(reconnecting.attempts).toBe(1)
      expect(reconnecting.maxAttempts).toBe(7)
      expect(reconnecting.nextRetryAt).toBe(4242)
    } finally {
      await b.dispose()
    }
  }, 30_000)

  it('maps reconnecting failure text to fixed codes and never reflects it', async () => {
    const { b, instance } = await bootSeat()
    try {
      instance.resolveReady({ state: 'connected', toolCount: 0, connectedAt: 1 })
      await waitFor(() => viewOf(b.manager, 'fix').phase === 'connected', 'connected projection')
      const cases: Array<[string, string]> = [
        ['request timed out after 30s', 'timeout'],
        ['HTTP 401 unauthorized', 'forbidden'],
        ['spawn ENOENT /usr/bin/missing', 'spawn-failed'],
        ['unexpected token in JSON response', 'protocol'],
        ['socket hang up quietly', 'connection-failed'],
      ]
      for (const [lastError, code] of cases) {
        instance.emit({ state: 'reconnecting', attempt: 1, maxAttempts: 10, nextRetryAtMs: Date.now() + 1000, lastError })
        await waitFor(() => viewOf(b.manager, 'fix').error?.code === code, 'code ' + code)
        expect(JSON.stringify(b.manager.runtimeStatus('fix'))).not.toContain(lastError)
      }
    } finally {
      await b.dispose()
    }
  }, 30_000)

  it('degrades an unrecognized future status variant to failed{load}, never a healthy phase', async () => {
    const { b, instance } = await bootSeat()
    try {
      instance.resolveReady({ state: 'connected', toolCount: 0, connectedAt: 1 })
      await waitFor(() => viewOf(b.manager, 'fix').phase === 'connected', 'connected projection')
      ;(instance.status as unknown as { update(next: unknown): void }).update({ state: 'some-future-state' })
      await waitFor(() => viewOf(b.manager, 'fix').phase === 'failed', 'degraded projection')
      expect(viewOf(b.manager, 'fix').error?.code).toBe('load')
    } finally {
      await b.dispose()
    }
  }, 30_000)

  it('projects a never-mounted server as unknown and a disabled one as disabled', async () => {
    const b = await bootManager({
      doc: { servers: [stdioRow('later'), stdioRow('off')], overrides: {}, disabled: { off: true } },
    })
    try {
      // Reading status never starts anything.
      const full = b.manager.runtimeStatus()
      expect(full.v).toBe(1)
      expect(typeof full.at).toBe('number')
      expect(full.servers.map((entry) => entry.phase)).toEqual(['unknown', 'disabled'])
      expect(full.servers.map((entry) => entry.maxAttempts)).toEqual([
        RECONNECT_DEFAULTS.maxAttempts,
        RECONNECT_DEFAULTS.maxAttempts,
      ])
      expect(b.seats.size).toBe(0)
    } finally {
      await b.dispose()
    }
  })

  it('projects only the polled server and still reports a tracked orphan while removal settles', async () => {
    const { b } = await bootSeat()
    try {
      let unrelatedReads = 0
      const other = {
        serverName: 'other', command: 'node',
        get transport(): 'stdio' { unrelatedReads++; return 'stdio' },
      }
      b.setDoc({ servers: [other, stdioRow('fix')], overrides: {} })
      expect(viewOf(b.manager, 'fix').configured).toBe(true)
      expect(b.manager.runtimeStatus('missing').servers).toEqual([])
      expect(unrelatedReads).toBe(0)
      b.setDoc({ servers: [other], overrides: {} })
      expect(viewOf(b.manager, 'fix').configured).toBe(false)
      expect(unrelatedReads).toBe(0)
      expect(b.manager.runtimeStatus().servers).toHaveLength(2)
      expect(unrelatedReads).toBeGreaterThan(0)
    } finally {
      await b.dispose()
    }
  })

  it('keeps the ?server filter byte-identical to the full-view entry', async () => {
    const { b, instance } = await bootSeat()
    try {
      instance.resolveReady({ state: 'connected', toolCount: 0, connectedAt: 1 })
      await waitFor(() => viewOf(b.manager, 'fix').phase === 'connected', 'connected projection')
      const full: RuntimeStatusView = b.manager.runtimeStatus()
      // Additive chain health is a full-view-only field (0.2.8 wire).
      expect(Object.keys(full)).toEqual(['v', 'at', 'servers', 'chain'])
      expect(full.chain).toMatchObject({ queued: 0, running: [], blocked: false })
      const filtered = b.manager.runtimeStatus('fix')
      expect(Object.keys(filtered)).toEqual(['v', 'at', 'servers'])
      expect(JSON.stringify(filtered.servers)).toBe(JSON.stringify(full.servers))
      // Unknown names are a normal empty view, not an error.
      expect(b.manager.runtimeStatus('ghost')).toEqual({ v: 1, at: expect.any(Number), servers: [] })
    } finally {
      await b.dispose()
    }
  }, 30_000)

  it('reports failed{seam} on an eager canary mismatch', async () => {
    const { b, seat, instance } = await bootSeat({
      captureTools: [toolDef('mcp__fix__a'), toolDef('mcp__fix__b'), toolDef('mcp__fix__c')],
    })
    try {
      instance.resolveReady({ state: 'connected', toolCount: 8, connectedAt: 1 })
      await waitFor(() => viewOf(b.manager, 'fix').phase === 'failed', 'seam degradation')
      expect(viewOf(b.manager, 'fix').error?.code).toBe('seam')
      expect(b.lines.some((line) => line.level === 'error' && line.message.includes('disagrees'))).toBe(true)
      void seat
    } finally {
      await b.dispose()
    }
  }, 30_000)

  it('reports the cleanup guard as failed{cleanup} when a probe close is unconfirmed', async () => {
    // A probe that cannot confirm transport closure feeds the cleanup guard:
    // the server is retained as a failed{cleanup} row and every action is a
    // fixed business refusal until the plugin/Host restarts (D6/ADR-1.7).
    const b = await bootManager({
      doc: { servers: [stdioRow('fix')], overrides: {} },
      seat: {
        probeResult: { ok: false, stage: 'connect', message: 'connection refused', durationMs: 1, closeConfirmed: false },
      },
    })
    try {
      const result = await b.manager.test('fix')
      expect(result).toMatchObject({ ok: false, stage: 'connect', code: 'cleanup' })
      await waitFor(() => viewOf(b.manager, 'fix').error?.code === 'cleanup', 'cleanup projection')
      expect(viewOf(b.manager, 'fix').phase).toBe('failed')
      // Retained guard row: still projected after the action, with the fixed code.
      await expect(b.manager.connect('fix')).rejects.toMatchObject({ code: 'cleanup' })
      await expect(b.manager.restart('fix')).rejects.toMatchObject({ code: 'cleanup' })
    } finally {
      await b.dispose()
    }
  }, 30_000)

  it('advances syncedAt on capture publish only', async () => {
    const { b, seat, instance } = await bootSeat({ captureTools: [toolDef('mcp__fix__a')] })
    try {
      instance.resolveReady({ state: 'connected', toolCount: 1, connectedAt: 1 })
      await waitFor(() => viewOf(b.manager, 'fix').syncedAt !== undefined, 'first capture publish')
      const first = viewOf(b.manager, 'fix').syncedAt
      // A pure status transition does not move the capture timestamp.
      instance.emit({ state: 'reconnecting', attempt: 1, maxAttempts: 10, nextRetryAtMs: Date.now() + 500, lastError: 'boom' })
      await waitFor(() => viewOf(b.manager, 'fix').phase === 'reconnecting', 'reconnecting projection')
      expect(viewOf(b.manager, 'fix').syncedAt).toBe(first)

      // A new capture generation does.
      const realNow = Date.now
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 1_000)
      try {
        seat.setCapture(captureOf([toolDef('mcp__fix__a'), toolDef('mcp__fix__b')], { version: 2 }))
        await waitFor(() => viewOf(b.manager, 'fix').syncedAt !== first, 'second capture publish')
      } finally {
        nowSpy.mockRestore()
      }
      expect(viewOf(b.manager, 'fix').toolCount).toBe(2)
    } finally {
      await b.dispose()
    }
  }, 30_000)

  it('bounds the wire tool list: cap entries, cap names/descriptions, true total', () => {
    const many = Array.from({ length: TOOL_LIST_MAX + 5 }, (_, index) => ({
      ...toolDef('mcp__srv__t' + index),
      description: 'd'.repeat(700),
    }))
    const defs = new Map(many.map((definition) => [definition.name, definition]))
    const capped = capToolList(defs)
    expect(capped.tools).toHaveLength(TOOL_LIST_MAX)
    expect(capped.truncated).toBe(true)
    expect(capped.total).toBe(TOOL_LIST_MAX + 5)
    expect(capped.mode).toBe('definitions')
    expect(capped.tools[0]!.publicName.length).toBeLessThanOrEqual(200)
    expect(capped.tools[0]!.description.length).toBe(500)
    const exact = capToolList(new Map(many.slice(0, TOOL_LIST_MAX).map((definition) => [definition.name, definition])))
    expect(exact.truncated).toBe(false)
    expect(exact.total).toBe(TOOL_LIST_MAX)
    const dirty = capToolList(
      new Map([
        [
          'mcp__srv__dirty',
          { ...toolDef('mcp__srv__dirty'), description: 'a\nb\u202ec' },
        ],
      ]),
    )
    expect(dirty.tools[0]?.description).toBe('a?b?c')
  })
})

describe('status error classification', () => {
  it('maps the credentials facade refusal to invalid-credential (actionable, not transient)', () => {
    expect(classifyStatusError('credential ref "TOKEN" resolved to an invalid value (CR/LF/NUL)')).toBe('invalid-credential')
    expect(classifyStatusError('request timed out after 30s')).toBe('timeout')
    expect(classifyStatusError('HTTP 401 unauthorized')).toBe('forbidden')
  })

  it('projects an unconfirmed manual teardown as failed{cleanup}, never stopped', async () => {
    const { b, instance } = await bootSeat({ disposeResult: { closeConfirmed: false, cleanupError: 'close hung' } })
    try {
      instance.resolveReady({ state: 'connected', toolCount: 0, connectedAt: 1 })
      await waitFor(() => viewOf(b.manager, 'fix').phase === 'connected', 'connected projection')
      await b.manager.disconnect('fix')
      await waitFor(() => viewOf(b.manager, 'fix').error?.code === 'cleanup', 'cleanup projection')
      const view = viewOf(b.manager, 'fix')
      expect(view.phase).toBe('failed')
      expect(view.error?.code).toBe('cleanup')
    } finally {
      await b.dispose()
    }
  }, 30_000)
})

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

describe('projection precedence (SF14)', () => {
  const recordOf = (patch: Partial<StatusProjectionRecord> = {}): StatusProjectionRecord => ({
    maxAttempts: 5,
    cleanupFailure: false,
    loadError: undefined,
    seam: undefined,
    status: undefined,
    syncedAt: undefined,
    captureCount: 0,
    ...patch,
  })
  const base = {
    serverName: 'fix',
    oauthConfigured: false,
    disabled: false,
    configured: true,
    manualStopped: true,
    authorization: undefined,
  }

  it('keeps loadError and seam above the manual-stop phase', () => {
    // A stopped row that still carries an activation failure projects failed{load}.
    expect(projectStatus({ ...base, record: recordOf({ loadError: 'load' }) })).toMatchObject({
      phase: 'failed',
      error: { code: 'load' },
    })
    // The seam canary outranks the stop latch too and reports the upstream count.
    expect(projectStatus({ ...base, record: recordOf({ seam: { captured: 2, reported: 1 } }) })).toMatchObject({
      phase: 'failed',
      toolCount: 1,
      error: { code: 'seam' },
    })
    // Only a clean record projects the manual-stop latch.
    expect(projectStatus({ ...base, record: recordOf() }).phase).toBe('stopped')
  })
})
describe('tool-list modes and seam recovery', () => {
  it('reports the on-demand catalog mode with the offered count and no seam error', async () => {
    const { b, instance } = await bootSeat({
      toolLoading: 'on-demand',
      captureTools: [toolDef('mcp__fix__load_tools')],
    })
    try {
      instance.resolveReady({ state: 'connected', toolCount: 8, connectedAt: 1 })
      await waitFor(() => viewOf(b.manager, 'fix').phase === 'connected', 'on-demand connected')
      expect(viewOf(b.manager, 'fix').error).toBeUndefined()
      expect(b.manager.toolList('fix')).toEqual({ mode: 'catalog', tools: [], truncated: false, total: 8 })
    } finally {
      await b.dispose()
    }
  }, 30_000)

  it('clears the seam degradation once the status agrees with the capture', async () => {
    const { b, seat, instance } = await bootSeat({
      captureTools: [toolDef('mcp__fix__a'), toolDef('mcp__fix__b'), toolDef('mcp__fix__c')],
    })
    try {
      instance.resolveReady({ state: 'connected', toolCount: 8, connectedAt: 1 })
      await waitFor(() => viewOf(b.manager, 'fix').error?.code === 'seam', 'seam degradation')
      // A fresh capture generation that matches the instance count restores the
      // healthy projection (explicit recovery, one re-publish).
      seat.setCapture(captureOf([
        toolDef('mcp__fix__a'),
        toolDef('mcp__fix__b'),
        toolDef('mcp__fix__c'),
        toolDef('mcp__fix__d'),
        toolDef('mcp__fix__e'),
        toolDef('mcp__fix__f'),
        toolDef('mcp__fix__g'),
        toolDef('mcp__fix__h'),
      ], { version: 2 }))
      instance.emit({ state: 'connected', toolCount: 8, connectedAt: 2 })
      await waitFor(() => viewOf(b.manager, 'fix').phase === 'connected', 'seam recovery')
      expect(viewOf(b.manager, 'fix').error).toBeUndefined()
    } finally {
      await b.dispose()
    }
  }, 30_000)

  it('contains a throwing capture read in the seam canary and the tool list', async () => {
    const { b, seat, instance } = await bootSeat()
    try {
      instance.resolveReady({ state: 'connected', toolCount: 0, connectedAt: 1 })
      await waitFor(() => viewOf(b.manager, 'fix').phase === 'connected', 'connected projection')
      ;(seat as unknown as { capture: () => never }).capture = () => {
        throw new Error('capture exploded')
      }
      instance.emit({ state: 'connected', toolCount: 0, connectedAt: 2 })
      await waitFor(
        () => b.lines.some((line) => line.level === 'warn' && line.message.includes('seam canary could not read the capture')),
        'contained canary capture failure',
      )
      const listed = b.manager.toolList('fix')
      expect(listed).toMatchObject({ mode: 'definitions', total: 0 })
      expect(b.lines.some((line) => line.level === 'warn' && line.message.includes('tool list could not read the capture'))).toBe(true)
    } finally {
      await b.dispose()
    }
  }, 30_000)
})

describe('unclosed generation cleanup guard', () => {
  it('merges the handle closure into the cleanup guard on failed{unclosed-generation}', async () => {
    const { b, instance } = await bootSeat()
    try {
      instance.resolveReady({ state: 'connected', toolCount: 0, connectedAt: 1 })
      await waitFor(() => viewOf(b.manager, 'fix').phase === 'connected', 'connected projection')
      // Upstream reports an unclosed generation; its handle closure is
      // unconfirmed, so the manager retains the cleanup guard identity.
      instance.status.setClosure({ closeConfirmed: false, cleanupError: 'generation close hung' })
      instance.emit({ state: 'failed', reason: 'unclosed-generation' })
      await waitFor(() => viewOf(b.manager, 'fix').error?.code === 'cleanup', 'cleanup guard merged')
      expect(viewOf(b.manager, 'fix').phase).toBe('failed')
    } finally {
      await b.dispose()
    }
  }, 30_000)
})

describe('capture publication version-first skip (H5)', () => {
  it('does not consume a snapshot when a re-publish carries an unchanged capture version', async () => {
    // The production seat forwards its notification counter with every capture
    // change; the manager compares it with its published version BEFORE copying
    // the (up to 2000-entry) snapshot. The fakes omit the counter by default, so
    // this pin opts the shared fake into version forwarding (H5 had no direct
    // manager-level pin: every other test only reached the snapshot fallback).
    const b = await bootManager({
      doc: { servers: [stdioRow('fix')], overrides: {} },
      seat: { forwardCaptureVersion: true },
    })
    try {
      b.manager.reconcile()
      const seat = await b.waitSeat('fix')
      await waitFor(() => seat.instances.length === 1, 'the first mount')
      seat.instance!.resolveReady({ state: 'connected', toolCount: 0, connectedAt: 1 })
      await waitFor(() => viewOf(b.manager, 'fix').phase === 'connected', 'connected projection')
      // The connect pass publishes the empty generation (version 0) through the
      // seam canary + attach; realign the counter before the interesting part.
      await waitFor(() => b.applier.versionsOf('fix').includes(0), 'the initial capture publish')
      const baseline = seat.captureCalls

      // A new generation with a forwarded version consumes exactly one snapshot.
      seat.setCapture(captureOf([toolDef('mcp__fix__a')], { version: 1 }))
      await waitFor(() => b.applier.versionsOf('fix').includes(1), 'the generation-1 publish')
      expect(seat.captureCalls).toBe(baseline + 1)

      // The SAME version again (status wake-up / duplicate notification) must be
      // skipped on the forwarded counter: no snapshot copy, no second publish.
      seat.setCapture(captureOf([toolDef('mcp__fix__a')], { version: 1 }))
      await nextTask()
      await nextTask()
      expect(seat.captureCalls).toBe(baseline + 1)
      expect(b.applier.versionsOf('fix')).toEqual([0, 1])

      // A real generation change still publishes: the skip is version-driven.
      seat.setCapture(captureOf([toolDef('mcp__fix__b')], { version: 2 }))
      await waitFor(() => b.applier.versionsOf('fix').includes(2), 'the generation-2 publish')
      expect(seat.captureCalls).toBe(baseline + 2)
      expect(b.applier.versionsOf('fix')).toEqual([0, 1, 2])
    } finally {
      await b.dispose()
    }
  }, 30_000)
})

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
