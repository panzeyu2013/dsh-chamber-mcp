import { describe, expect, it } from 'vitest'
import { RUNTIME_STATUS_PATH, createRuntimeStore } from '../../src/client/runtime.js'

const sessionOf = (store: any, name = 'srv') => store.getSnapshot().actions?.[name]?.control

/** A gateway/proxy answer: an HTTP status with NO wire envelope. */
const noEnvelope = (status: number, body = '<html>proxy</html>'): Response =>
  new Response(body, { status, headers: { 'content-type': 'text/html' } })

/** A successful wire envelope. */
const envelope = (value: unknown): Response =>
  new Response(JSON.stringify({ ok: true, value }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })

const budgets = { status: 500, wait: 500, action: 500, test: 500, authorize: 500, tools: 500, discovery: 50 }

describe('call-failure classification', () => {
  it('treats a transport rejection as an UNKNOWN outcome (timed-out, reconcile)', async () => {
    const store = createRuntimeStore({
      fetchLike: (async () => { throw new TypeError('fetch failed') }) as any,
      budgets,
    })
    await store.act('srv', 'restart').then(() => 'resolved', (error: any) => error.code)
    expect(sessionOf(store)?.state).toBe('timed-out')
    store.dispose()
  })

  it('treats an enveloped 504 as UNKNOWN (the host reply deadline)', async () => {
    const store = createRuntimeStore({
      fetchLike: (async () => new Response(JSON.stringify({ ok: false, error: { code: 'timeout', message: 'late' } }), {
        status: 504,
        headers: { 'content-type': 'application/json' },
      })) as any,
      budgets,
    })
    await store.act('srv', 'restart').then(() => 'resolved', (error: any) => error.code)
    expect(sessionOf(store)?.state).toBe('timed-out')
    store.dispose()
  })

  it('treats a 504 WITHOUT the wire envelope as UNKNOWN (the gateway deadline)', async () => {
    const store = createRuntimeStore({ fetchLike: (async () => noEnvelope(504)) as any, budgets })
    await store.act('srv', 'restart').then(() => 'resolved', (error: any) => error.code)
    expect(sessionOf(store)?.state).toBe('timed-out')
    store.dispose()
  })

  it('treats a delivered 200/502 answer without the envelope as UNKNOWN', async () => {
    // An answered but non-envelope response (proxy/login page, gateway error
    // page) cannot prove the host did not execute the action: reconcile it like
    // a timeout, never a deterministic failure.
    for (const status of [200, 502]) {
      const store = createRuntimeStore({ fetchLike: (async () => noEnvelope(status)) as any, budgets })
      await store.act('srv', 'restart').then(() => 'resolved', (error: any) => error.code)
      expect(sessionOf(store)?.state, 'HTTP ' + String(status)).toBe('timed-out')
      store.dispose()
    }
  })

  it('keeps a 4xx no-envelope answer as a deterministic refusal', async () => {
    // A 4xx without our envelope is the gateway/auth layer refusing BEFORE the
    // plugin route: the action certainly did not run.
    const store = createRuntimeStore({ fetchLike: (async () => noEnvelope(401)) as any, budgets })
    await store.act('srv', 'restart').then(() => 'resolved', (error: any) => error.code)
    expect(sessionOf(store)?.state).toBe('failed')
    expect(sessionOf(store)?.code).toBe('unavailable')
    store.dispose()
  })

  it('classifies the 4xx boundary: 408 is UNKNOWN, 429 is a refusal', async () => {
    // 408 means the upstream may still be processing the DELIVERED request (e.g.
    // a proxy read timeout after forwarding): reconcile like a 504. 429 is a
    // rate limiter refusing the request (safe to retry later, nothing ran).
    const timedOut = createRuntimeStore({ fetchLike: (async () => noEnvelope(408)) as any, budgets })
    await timedOut.act('srv', 'restart').then(() => 'resolved', (error: any) => error.code)
    expect(sessionOf(timedOut)?.state).toBe('timed-out')
    timedOut.dispose()

    const refused = createRuntimeStore({ fetchLike: (async () => noEnvelope(429)) as any, budgets })
    await refused.act('srv', 'restart').then(() => 'resolved', (error: any) => error.code)
    expect(sessionOf(refused)?.state).toBe('failed')
    expect(sessionOf(refused)?.code).toBe('unavailable')
    refused.dispose()
  })

  it('classifies an all-404 (never mounted) route as failed{unavailable}', async () => {
    const store = createRuntimeStore({ fetchLike: (async () => noEnvelope(404)) as any, budgets })
    await store.act('srv', 'restart').then(() => 'resolved', (error: any) => error.code)
    // routeMissing (404 no envelope) is 'unreachable': the action never reached
    // any host, so it cannot be pending (and no reconcile pass is started).
    expect(sessionOf(store)?.state).toBe('failed')
    expect(sessionOf(store)?.code).toBe('unavailable')
    store.dispose()
  })

  it('re-arms the dead-base cache for a POST after every base answered 404', async () => {
    let posts = 0
    let statusGets = 0
    const store = createRuntimeStore({
      budgets,
      fetchLike: (async (input: unknown, init?: RequestInit) => {
        const method = (init?.method ?? 'GET').toUpperCase()
        if (method === 'POST') {
          posts += 1
          return envelope({ actionId: 'host-act-1', outcome: 'settled' })
        }
        if (String(input).startsWith(RUNTIME_STATUS_PATH)) statusGets += 1
        return noEnvelope(404)
      }) as any,
    })
    // A quiet pass marks the only candidate dead...
    await store.refresh({ silent: true })
    expect(statusGets).toBe(1)
    expect(posts).toBe(0)
    // ...yet the action retry must still DELIVER a real POST (a GET retry stays
    // cheap against a dead base, an action retry must never resolve with zero
    // requests after a transient 404 blip).
    await store.act('srv', 'restart')
    expect(posts).toBe(1)
    store.dispose()
  })

  it('keeps a non-504 business envelope as a deterministic failure', async () => {
    const store = createRuntimeStore({
      fetchLike: (async () => new Response(JSON.stringify({ ok: false, error: { code: 'conflict', message: 'busy' } }), {
        status: 409,
        headers: { 'content-type': 'application/json' },
      })) as any,
      budgets,
    })
    await store.act('srv', 'restart').then(() => 'resolved', (error: any) => error.code)
    expect(sessionOf(store)?.state).toBe('failed')
    expect(sessionOf(store)?.code).toBe('conflict')
    store.dispose()
  })
})
