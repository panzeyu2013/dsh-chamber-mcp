

import { describe, expect, it } from 'vitest'
import { createRuntimeStore } from '../../src/client/runtime.js'

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const serverView = (name: string, phase = 'connected'): Record<string, unknown> => ({
  name,
  phase,
  configured: true,
  attempts: 0,
  maxAttempts: 10,
  toolCount: 2,
})

describe('runtime store: official-plane ledger and long-poll', () => {
  const host = {
    v: 1 as const,
    at: 9,
    available: true,
    servers: [{ name: 'official', configured: true, phase: 'connected', toolCount: 3 }],
    truncated: false,
    total: 1,
  }

  it('publishes the host ledger on a full view and keeps it on a per-server merge', async () => {
    const calls: string[] = []
    let response: unknown = { ok: true, value: { v: 1, at: 5, servers: [serverView('a')], host } }
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        calls.push(String(input))
        return json(response)
      },
    })
    await store.refresh()
    expect(store.getSnapshot().host).toEqual(host)

    response = { ok: true, value: { v: 1, at: 6, servers: [serverView('a', 'reconnecting')] } }
    await store.refresh({ server: 'a' })
    expect(store.getSnapshot().servers.a?.phase).toBe('reconnecting')
    expect(store.getSnapshot().host).toEqual(host)
    expect(calls[1]).toContain('?server=a')
  })

  it('skips a malformed plugin status row with an unknown phase', async () => {
    const store = createRuntimeStore({
      fetchLike: async () =>
        json({
          ok: true,
          value: {
            v: 1,
            at: 5,
            servers: [{ name: 'a', phase: 'future', configured: true, attempts: 0, maxAttempts: 10, toolCount: 0 }],
          },
        }),
    })
    await store.refresh()
    expect(store.getSnapshot().servers.a).toBeUndefined()
  })

  it('falls back to a plain GET after a failed wait pass', async () => {
    const calls: string[] = []
    let n = 0
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        calls.push(String(input))
        n += 1
        if (n === 1) throw new TypeError('wait failed')
        return json({ ok: true, value: { v: 1, at: 5, servers: [], host } })
      },
    })
    await store.refresh({ silent: true, wait: 25 })
    expect(['error', 'unavailable']).toContain(store.getSnapshot().phase)
    await store.refresh({ silent: true, wait: 25 })
    expect(calls[1]).not.toContain('?wait=')
  })

  it('falls back after a response without waited and normalizes a malformed host', async () => {
    const calls: string[] = []
    let response: unknown = { ok: true, value: { v: 1, at: 5, servers: [], host: host, waited: false } }
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        calls.push(String(input))
        return json(response)
      },
    })
    await store.refresh({ silent: true, wait: 25 })
    expect(calls[0]).toContain('?wait=25')
    expect(store.getSnapshot().host).toEqual(host)

    response = { ok: true, value: { v: 1, at: 6, servers: [], host: { available: 'yes', servers: [] } } }
    await store.refresh({ silent: true, wait: 25 })
    // waitSupported is now false: the next pass is a plain GET.
    expect(calls[1]).not.toContain('?wait=')
    expect(store.getSnapshot().host).toMatchObject({ available: false, reason: 'error', servers: [] })
  })

  it('drops a malformed official row but keeps the healthy ones', async () => {
    const store = createRuntimeStore({
      fetchLike: async () =>
        json({
          ok: true,
          value: {
            v: 1,
            at: 5,
            servers: [],
            host: { ...host, servers: [host.servers[0], { name: 'bad', phase: 'future', configured: true }] },
          },
        }),
    })
    await store.refresh()
    expect(store.getSnapshot().host?.available).toBe(true)
    expect(store.getSnapshot().host?.servers.map((s) => s.name)).toEqual(['official'])
  })

  it('projects rows onto fixed fields and never copies upstream extras', async () => {
    const store = createRuntimeStore({
      fetchLike: async () =>
        json({
          ok: true,
          value: {
            v: 1,
            at: 5,
            servers: [],
            host: {
              ...host,
              servers: [
                {
                  name: 'official',
                  configured: true,
                  phase: 'connected',
                  toolCount: 2,
                  lastError: 'SECRET',
                  authorizationUrl: 'https://secret.example',
                  id: 'attempt-id',
                },
              ],
            },
          },
        }),
    })
    await store.refresh()
    const serialized = JSON.stringify(store.getSnapshot().host)
    expect(serialized).not.toContain('SECRET')
    expect(serialized).not.toContain('secret.example')
    expect(serialized).not.toContain('attempt-id')
  })

  it('dedupes and caps official rows in the client projection', async () => {
    const rows = Array.from({ length: 205 }, (_, i) => ({
      name: 's' + i,
      configured: true,
      phase: 'connected' as const,
      toolCount: 1,
    }))
    rows.push({ name: 's0', configured: true, phase: 'connected' as const, toolCount: 9 })
    const store = createRuntimeStore({
      fetchLike: async () => json({ ok: true, value: { v: 1, at: 5, servers: [], host: { ...host, servers: rows, total: 206 } } }),
    })
    await store.refresh()
    expect(store.getSnapshot().host?.servers).toHaveLength(200)
    expect(store.getSnapshot().host?.servers[0]?.toolCount).toBe(1)
  })

  it('uses ?wait= on a background pass and exposes the waited marker', async () => {
    const calls: string[] = []
    const store = createRuntimeStore({
      fetchLike: async (input) => {
        calls.push(String(input))
        return json({ ok: true, value: { v: 1, at: 5, servers: [], host, waited: true } })
      },
    })
    await store.refresh({ silent: true, wait: 25 })
    expect(calls[0]).toContain('?wait=25')
    expect(store.getSnapshot().host).toEqual(host)
  })
})
