/**
 * OAuth host module unit + integration suite: credential keys, wire/redaction
 * mapping, the owner wrapper, the registry (refusals, staleness, the sign-out
 * ordering) and the manager integration (lazy seat provisioning for disabled
 * OAuth rows, stale-seat retirement, status projection, probe classification and
 * the route-facing actions).
 *
 * No real upstream host is needed here: the owner/registry are exercised
 * against a structural fake host/owner, and the manager against a fake seat
 * (including the LAZY seat provisioning of globally disabled OAuth rows). The
 * real browser flow is covered by {@link ./oauth-acceptance.spec.ts}.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { CredentialProvider, parseCredentialKey, type CredentialKey } from '@deepseek-ai/dsh-credentials'
import type {
  McpCloseResult,
  McpConnectionStatus,
  McpOAuthAttemptId,
  McpOAuthAttemptView,
  McpOAuthAuthorization,
  McpProbeResult,
} from '@deepseek-ai/dsh-mcp-client'
import type { AgentApplier } from '../../src/agents.ts'
import { createManager, RuntimeActionError, type ManagerBudgets, type ManagerHandle } from '../../src/manager.ts'
import {
  MCP_SCOPE_ACTION_PATH,
  type RuntimeAuthorizationView,
  type RuntimeStatusView,
} from '../../src/shared/wire.ts'
import {
  OAUTH_ACTION_MESSAGES,
  OAuthActionError,
  createOAuthOwner,
  createOAuthRegistry,
  effectiveCredentialKey,
  oauthDefinitionOf,
  translateOwnerFailure,
  wireAttempt,
  wireAttemptFailure,
  wireAttemptPhase,
  type OAuthLifecyclePort,
  type OAuthRegistry,
  type ResolvedOAuthBinding,
} from '../../src/oauth-authorization.ts'
import { wireAuthorizationReason } from '../../src/status.ts'
import { deriveCredentialKey, toUpstreamConfigInput } from '../../src/host-config.ts'
import { registerMcpScopeRoutes } from '../../src/routes.ts'
import type { McpScopeDoc, ServerDef, StreamableHttpServerDef } from '../../src/shared/model.ts'
import type { OAuthAttemptView } from '../../src/shared/oauth.ts'
import type { McpClientHostLike } from '../../src/upstream.ts'
import { FakeHost, FakeSeat } from '../support/fake-seat.js'

/** Server name used by the key pins and the manager fixtures. */
const SERVER_NAME = 'oauth-unit'

/** The derived credential key of {@link SERVER_NAME} (the manager's binding key). */
const SERVER_KEY = deriveCredentialKey(SERVER_NAME)

/** Logger double capturing host-side diagnostics. */
function testLogger(): { lines: string[]; info(message: string): void; warn(message: string): void; error(message: string): void } {
  const lines: string[] = []
  return {
    lines,
    info: (message) => void lines.push('info: ' + message),
    warn: (message) => void lines.push('warn: ' + message),
    error: (message) => void lines.push('error: ' + message),
  }
}

/** Poll one value until accepted (bounded). */
async function waitFor<T>(read: () => T | undefined, accept: (value: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const value = read()
    if (value !== undefined && accept(value)) return value
    await new Promise((resolve) => {
      setTimeout(resolve, 10)
    })
  }
  throw new Error('timed out waiting for ' + what)
}

/** A promise plus its resolvers (deferred lifecycle work). */
function deferred<T = void>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

// ---------------------------------------------------------------------------
// Fake upstream host / owner
// ---------------------------------------------------------------------------

/** Construction options of {@link FakeOwner}. */
interface FakeOwnerOptions {
  /** Value `start()` returns (default: a `starting` view). */
  startView?: McpOAuthAttemptView
  /** Error `start()` rejects with. */
  startError?: unknown
  /** Result `dispose()` returns (default: confirmed). */
  disposeResult?: McpCloseResult
  /** Error `dispose()` rejects with. */
  disposeError?: unknown
  /** Error `cancel()` rejects with. */
  cancelError?: unknown
  /** Gate the owner teardown awaits before answering (budget-expiry tests). */
  disposeGate?: Promise<void>
}

/** Structural double of the upstream `McpOAuthAuthorization`. */
class FakeOwner {
  view: McpOAuthAttemptView | undefined
  starts = 0
  cancels: string[] = []
  retires = 0
  disposals = 0
  readonly options: FakeOwnerOptions

  constructor(options: FakeOwnerOptions = {}) {
    this.options = options
  }

  current(): McpOAuthAttemptView | undefined {
    return this.view
  }

  async start(): Promise<McpOAuthAttemptView> {
    this.starts += 1
    if (this.options.startError !== undefined) throw this.options.startError
    this.view ??= this.options.startView ?? attemptView({ phase: 'starting' })
    return this.view
  }

  retire(): void {
    this.retires += 1
    this.retiredResult = true
  }

  retiredResult = false

  async cancel(id: string): Promise<void> {
    this.cancels.push(id)
    if (this.options.cancelError !== undefined) throw this.options.cancelError
    if (this.view?.id === id) this.view = { ...this.view, phase: 'cancelled' }
  }

  async dispose(): Promise<McpCloseResult> {
    this.disposals += 1
    if (this.options.disposeGate !== undefined) await this.options.disposeGate
    if (this.options.disposeError !== undefined) throw this.options.disposeError
    return this.options.disposeResult ?? { closeConfirmed: true }
  }
}

/**
 * One SHARED-KIT fake host whose authorization verb creates recorded owner
 * doubles. The owner double is the registry's concern (this suite's FakeOwner);
 * the seat/host contract itself lives in tests/support/fake-seat.ts.
 */
function fakeHost(options: FakeOwnerOptions = {}): { host: FakeHost; created: FakeOwner[] } {
  const created: FakeOwner[] = []
  const host = new FakeHost({
    authorization: () => {
      const owner = new FakeOwner(options)
      created.push(owner)
      return owner as unknown as McpOAuthAuthorization
    },
  })
  return { host, created }
}

/** Build the one wire attempt view of these tests. */
function attemptView(fields: Partial<McpOAuthAttemptView> & { phase: McpOAuthAttemptView['phase'] }): McpOAuthAttemptView {
  return { id: 'attempt-1' as unknown as McpOAuthAttemptId, ...fields } as McpOAuthAttemptView
}

/** One streamable-http OAuth row of the document. */
function httpDef(oauth: StreamableHttpServerDef['oauth'] = {}): StreamableHttpServerDef {
  return {
    serverName: SERVER_NAME,
    transport: 'streamable-http',
    url: 'http://127.0.0.1:1/mcp',
    headers: [],
    oauth,
  }
}

/** The resolved OAuth binding of one row over a fake host (real host-config adapter). */
function bindingOf(host: FakeHost, def: StreamableHttpServerDef = httpDef()): ResolvedOAuthBinding {
  const input = toUpstreamConfigInput(def, new Set())
  const resolved = host.validate(input, ['servers', def.serverName])
  if (resolved.transport !== 'streamable-http' || resolved.oauth === undefined) {
    throw new Error('the fixture definition must resolve to an OAuth streamable-http config')
  }
  return {
    serverName: def.serverName,
    host: host as unknown as McpClientHostLike,
    config: resolved as ResolvedOAuthBinding['config'],
    fingerprint: JSON.stringify(def),
  }
}

/** A root context that only exposes the two browser-authorization services. */
function browserContext(withServices = true): Context {
  const ctx = new Context()
  if (withServices) {
    ctx.provide('authorization', {})
    ctx.provide('webServer', { getOrigin: () => 'http://127.0.0.1:41888' })
  }
  return ctx
}

// ---------------------------------------------------------------------------
// Credential keys
// ---------------------------------------------------------------------------

describe('credential keys', () => {
  it('derives a valid namespaced key for arbitrary server names', () => {
    for (const name of ['alpha', 'GitHub', 'My_Server', 'a', 'x-1', 'a'.repeat(32)]) {
      const key = deriveCredentialKey(name)
      expect(String(key)).toMatch(/^mcp-client\/[a-z][a-z0-9-]*$/)
      expect(() => parseCredentialKey(String(key))).not.toThrow()
      const row: StreamableHttpServerDef = { ...httpDef(), serverName: name }
      const oauthRow = oauthDefinitionOf(row)
      expect(oauthRow).toBeDefined()
      if (oauthRow !== undefined) expect(String(effectiveCredentialKey(oauthRow))).toBe(String(key))
    }
  })

  it('pins the documented derived keys', () => {
    expect(String(deriveCredentialKey('alpha'))).toBe('mcp-client/mcp-scope-8ed3f6ad685b959e')
    expect(String(deriveCredentialKey('GitHub'))).toBe('mcp-client/mcp-scope-f911e414cf6bdfc5')
    expect(String(deriveCredentialKey('My_Server'))).toBe('mcp-client/mcp-scope-7115d58347ed501b')
  })

  it('keeps an explicit valid key and re-validates it with the credentials parser', () => {
    const explicit = httpDef({ credentialKey: 'mcp-client/mcp-scope-custom-id' })
    expect(String(effectiveCredentialKey(oauthDefinitionOf(explicit) as NonNullable<ReturnType<typeof oauthDefinitionOf>>)))
      .toBe('mcp-client/mcp-scope-custom-id')
    const invalid = httpDef({ credentialKey: 'Not/A/Key!' })
    expect(() => effectiveCredentialKey(oauthDefinitionOf(invalid) as NonNullable<ReturnType<typeof oauthDefinitionOf>>)).toThrow()
  })

  it('narrows only http rows with an OAuth block (never stdio)', () => {
    expect(oauthDefinitionOf(undefined)).toBeUndefined()
    const stdio: ServerDef = { serverName: 's', transport: 'stdio', command: 'node' }
    expect(oauthDefinitionOf(stdio)).toBeUndefined()
    const plainHttp: ServerDef = { serverName: 'h', transport: 'streamable-http', url: 'http://127.0.0.1/mcp' }
    expect(oauthDefinitionOf(plainHttp)).toBeUndefined()
    expect(oauthDefinitionOf(httpDef())).toBeDefined()
  })
})

// ---------------------------------------------------------------------------
// Wire mapping
// ---------------------------------------------------------------------------

describe('wire mapping', () => {
  it('maps the five upstream authorization reasons and drops unknown ones', () => {
    for (const reason of ['missing', 'expired', 'binding', 'rejected', 'scope'] as const) {
      expect(wireAuthorizationReason(reason)).toBe(reason)
    }
    expect(wireAuthorizationReason('future-reason')).toBeUndefined()
    expect(wireAuthorizationReason(undefined)).toBeUndefined()
    expect(wireAuthorizationReason(42)).toBeUndefined()
  })

  it('publishes the authorization page only while waiting-browser, and only for HTTPS/loopback HTTP', () => {
    expect(wireAttempt(attemptView({ phase: 'waiting-browser', authorizationUrl: 'https://as.example/authorize?state=1' })))
      .toMatchObject({ phase: 'waiting-browser', authorizationUrl: 'https://as.example/authorize?state=1' })
    expect(wireAttempt(attemptView({ phase: 'waiting-browser', authorizationUrl: 'http://127.0.0.1:9/a' })))
      .toMatchObject({ authorizationUrl: 'http://127.0.0.1:9/a' })
    // Plain HTTP outside loopback is the official host's own refusal, mirrored here.
    expect(wireAttempt(attemptView({ phase: 'waiting-browser', authorizationUrl: 'http://as.example/a' }))?.authorizationUrl)
      .toBeUndefined()
    expect(wireAttempt(attemptView({ phase: 'waiting-browser', authorizationUrl: 'javascript:alert(1)' }))?.authorizationUrl)
      .toBeUndefined()
    expect(wireAttempt(attemptView({ phase: 'waiting-browser', authorizationUrl: 'https://as.example/' + 'x'.repeat(4096) }))?.authorizationUrl)
      .toBeUndefined()
    // The URL is stripped from every other phase.
    expect(wireAttempt(attemptView({ phase: 'starting', authorizationUrl: 'https://as.example/a' }))?.authorizationUrl)
      .toBeUndefined()
    expect(wireAttempt(attemptView({ phase: 'exchanging', authorizationUrl: 'https://as.example/a' }))?.authorizationUrl)
      .toBeUndefined()
  })

  it('whitelists failed-attempt text into fixed failure codes and never forwards it', () => {
    expect(wireAttemptFailure('MCP OAuth authorization timed out')).toBe('timeout')
    expect(wireAttemptFailure('MCP OAuth cleanup did not settle')).toBe('cleanup')
    expect(wireAttemptFailure('MCP OAuth requires authorization: rejected')).toBe('rejected')
    expect(wireAttemptFailure('MCP OAuth verifier is unavailable')).toBe('failed')
    expect(wireAttemptFailure('secret=super-secret-value failed')).toBe('failed')
    expect(wireAttemptFailure(undefined)).toBeUndefined()
    expect(wireAttemptFailure('')).toBeUndefined()
    const wired = wireAttempt(attemptView({ phase: 'failed', lastError: 'MCP OAuth request failed: token=TOKEN-LEAK' }))
    expect(wired).toEqual({ id: 'attempt-1', phase: 'failed', failure: 'failed' })
    expect(JSON.stringify(wired)).not.toContain('TOKEN-LEAK')
    expect(JSON.stringify(wired)).not.toContain('lastError')
  })

  it('caps the attempt id and degrades an unknown phase to failed', () => {
    const long = wireAttempt({ id: 'x'.repeat(200) as unknown as McpOAuthAttemptId, phase: 'starting' })
    expect(long?.id.length).toBe(64)
    expect(wireAttemptPhase('future-phase' as McpOAuthAttemptView['phase'])).toBe('failed')
    expect(wireAttempt(attemptView({ phase: 'committing' }))?.phase).toBe('committing')
  })
})

// ---------------------------------------------------------------------------
// Owner wrapper
// ---------------------------------------------------------------------------

describe('owner', () => {
  it('creates the upstream owner lazily once and reuses it for start/current/cancel', async () => {
    const { host, created } = fakeHost()
    const owner = createOAuthOwner({ binding: bindingOf(host), logger: testLogger(), onChanged: () => undefined })
    expect(owner.current()).toBeUndefined()
    expect(host.authorizations).toBe(0)
    await owner.start()
    await owner.start()
    await owner.cancel('attempt-1')
    expect(host.authorizations).toBe(1)
    expect(created[0]?.starts).toBe(2)
    expect(created[0]?.cancels).toEqual(['attempt-1'])
    expect(String(owner.key)).toBe(String(SERVER_KEY))
  })

  it('retires and disposes the upstream owner exactly once, reporting cleanup', async () => {
    const { host, created } = fakeHost()
    const owner = createOAuthOwner({ binding: bindingOf(host), logger: testLogger(), onChanged: () => undefined })
    // Dispose before any attempt is a confirmed no-op and never creates an owner.
    expect(await owner.dispose()).toEqual({ closeConfirmed: true })
    expect(host.authorizations).toBe(0)
    await owner.start()
    owner.retire()
    expect(created[0]?.retires).toBe(1)
    expect(await owner.dispose()).toEqual({ closeConfirmed: true })
    expect(created[0]?.disposals).toBe(1)
  })

  it('maps a cleanup deadline and a generic start failure onto fixed codes', async () => {
    const { host: cleanupHost } = fakeHost({ startError: new Error('MCP OAuth cleanup did not settle') })
    const cleanupOwner = createOAuthOwner({ binding: bindingOf(cleanupHost), logger: testLogger(), onChanged: () => undefined })
    await expect(cleanupOwner.start()).rejects.toMatchObject({ code: 'oauth-cleanup', message: OAUTH_ACTION_MESSAGES['oauth-cleanup'] })

    const { host: failingHost } = fakeHost({ startError: new Error('registerFlow failed: DUPLICATE_FLOW') })
    const failingOwner = createOAuthOwner({ binding: bindingOf(failingHost), logger: testLogger(), onChanged: () => undefined })
    await expect(failingOwner.start()).rejects.toMatchObject({ code: 'oauth-failed' })

    const { host: cancelHost } = fakeHost({ cancelError: new Error('MCP OAuth cleanup failed') })
    const cancelOwner = createOAuthOwner({ binding: bindingOf(cancelHost), logger: testLogger(), onChanged: () => undefined })
    await expect(cancelOwner.cancel('attempt-1')).resolves.toBeUndefined() // no owner yet: no-op
    await cancelOwner.start()
    await expect(cancelOwner.cancel('attempt-1')).rejects.toMatchObject({ code: 'oauth-cleanup' })
  })

  it('reports a throwing dispose as an unconfirmed cleanup and a malformed key as oauth-failed', async () => {
    const { host } = fakeHost({ disposeError: new Error('boom') })
    const owner = createOAuthOwner({ binding: bindingOf(host), logger: testLogger(), onChanged: () => undefined })
    await owner.start()
    expect(await owner.dispose()).toMatchObject({ closeConfirmed: false })
    // A hand-edited document can carry a key the credentials seam refuses; the
    // owner must refuse it with a fixed code instead of throwing a raw TypeError.
    const valid = bindingOf(fakeHost().host)
    const brokenBinding: ResolvedOAuthBinding = {
      ...valid,
      config: { ...valid.config, oauth: { ...valid.config.oauth, credentialKey: 'Not/A/Key' } },
    }
    expect(() => createOAuthOwner({
      binding: brokenBinding,
      logger: testLogger(),
      onChanged: () => undefined,
    })).toThrowError(OAuthActionError)
  })

  it('refuses to create an owner when the upstream host lost its authorization verb', async () => {
    const brokenHost = {} as unknown as McpClientHostLike
    const owner = createOAuthOwner({
      binding: { ...bindingOf(fakeHost().host), host: brokenHost },
      logger: testLogger(),
      onChanged: () => undefined,
    })
    await expect(owner.start()).rejects.toMatchObject({ code: 'oauth-unavailable' })
    expect(translateOwnerFailure(new Error('cleanup exploded'))).toMatchObject({ code: 'oauth-cleanup' })
    expect(translateOwnerFailure(new OAuthActionError('oauth-busy'))).toMatchObject({ code: 'oauth-busy' })
  })
})

// ---------------------------------------------------------------------------
// Registry: refusals, staleness, sign-out ordering
// ---------------------------------------------------------------------------

/** Fake lifecycle port recording the calls and configurable outcomes. */
class FakeLifecycle implements OAuthLifecyclePort {
  readonly order: string[] = []
  readonly unmountResults: boolean[] = []
  fingerprintCalls = 0
  /** Fingerprint returned for every call; a function may return a different value over time. */
  fingerprintValue: string | undefined
  fingerprintSource: (() => string | undefined) | undefined
  wants = true
  /** Whether the signed-out row may still delete its grant (owner-budget channel). */
  recovery = true
  /** Deferred exclusive work (busy-latch tests). */
  gate: Promise<void> | undefined

  fingerprintFor = JSON.stringify(httpDef())

  fingerprintOnce(): string | undefined {
    this.fingerprintCalls += 1
    if (this.fingerprintSource !== undefined) return this.fingerprintSource()
    return this.fingerprintValue ?? this.fingerprintFor
  }

  exclusive<T>(serverName: string, work: () => Promise<T>): Promise<T> {
    void serverName
    this.order.push('exclusive')
    if (this.gate === undefined) return work()
    return this.gate.then(work)
  }

  fingerprint(serverName: string): string | undefined {
    if (serverName !== SERVER_NAME) return undefined
    return this.fingerprintOnce()
  }

  wantsInstance(): boolean {
    return this.wants
  }

  recoveryAllowed(): boolean {
    return this.recovery
  }

  async unmount(_serverName: string): Promise<boolean> {
    this.order.push('unmount')
    const next = this.unmountResults.shift()
    return next ?? true
  }

  mount(): void {
    this.order.push('mount')
  }
}

/** One registry harness: context, doc, binding and the recording fakes. */
interface RegistryHarness {
  ctx: Context
  registry: OAuthRegistry
  lifecycle: FakeLifecycle
  host: FakeHost
  created: FakeOwner[]
  def: StreamableHttpServerDef
  binding: ResolvedOAuthBinding
  setDef(def: StreamableHttpServerDef | undefined): void
  setBinding(binding: ResolvedOAuthBinding | undefined): void
  deleted: CredentialKey[]
  failDelete: boolean
}

/** Build a registry over fakes (services present unless `services` is false). */
function registryHarness(options: {
  services?: boolean
  def?: StreamableHttpServerDef
  binding?: boolean
  budget?: (serverName: string, seam: 'ownerDispose' | 'deleteRecord') => number
} = {}): RegistryHarness {
  const ctx = browserContext(options.services ?? true)
  const def = options.def ?? httpDef()
  const { host, created } = fakeHost()
  const oauthRow = def.transport === 'streamable-http' && def.oauth !== undefined
  const binding = oauthRow ? bindingOf(host, def as StreamableHttpServerDef) : undefined
  const lifecycle = new FakeLifecycle()
  let liveDef: ServerDef | undefined = def
  let liveBinding: ResolvedOAuthBinding | undefined = options.binding === false ? undefined : binding
  const deleted: CredentialKey[] = []
  const state = {
    failDelete: false,
  }
  const logger = testLogger()
  const registry = createOAuthRegistry({
    ctx,
    logger,
    credentials: {
      deleteRecord: async (key) => {
        deleted.push(key)
        if (state.failDelete) throw new Error('record deletion failed')
      },
    },
    getDoc: (): McpScopeDoc => ({ servers: liveDef === undefined ? [] : [liveDef], overrides: {} }),
    bindings: { get: () => liveBinding },
    lifecycle,
    ...(options.budget === undefined ? {} : { budget: options.budget }),
  })
  return {
    ctx,
    registry,
    lifecycle,
    host,
    created,
    def: binding === undefined ? httpDef() : def as StreamableHttpServerDef,
    binding: binding as ResolvedOAuthBinding,
    setDef: (next) => {
      liveDef = next
    },
    setBinding: (next) => {
      liveBinding = next
    },
    deleted,
    get failDelete() {
      return state.failDelete
    },
    set failDelete(value: boolean) {
      state.failDelete = value
    },
  }
}

describe('registry', () => {
  it('refuses authorize with oauth-not-configured / oauth-unavailable', async () => {
    const plain = registryHarness({ def: { serverName: SERVER_NAME, transport: 'streamable-http', url: 'http://127.0.0.1/mcp' } })
    await expect(plain.registry.authorize(SERVER_NAME)).rejects.toMatchObject({ code: 'oauth-not-configured' })
    await expect(plain.registry.authorize('absent')).rejects.toMatchObject({ code: 'oauth-not-configured' })

    const unbound = registryHarness({ binding: false })
    await expect(unbound.registry.authorize(SERVER_NAME)).rejects.toMatchObject({ code: 'oauth-unavailable' })

    const headless = registryHarness({ services: false })
    await expect(headless.registry.authorize(SERVER_NAME)).rejects.toMatchObject({ code: 'oauth-unavailable' })
    expect(headless.registry.available()).toBe(false)
  })

  it('caches one owner per binding and drops the view when the fingerprint changes', async () => {
    const harness = registryHarness()
    expect(harness.registry.attemptView(SERVER_NAME)).toBeUndefined()
    await harness.registry.authorize(SERVER_NAME)
    expect(harness.host.authorizations).toBe(1)
    expect(harness.registry.attemptView(SERVER_NAME)?.phase).toBe('starting')

    // Same fingerprint: the cached owner is reused, never a second host owner.
    await harness.registry.authorize(SERVER_NAME)
    expect(harness.host.authorizations).toBe(1)

    // A changed definition invalidates the cached view immediately.
    harness.setBinding({ ...harness.binding, fingerprint: 'changed' })
    expect(harness.registry.attemptView(SERVER_NAME)).toBeUndefined()
    await harness.registry.authorize(SERVER_NAME)
    expect(harness.host.authorizations).toBe(2)
    expect(harness.created[0]?.retires).toBe(1)
    expect(harness.created[0]?.disposals).toBe(1)

    // A vanished binding never serves the stale owner's view.
    harness.setBinding(undefined)
    expect(harness.registry.attemptView(SERVER_NAME)).toBeUndefined()
  })

  it('authorizes a globally disabled OAuth row (the document is the authority)', async () => {
    const harness = registryHarness()
    // The registry only reads the document row: the global off-switch gates the
    // instance mount (manager), never the explicit authorization.
    const def = harness.def
    harness.setDef(def)
    const view = await harness.registry.authorize(SERVER_NAME)
    expect(view.phase).toBe('starting')
    expect(harness.registry.attemptView(SERVER_NAME)?.phase).toBe('starting')
  })

  it('serializes sign-out and refuses authorize/cancel while it runs', async () => {
    const harness = registryHarness()
    await harness.registry.authorize(SERVER_NAME)
    const gate = deferred()
    harness.lifecycle.gate = gate.promise
    const signingOut = harness.registry.signOut(SERVER_NAME)
    // The sign-out is waiting inside the exclusive section (never inside a
    // second enqueue, which would deadlock the real per-server lane).
    expect(harness.registry.attemptView(SERVER_NAME)?.phase).toBe('starting')
    await expect(harness.registry.authorize(SERVER_NAME)).rejects.toMatchObject({ code: 'oauth-busy' })
    await expect(harness.registry.signOut(SERVER_NAME)).rejects.toMatchObject({ code: 'oauth-busy' })
    gate.resolve()
    await signingOut
    expect(harness.lifecycle.order).toContain('unmount')
  })

  it('signs out in the upstream order: retire → dispose → unmount → deleteRecord → mount', async () => {
    const harness = registryHarness()
    await harness.registry.authorize(SERVER_NAME)
    const owner = harness.created[0] as FakeOwner
    let retiredWhenUnmounted: boolean | undefined
    const originalUnmount = harness.lifecycle.unmount.bind(harness.lifecycle)
    harness.lifecycle.unmount = async (serverName: string) => {
      retiredWhenUnmounted = owner.retiredResult
      return await originalUnmount(serverName)
    }
    await harness.registry.signOut(SERVER_NAME)
    expect(retiredWhenUnmounted).toBe(true)
    expect(owner.disposals).toBe(1)
    expect(harness.lifecycle.order).toEqual(['exclusive', 'unmount', 'mount'])
    expect(harness.deleted).toEqual([SERVER_KEY])
    expect(harness.registry.attemptView(SERVER_NAME)).toBeUndefined()
  })

  it('keeps the grant and refuses the remount when owner cleanup is unconfirmed', async () => {
    const harness = registryHarness()
    // The owner is created with the default confirmed dispose; force the failure.
    await harness.registry.authorize(SERVER_NAME)
    const owner = harness.created[0] as FakeOwner
    owner.options.disposeResult = { closeConfirmed: false, cleanupError: 'MCP OAuth cleanup did not settle' }
    await expect(harness.registry.signOut(SERVER_NAME)).rejects.toMatchObject({ code: 'oauth-cleanup' })
    expect(harness.lifecycle.order).not.toContain('unmount')
    expect(harness.lifecycle.order).not.toContain('mount')
    expect(harness.deleted).toEqual([])
  })

  it('aborts sign-out when the definition changed before the deletion', async () => {
    const harness = registryHarness()
    await harness.registry.authorize(SERVER_NAME)
    let calls = 0
    harness.lifecycle.fingerprintSource = () => {
      calls += 1
      // First call is the snapshot; the next ones see a changed definition.
      return calls === 1 ? harness.lifecycle.fingerprintFor : 'changed'
    }
    await expect(harness.registry.signOut(SERVER_NAME)).rejects.toMatchObject({ code: 'oauth-failed' })
    expect(harness.lifecycle.order).not.toContain('unmount')
    expect(harness.deleted).toEqual([])
  })

  it('signs out a disabled/never-mounted row from the live document and remounts', async () => {
    const harness = registryHarness()
    // No authorize: no owner, no binding — sign-out still works from the doc.
    harness.setBinding(undefined)
    await harness.registry.signOut(SERVER_NAME)
    expect(harness.lifecycle.order).toEqual(['exclusive', 'unmount', 'mount'])
    expect(harness.deleted).toEqual([SERVER_KEY])
  })

  it('maps a deleteRecord failure to oauth-failed and still remounts', async () => {
    const harness = registryHarness()
    harness.failDelete = true
    await expect(harness.registry.signOut(SERVER_NAME)).rejects.toMatchObject({ code: 'oauth-failed' })
    expect(harness.lifecycle.order).toEqual(['exclusive', 'unmount', 'mount'])
    expect(harness.deleted).toEqual([SERVER_KEY])
  })

  it('keeps the grant when the instance unmount is unconfirmed', async () => {
    const harness = registryHarness()
    harness.lifecycle.unmountResults.push(false)
    await expect(harness.registry.signOut(SERVER_NAME)).rejects.toMatchObject({ code: 'oauth-cleanup' })
    expect(harness.deleted).toEqual([])
    expect(harness.lifecycle.order).not.toContain('mount')
  })

  it('disposes every cached owner on teardown', async () => {
    const harness = registryHarness()
    await harness.registry.authorize(SERVER_NAME)
    await harness.registry.disposeAll()
    expect(harness.created[0]?.retires).toBe(1)
    expect(harness.created[0]?.disposals).toBe(1)
    expect(harness.registry.attemptView(SERVER_NAME)).toBeUndefined()
  })

  it('coalesces concurrent owner disposals on ONE retirement (no second-owner window)', async () => {
    const harness = registryHarness()
    await harness.registry.authorize(SERVER_NAME)
    const owner = harness.created[0] as FakeOwner
    const gate = deferred()
    owner.options.disposeGate = gate.promise
    const first = harness.registry.disposeOwner(SERVER_NAME)
    const second = harness.registry.disposeOwner(SERVER_NAME)
    // The second caller joins the in-flight disposal instead of seeing the
    // already-deleted owners entry and answering "nothing to do".
    expect(second).toBe(first)
    gate.resolve()
    const [left, right] = await Promise.all([first, second])
    expect(left.result).toEqual({ closeConfirmed: true })
    expect(right).toEqual(left)
    expect(owner.disposals).toBe(1)
    await expect(left.quiescence).resolves.toBe(true)
  })

  it('reports the REAL quiescence of an unconfirmed owner replacement on authorize', async () => {
    const harness = registryHarness({ budget: () => 30 })
    await harness.registry.authorize(SERVER_NAME)
    const owner = harness.created[0] as FakeOwner
    const gate = deferred()
    owner.options.disposeGate = gate.promise
    harness.setBinding({ ...harness.binding, fingerprint: 'changed' })
    const failure = await harness.registry.authorize(SERVER_NAME).catch((error: unknown) => error) as OAuthActionError
    expect(failure).toMatchObject({ code: 'oauth-cleanup' })
    expect(failure.quiescence).toBeDefined()
    let settled = false
    void failure.quiescence?.then(() => { settled = true })
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(settled).toBe(false)
    gate.resolve()
    await expect(failure.quiescence).resolves.toBe(true)
  })

  it('keeps refusing a second owner after an unconfirmed disposal left the caches', async () => {
    const harness = registryHarness({ budget: () => 30 })
    await harness.registry.authorize(SERVER_NAME)
    const owner = harness.created[0] as FakeOwner
    const gate = deferred()
    owner.options.disposeGate = gate.promise
    harness.setBinding({ ...harness.binding, fingerprint: 'changed' })
    await expect(harness.registry.authorize(SERVER_NAME)).rejects.toMatchObject({ code: 'oauth-cleanup' })
    // `owners`/`disposals` are already empty; the remembered unconfirmed close
    // must still refuse the second owner (SF9).
    const second = await harness.registry.authorize(SERVER_NAME).catch((error: unknown) => error) as OAuthActionError
    expect(second).toMatchObject({ code: 'oauth-cleanup' })
    expect(second.quiescence).toBeDefined()
    expect(owner.disposals).toBe(1)
    expect(harness.host.authorizations).toBe(1)
    gate.resolve()
    await expect(second.quiescence).resolves.toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 0))
    // Proven silence clears the record: a fresh owner may start now.
    const view = await harness.registry.authorize(SERVER_NAME)
    expect(view.phase).toBe('starting')
    expect(harness.host.authorizations).toBe(2)
  })

  it('keeps the grant when the lifecycle recovery recheck closes the channel', async () => {
    const harness = registryHarness()
    harness.lifecycle.recovery = false
    await expect(harness.registry.signOut(SERVER_NAME)).rejects.toMatchObject({ code: 'oauth-cleanup' })
    expect(harness.deleted).toEqual([])
    expect(harness.lifecycle.order).toEqual(['exclusive', 'unmount'])
  })
})

// ---------------------------------------------------------------------------
// Manager integration: seat provisioning, status projection, probe, sign-out
// ---------------------------------------------------------------------------

/**
 * Per-test activation knobs this suite maps onto the SHARED fake seat
 * (`tests/support/fake-seat.ts`). T2: the suite keeps no second seat/host
 * double; only the owner double stays local (the registry's concern).
 */
interface BootSeatOptions {
  /** Initial instance status (default: waiting-authorization/missing). */
  status?: McpConnectionStatus
  /** Rejection reason of `instance.ready` (activation failure). */
  readyError?: unknown
  /** Probe outcome the manual test action observes. */
  probeResult?: McpProbeResult
  /** Options of every owner the seat host creates. */
  owner?: FakeOwnerOptions
  /** Cleanup result every instance reports on dispose (unconfirmed close tests). */
  disposeResult?: McpCloseResult
  /** Gate every fake instance's dispose awaits before answering (slow teardown). */
  disposeGate?: Promise<void>
  /** Gate every probe awaits before settling (off-lane latch timing). */
  probeGate?: Promise<void>
  /** A gated probe ignores its abort signal (drain window tests). */
  ignoreAbortProbe?: boolean
}

/** One booted manager harness. */
interface ManagerHarness {
  manager: ManagerHandle
  seats: FakeSeat[]
  owners: FakeOwner[]
  events: string[]
  deleted: CredentialKey[]
  credentials: { failDelete: boolean }
  setDoc(next: McpScopeDoc): void
  flush(): Promise<void>
  logger: { lines: string[] }
}

/** Boot a bridge manager over a fake seat factory and fake services. */
async function bootManager(options: {
  doc?: McpScopeDoc
  services?: boolean
  seat?: BootSeatOptions
  /** First seat creation throws once (the F1 failed-lazy-provisioning pin). */
  seatErrorOnce?: unknown
  /** Host seam budgets (owner/instance teardown fault injection). */
  budgets?: ManagerBudgets
} = {}): Promise<ManagerHarness> {
  const ctx = new Context()
  const logger = testLogger()
  const events: string[] = []
  const deleted: CredentialKey[] = []
  const credentialState = { failDelete: false }
  ctx.provide('credentials', {
    async resolve() { return undefined },
    async describe() { return { configured: false, writable: true } },
    async set() { throw new Error('not used') },
    async unset() {},
    async readRecord() { return undefined },
    async describeRecord() { return { configured: false, writable: true } },
    async listRecords() { return [] },
    async modifyRecord() { return undefined },
    async deleteRecord(key: CredentialKey) {
      if (credentialState.failDelete) throw new Error('record deletion failed')
      deleted.push(key)
      events.push('delete')
    },
  } as unknown as CredentialProvider)
  if (options.services ?? true) {
    ctx.provide('authorization', {})
    ctx.provide('webServer', { getOrigin: () => 'http://127.0.0.1:41888' })
  }
  let doc: McpScopeDoc = options.doc ?? { servers: [httpDef()], overrides: {} }
  const seats: FakeSeat[] = []
  const owners: FakeOwner[] = []
  let pendingSeatError = options.seatErrorOnce
  const applier: AgentApplier = {
    syncServerState() {},
    removeServer() {},
    admit() {
      return () => undefined
    },
    isApplied() {
      return false
    },
    reconcile() {},
    dispose() {},
  }
  const manager = createManager({
    ctx,
    logger,
    getDoc: () => doc,
    applier,
    ...(options.budgets === undefined ? {} : { budgets: options.budgets }),
    seatFactory: async (deps) => {
      // The F1 pin throws ONCE from the first lazy provisioning attempt.
      if (pendingSeatError !== undefined) {
        const error = pendingSeatError
        pendingSeatError = undefined
        throw error
      }
      const knobs = options.seat ?? {}
      // Every manager test drives the activation continuation through the fake's
      // immediate settlement: the instance settles ready with the given (or
      // default) status, so no test owns a ready deferred.
      const ownerOptions = knobs.owner ?? {
        startView: attemptView({ phase: 'waiting-browser', authorizationUrl: 'https://as.example/authorize?state=1' }),
      }
      const seat = new FakeSeat(
        deps.serverName,
        deps.epoch,
        {
          readyStatus: knobs.status ?? { state: 'waiting-authorization', reason: 'missing', lastError: '' },
          ...(knobs.readyError === undefined ? {} : { readyError: knobs.readyError }),
          ...(knobs.probeResult === undefined ? {} : { probeResult: knobs.probeResult }),
          ...(knobs.disposeResult === undefined ? {} : { disposeResult: knobs.disposeResult }),
          ...(knobs.disposeGate === undefined ? {} : { disposeGate: knobs.disposeGate }),
          ...(knobs.probeGate === undefined ? {} : { probeGate: knobs.probeGate }),
          ...(knobs.ignoreAbortProbe === undefined ? {} : { ignoreAbortProbe: knobs.ignoreAbortProbe }),
          events,
          authorization: () => {
            const owner = new FakeOwner(ownerOptions)
            owners.push(owner)
            return owner as unknown as McpOAuthAuthorization
          },
        },
        deps.onCaptureChanged,
      )
      seats.push(seat)
      return seat
    },
  })
  const flush = async (): Promise<void> => {
    for (let index = 0; index < 4; index += 1) {
      await new Promise((resolve) => {
        setTimeout(resolve, 0)
      })
    }
  }
  return {
    manager,
    seats,
    owners,
    events,
    deleted,
    credentials: {
      get failDelete() {
        return credentialState.failDelete
      },
      set failDelete(value: boolean) {
        credentialState.failDelete = value
      },
    },
    setDoc: (next) => {
      doc = next
    },
    flush,
    logger,
  }
}

describe('manager integration', () => {
  it('authorizes a globally disabled OAuth row lazily: no seat before the action, mount gated', async () => {
    const harness = await bootManager({
      doc: { servers: [httpDef()], overrides: {}, disabled: { [SERVER_NAME]: true } },
    })
    harness.manager.reconcile()
    await harness.flush()
    // H1: reconcile MUST NOT provision a seat + private host for a globally
    // disabled OAuth row (the old eager branch cost one child fiber + host per
    // row); the authorize action provisions it on demand.
    expect(harness.seats).toHaveLength(0)
    expect(harness.manager.runtimeStatus(SERVER_NAME).servers[0]?.phase).toBe('disabled')

    const result = await harness.manager.authorize(SERVER_NAME)
    expect(result.name).toBe(SERVER_NAME)
    expect(result.authorization?.phase).toBe('waiting-browser')
    expect(result.authorization?.authorizationUrl).toContain('https://as.example/authorize')
    // The action provisioned the seat lazily (and created its one owner)...
    expect(harness.seats.length).toBe(1)
    expect(harness.seats[0]?.host.authorizations).toBe(1)
    // ...and no instance was mounted.
    expect(harness.seats[0]?.mounts).toBe(0)
    const status = harness.manager.runtimeStatus(SERVER_NAME).servers[0]
    expect(status?.phase).toBe('disabled')
    expect(status?.authorization?.phase).toBe('waiting-browser')
    await harness.manager.dispose()
  })

  // F1 (Round A): a FAILED lazy provisioning used to poison rec.loadError, and
  // reconcile skips a never-mounted row that carries that marker — so a later
  // successful authorize + enable stayed failed{load} forever (only an explicit
  // connect recovered). The marker is now cleared by a successful provision.
  it('clears a FAILED lazy provisioning marker on a later success so enable mounts (F1)', async () => {
    const harness = await bootManager({
      doc: { servers: [httpDef()], overrides: {}, disabled: { [SERVER_NAME]: true } },
      seatErrorOnce: new Error('transient provisioning failure'),
    })
    harness.manager.reconcile()
    await harness.flush()
    expect(harness.seats).toHaveLength(0)

    // The first authorize fails while lazily provisioning: the record is left
    // with an activation-failure marker (hidden by the disabled phase).
    await expect(harness.manager.authorize(SERVER_NAME)).rejects.toMatchObject({ code: 'oauth-unavailable' })
    expect(harness.seats).toHaveLength(0)
    expect(harness.manager.runtimeStatus(SERVER_NAME).servers[0]?.phase).toBe('disabled')

    // A later SUCCESSFUL authorize must clear that marker: otherwise the record
    // stays failed{load} and reconcile skips it even when the row is enabled.
    const authorized = await harness.manager.authorize(SERVER_NAME)
    expect(authorized.authorization?.phase).toBe('waiting-browser')
    expect(harness.seats).toHaveLength(1)

    // Enabling the row now mounts the SAME lazily provisioned seat on reconcile:
    // no explicit connect, no false activation failure.
    harness.setDoc({ servers: [httpDef()], overrides: {} })
    harness.manager.reconcile()
    await harness.flush()
    const status = harness.manager.runtimeStatus(SERVER_NAME).servers[0]
    expect(status?.phase).toBe('waiting-authorization')
    expect(status?.error).toBeUndefined()
    expect(harness.seats).toHaveLength(1)
    expect(harness.seats[0]?.instances).toHaveLength(1)
    await harness.manager.dispose()
  })

  it('signs out a globally disabled OAuth row off the document, without provisioning a seat', async () => {
    const harness = await bootManager({
      doc: { servers: [httpDef()], overrides: {}, disabled: { [SERVER_NAME]: true } },
    })
    harness.manager.reconcile()
    await harness.flush()
    expect(harness.seats).toHaveLength(0)
    // Sign-out only reads the document and deletes the grant: it needs no seat,
    // host or instance for a row that was never authorized.
    await expect(harness.manager.signOut(SERVER_NAME)).resolves.toMatchObject({ name: SERVER_NAME })
    expect(harness.deleted).toEqual([SERVER_KEY])
    expect(harness.seats).toHaveLength(0)
    expect(harness.manager.runtimeStatus(SERVER_NAME).servers[0]?.phase).toBe('disabled')
    await harness.manager.dispose()
  })

  it('retires the OAuth owner and disposes the stale seat when a disabled OAuth row switches to stdio', async () => {
    const harness = await bootManager({
      doc: { servers: [httpDef()], overrides: {}, disabled: { [SERVER_NAME]: true } },
    })
    harness.manager.reconcile()
    await harness.flush()
    // No eager seat (H1); the explicit authorization below creates the one seat
    // a disabled row can legitimately hold.
    expect(harness.seats).toHaveLength(0)
    await harness.manager.authorize(SERVER_NAME)
    expect(harness.seats).toHaveLength(1)
    const seat = harness.seats[0]!
    const owner = harness.owners[0]
    expect(owner).toBeDefined()

    // The row becomes a disabled stdio definition (its OAuth block disappears):
    // H2 — the stale seat, private host and cached owner must not outlive it.
    harness.setDoc({
      servers: [{ serverName: SERVER_NAME, transport: 'stdio', command: 'node', args: [] }],
      overrides: {},
      disabled: { [SERVER_NAME]: true },
    })
    harness.manager.reconcile()
    await harness.flush()
    expect(seat.disposeSeatCalls).toBe(1)
    expect(owner?.disposals).toBe(1)
    // The reconcile never re-provisions while disabled...
    expect(harness.seats).toHaveLength(1)
    // ...and the row keeps its document-only disabled projection.
    const status = harness.manager.runtimeStatus(SERVER_NAME).servers[0]
    expect(status?.phase).toBe('disabled')
    expect(status?.authorization).toBeUndefined()
    await harness.manager.dispose()
  })

  it('maps waiting-authorization reasons and the attempt view, never upstream text', async () => {
    const harness = await bootManager({
      seat: {
        status: { state: 'waiting-authorization', reason: 'scope', lastError: 'upstream text SECRET-REASON' },
        owner: { startView: attemptView({ phase: 'failed', lastError: 'MCP OAuth authorization timed out: token=TOKEN-LEAK' }) },
      },
    })
    harness.manager.reconcile()
    await harness.flush()
    let status = harness.manager.runtimeStatus(SERVER_NAME).servers[0]
    expect(status?.phase).toBe('waiting-authorization')
    expect(status?.authReason).toBe('scope')
    expect(JSON.stringify(status)).not.toContain('SECRET-REASON')

    // An unknown/future reason is omitted rather than cast onto the wire union.
    const handle = harness.seats[0]?.instances[0]?.status
    handle?.update({ state: 'waiting-authorization', reason: 'future-reason' as never, lastError: 'upstream text' })
    status = harness.manager.runtimeStatus(SERVER_NAME).servers[0]
    expect(status?.phase).toBe('waiting-authorization')
    expect(status?.authReason).toBeUndefined()

    // A failed attempt carries the whitelisted failure enum only.
    const authorized = await harness.manager.authorize(SERVER_NAME)
    expect(authorized.authorization?.phase).toBe('failed')
    // The action result is typed with the frozen base view; the host projection
    // adds the fixed failure identity (shared/oauth.ts OAuthAttemptView).
    expect((authorized.authorization as OAuthAttemptView | undefined)?.failure).toBe('timeout')
    expect(JSON.stringify(authorized)).not.toContain('TOKEN-LEAK')
    expect(JSON.stringify(authorized)).not.toContain('timed out')
    await harness.manager.dispose()
  })

  it('classifies an OAuth probe failure as oauth-required', async () => {
    const harness = await bootManager({
      seat: {
        readyError: new Error('initial connection failed'),
        probeResult: {
          ok: false,
          stage: 'connect',
          message: 'MCP OAuth requires authorization: missing',
          durationMs: 1,
          closeConfirmed: true,
        },
      },
    })
    harness.manager.reconcile()
    await harness.flush()
    const result = await harness.manager.test(SERVER_NAME)
    expect(result).toMatchObject({ ok: false, stage: 'connect', code: 'oauth-required' })
    await harness.manager.dispose()
  })

  it('tests a disabled OAuth row without dropping its seat (attempt owner exempt)', async () => {
    const harness = await bootManager({
      doc: { servers: [httpDef()], overrides: {}, disabled: { [SERVER_NAME]: true } },
      seat: {
        probeResult: { ok: true, toolNames: ['add'], truncated: false, durationMs: 1, closeConfirmed: true },
      },
    })
    harness.manager.reconcile()
    await harness.flush()
    expect(harness.seats).toHaveLength(0)
    const probed = await harness.manager.test(SERVER_NAME)
    expect(probed.ok).toBe(true)
    // OAuth rows keep their seat: it owns a possible authorization attempt.
    expect(harness.seats[0]?.disposeSeatCalls).toBe(0)
    await harness.manager.dispose()
  })

  it('refuses test while an OAuth attempt is active', async () => {
    const harness = await bootManager()
    harness.manager.reconcile()
    await harness.flush()
    await harness.manager.authorize(SERVER_NAME)
    await expect(harness.manager.test(SERVER_NAME)).rejects.toMatchObject({ code: 'oauth-busy' })
    await harness.manager.dispose()
  })

  it('signs out in order, deletes the derived key and remounts', async () => {
    const harness = await bootManager()
    harness.manager.reconcile()
    await harness.flush()
    await harness.manager.authorize(SERVER_NAME)
    const owner = harness.owners[0]
    expect(owner).toBeDefined()

    await harness.manager.signOut(SERVER_NAME)
    expect(harness.events).toEqual(['mount', 'unmount', 'delete', 'mount'])
    expect(harness.deleted).toEqual([SERVER_KEY])
    // The sign-out pre-retires (abort a non-committing attempt) and the owner
    // dispose retires again; retire is idempotent upstream.
    expect(owner?.retires).toBeGreaterThanOrEqual(1)
    expect(owner?.disposals).toBe(1)
    // The remounted instance reads no grant and reports waiting-authorization
    // itself (the plugin synthesizes nothing); the stale attempt view is gone.
    const remounted = harness.manager.runtimeStatus(SERVER_NAME).servers[0]
    expect(remounted?.phase).toBe('waiting-authorization')
    expect(remounted?.authReason).toBe('missing')
    expect(remounted?.authorization).toBeUndefined()
    await harness.manager.dispose()
  })

  it('keeps the grant and retains failed{cleanup} when owner cleanup is unconfirmed', async () => {
    const harness = await bootManager({
      seat: {
        owner: {
          disposeResult: { closeConfirmed: false },
          startView: attemptView({ phase: 'waiting-browser', authorizationUrl: 'https://as.example/authorize?state=1' }),
        },
      },
    })
    harness.manager.reconcile()
    await harness.flush()
    await harness.manager.authorize(SERVER_NAME)
    await expect(harness.manager.signOut(SERVER_NAME)).rejects.toMatchObject({ code: 'cleanup' })
    expect(harness.deleted).toEqual([])
    expect(harness.events).toEqual(['mount'])
    const status = harness.manager.runtimeStatus(SERVER_NAME).servers[0]
    expect(status?.phase).toBe('failed')
    expect(status?.error?.code).toBe('cleanup')
    await harness.manager.dispose()
  })

  it('latches an unconfirmed owner replacement as owner-budget and remounts after quiescence', async () => {
    const harness = await bootManager({
      doc: { servers: [httpDef()], overrides: {}, disabled: { [SERVER_NAME]: true } },
      seat: { owner: { startView: attemptView({ phase: 'authorized' }) } },
      budgets: { oauthOwnerDisposeMs: 40, mountMs: 2_000, pluginDisposeMs: 500 },
    })
    harness.manager.reconcile()
    await harness.flush()
    await harness.manager.authorize(SERVER_NAME)
    const owner = harness.owners[0] as FakeOwner
    expect(owner).toBeDefined()
    // A fresh probe resolves the config of a CHANGED definition without dropping
    // the seat; the cached owner now belongs to a stale binding fingerprint.
    harness.setDoc({ servers: [{ ...httpDef(), url: 'http://127.0.0.1:2/mcp' }], overrides: {}, disabled: { [SERVER_NAME]: true } })
    await harness.manager.test(SERVER_NAME, { fresh: true })
    const gate = deferred()
    owner.options.disposeGate = gate.promise
    // The replacement teardown overruns: the latch must carry the owner-budget
    // cause and the REAL quiescence (not a synthetic terminal false).
    await expect(harness.manager.authorize(SERVER_NAME)).rejects.toMatchObject({ code: 'cleanup' })
    expect(harness.logger.lines.some((line) => line.includes('cause=owner-budget'))).toBe(true)
    // M6: an OWNER-budget latch is the explicit sign-out recovery channel: the
    // grant is deleted even while the abandoned owner disposal is still unproven
    // (the latch and the blocked remount remain).
    await expect(harness.manager.signOut(SERVER_NAME)).resolves.toMatchObject({ name: SERVER_NAME })
    expect(harness.deleted).toEqual([SERVER_KEY])
    expect(harness.manager.runtimeStatus(SERVER_NAME).servers[0]?.phase).toBe('disabled')
    // Held quiescence: a changed definition must not mount yet.
    harness.setDoc({ servers: [{ ...httpDef(), url: 'http://127.0.0.1:3/mcp' }], overrides: {} })
    harness.manager.reconcile()
    await harness.flush()
    const latched = harness.manager.runtimeStatus(SERVER_NAME).servers[0]
    expect(latched?.phase).toBe('failed')
    expect(latched?.error?.code).toBe('cleanup')
    expect(harness.seats).toHaveLength(1)
    gate.resolve()
    await waitFor(() => harness.seats, (seats) => seats.length >= 2, 'the quiescent changed-definition mount')
    expect(harness.manager.runtimeStatus(SERVER_NAME).servers[0]?.error).toBeUndefined()
    await harness.manager.dispose()
  }, 15_000)

  it('keeps the grant when the latch is NOT an owner-budget cause (409 cleanup)', async () => {
    const harness = await bootManager({
      seat: { disposeResult: { closeConfirmed: false, cleanupError: 'close hung' } },
    })
    harness.manager.reconcile()
    await harness.flush()
    await expect(harness.manager.restart(SERVER_NAME)).resolves.toMatchObject({ name: SERVER_NAME })
    expect(harness.manager.runtimeStatus(SERVER_NAME).servers[0]?.error?.code).toBe('cleanup')
    const mountsBefore = harness.seats[0]?.instances.length ?? 0
    // SF8/M6: the quarantine bypass is ONLY the owner-budget recovery channel;
    // an instance/upstream-unconfirmed latch keeps the grant and answers 409.
    await expect(harness.manager.signOut(SERVER_NAME)).rejects.toMatchObject({ code: 'cleanup' })
    expect(harness.deleted).toEqual([])
    expect(harness.seats[0]?.instances.length).toBe(mountsBefore)
    expect(harness.manager.runtimeStatus(SERVER_NAME).servers[0]?.error?.code).toBe('cleanup')
    await harness.manager.dispose()
  }, 15_000)

  it('preserves the real teardown-budget quiescence when sign-out meets a slow instance close', async () => {
    const gate = deferred()
    const harness = await bootManager({
      seat: {
        status: { state: 'connected', toolCount: 0, connectedAt: 1 },
        disposeGate: gate.promise,
      },
      budgets: { teardownMs: 40, pluginDisposeMs: 500 },
    })
    harness.manager.reconcile()
    await harness.flush()
    await waitFor(() => harness.seats, (seats) => seats.length === 1, 'the first seat')
    // The sign-out unmount overruns its teardown budget. The manager's catch
    // must NOT merge a synthetic upstream-unconfirmed/resolved(false) close over
    // the teardown-budget entry the unmount already recorded with REAL quiescence.
    await expect(harness.manager.signOut(SERVER_NAME)).rejects.toMatchObject({ code: 'cleanup' })
    expect(harness.deleted).toEqual([])
    expect(harness.logger.lines.some((line) => line.includes('cause=teardown-budget'))).toBe(true)
    // M6: the now-latched non-owner cause keeps the grant on a retry (409 cleanup).
    await expect(harness.manager.signOut(SERVER_NAME)).rejects.toMatchObject({ code: 'cleanup' })
    expect(harness.deleted).toEqual([])
    // A late confirmation + a changed definition still release the budget latch.
    gate.resolve()
    harness.setDoc({ servers: [{ ...httpDef(), url: 'http://127.0.0.1:2/mcp' }], overrides: {} })
    harness.manager.reconcile()
    await waitFor(() => harness.seats, (seats) => seats.length >= 2, 'the released remount')
    expect(harness.manager.runtimeStatus(SERVER_NAME).servers[0]?.error).toBeUndefined()
    await harness.manager.dispose()
  }, 15_000)

  it('returns the additive stale code for a sign-out queued while the definition changes (SF8)', async () => {
    const gate = deferred()
    const harness = await bootManager({
      seat: {
        status: { state: 'connected', toolCount: 0, connectedAt: 1 },
        disposeGate: gate.promise,
      },
      budgets: { teardownMs: 5_000, pluginDisposeMs: 500 },
    })
    harness.manager.reconcile()
    await harness.flush()
    await waitFor(() => harness.seats, (seats) => seats.length === 1, 'the first seat')
    // Hold the lane with a slow restart teardown, then queue the sign-out.
    const restarting = harness.manager.restart(SERVER_NAME)
    await waitFor(
      () => harness.seats[0]?.instance?.disposeCalls,
      (calls) => (calls ?? 0) >= 1,
      'restart teardown',
    )
    const signOut = harness.manager.runAction({ action: 'sign-out', server: SERVER_NAME, actionId: 'sign-stale' })
    harness.setDoc({ servers: [{ ...httpDef(), url: 'http://127.0.0.1:2/mcp' }], overrides: {} })
    gate.resolve()
    await expect(restarting).resolves.toMatchObject({ name: SERVER_NAME })
    // The registry must preserve the lane's structured stale code, not launder it
    // into oauth-failed/500.
    await expect(signOut).rejects.toMatchObject({ code: 'stale' })
    expect(harness.deleted).toEqual([])
    await harness.manager.dispose()
  }, 15_000)

  it('answers the fixed cleanup 409 when an off-lane latch appears before deleteRecord', async () => {
    const ownerGate = deferred()
    const probeGate = deferred()
    const harness = await bootManager({
      doc: { servers: [httpDef()], overrides: {}, disabled: { [SERVER_NAME]: true } },
      seat: {
        owner: { startView: attemptView({ phase: 'authorized' }) },
        probeGate: probeGate.promise,
        ignoreAbortProbe: true,
        probeResult: { ok: true, toolNames: [], truncated: false, durationMs: 1, closeConfirmed: false },
      },
      budgets: { oauthOwnerDisposeMs: 40, probeDrainMs: 500, mountMs: 2_000, pluginDisposeMs: 1_000 },
    })
    harness.manager.reconcile()
    await harness.flush()
    await harness.manager.authorize(SERVER_NAME)
    const owner = harness.owners[0] as FakeOwner
    const seat = harness.seats[0]!
    // An off-lane probe is in flight BEFORE the latch exists (a latched row is
    // refused by cleanupGuard). It also resolves the changed config.
    harness.setDoc({ servers: [{ ...httpDef(), url: 'http://127.0.0.1:2/mcp' }], overrides: {}, disabled: { [SERVER_NAME]: true } })
    const probing = harness.manager.test(SERVER_NAME, { fresh: true })
    await waitFor(() => seat.probeCalls.length, (calls) => calls >= 1, 'the in-flight probe')
    // Turn the cached owner into a settled-unconfirmed disposal: owner-budget latch.
    owner.options.disposeGate = ownerGate.promise
    await expect(harness.manager.authorize(SERVER_NAME)).rejects.toMatchObject({ code: 'cleanup' })
    // Sign-out starts under the owner-budget latch; resolving the probe unconfirmed
    // DURING the exclusive job records a non-owner latch before the pre-delete
    // recheck, so the manager answers the fixed cleanup 409 and keeps the grant.
    const signOut = harness.manager.signOut(SERVER_NAME)
    await new Promise((resolve) => setTimeout(resolve, 60)) // sign-out is draining the probe
    probeGate.resolve()
    await probing.catch(() => undefined)
    await expect(signOut).rejects.toMatchObject({ code: 'cleanup' })
    expect(harness.deleted).toEqual([])
    ownerGate.resolve()
    await harness.manager.dispose()
  }, 15_000)

  it('preserves the fixed timeout code for a queued sign-out (504, not oauth-failed)', async () => {
    const gate = deferred()
    const harness = await bootManager({
      seat: { status: { state: 'connected', toolCount: 0, connectedAt: 1 }, disposeGate: gate.promise },
      budgets: { teardownMs: 5_000, queueDeadlineMs: 40, pluginDisposeMs: 500 },
    })
    harness.manager.reconcile()
    await harness.flush()
    await waitFor(() => harness.seats, (seats) => seats.length === 1, 'the first seat')
    const blocker = harness.manager.restart(SERVER_NAME)
    await waitFor(
      () => harness.seats[0]?.instance?.disposeCalls,
      (calls) => (calls ?? 0) >= 1,
      'restart teardown',
    )
    const signOut = harness.manager.signOut(SERVER_NAME)
    await new Promise((resolve) => setTimeout(resolve, 120)) // the queue deadline abandons it
    gate.resolve()
    await expect(blocker).resolves.toMatchObject({ name: SERVER_NAME })
    await expect(signOut).rejects.toMatchObject({ code: 'timeout' })
    expect(harness.deleted).toEqual([])
    await harness.manager.dispose()
  }, 15_000)

  it('refuses a probe/test on a duplicate credential key before opening a seat', async () => {
    const key = String(SERVER_KEY)
    const subject = httpDef({ credentialKey: key })
    const twin: StreamableHttpServerDef = {
      ...httpDef({ credentialKey: key }),
      serverName: 'oauth-twin',
      url: 'http://127.0.0.1:2/mcp',
    }
    const harness = await bootManager({ doc: { servers: [subject, twin], overrides: {} } })
    harness.manager.reconcile()
    await harness.flush()
    await expect(harness.manager.test(SERVER_NAME)).rejects.toMatchObject({ code: 'config' })
    expect(harness.seats).toHaveLength(0)
    await harness.manager.dispose()
  })

  it('treats an explicit key equal to another row derived key as a duplicate', async () => {
    const derived = String(deriveCredentialKey('oauth-twin'))
    const subject = httpDef({ credentialKey: derived })
    const twin: StreamableHttpServerDef = {
      ...httpDef(),
      serverName: 'oauth-twin',
      url: 'http://127.0.0.1:2/mcp',
    }
    const harness = await bootManager({ doc: { servers: [subject, twin], overrides: {} } })
    harness.manager.reconcile()
    await harness.flush()
    const status = harness.manager.runtimeStatus(SERVER_NAME).servers[0]
    expect(status?.phase).toBe('failed')
    expect(status?.error?.code).toBe('config')
    expect(harness.seats).toHaveLength(0)
    await expect(harness.manager.test(SERVER_NAME)).rejects.toMatchObject({ code: 'config' })
    await harness.manager.dispose()
  })

  it('revokes a mounted generation when another row starts sharing its credential key', async () => {
    const key = String(SERVER_KEY)
    const subject = httpDef({ credentialKey: key })
    const harness = await bootManager({
      doc: { servers: [subject], overrides: {} },
      seat: { status: { state: 'connected', toolCount: 0, connectedAt: 1 } },
    })
    harness.manager.reconcile()
    await harness.flush()
    const seat = harness.seats[0]
    expect(seat?.instances).toHaveLength(1)
    const twin: StreamableHttpServerDef = {
      ...httpDef({ credentialKey: key }),
      serverName: 'oauth-twin',
      url: 'http://127.0.0.1:2/mcp',
    }
    harness.setDoc({ servers: [subject, twin], overrides: {} })
    harness.manager.reconcile()
    await waitFor(
      () => harness.manager.runtimeStatus(SERVER_NAME).servers[0],
      (row) => row.error?.code === 'config',
      'the config projection after the mounted recheck',
    )
    expect(seat?.instance?.disposed).toBe(true)
    expect(harness.manager.runtimeStatus(SERVER_NAME).servers[0]?.phase).toBe('failed')
    await harness.manager.dispose()
  }, 15_000)

  it('refuses a queued sign-out when a non-owner latch appears while it waits (M6)', async () => {
    const gate = deferred()
    const harness = await bootManager({
      seat: { status: { state: 'connected', toolCount: 0, connectedAt: 1 }, disposeGate: gate.promise },
      budgets: { teardownMs: 40, pluginDisposeMs: 500 },
    })
    harness.manager.reconcile()
    await harness.flush()
    await waitFor(() => harness.seats, (seats) => seats.length === 1, 'the seat')
    const restarting = harness.manager.restart(SERVER_NAME)
    await waitFor(
      () => harness.seats[0]?.instance?.disposeCalls,
      (calls) => (calls ?? 0) >= 1,
      'restart teardown',
    )
    // The request-time gate is still clean: the sign-out queues behind restart.
    const signOut = harness.manager.signOut(SERVER_NAME)
    await expect(restarting).resolves.toMatchObject({ name: SERVER_NAME })
    expect(harness.logger.lines.some((line) => line.includes('cause=teardown-budget'))).toBe(true)
    // The execution-time recheck closes the bypass: fixed 409 and the grant stays.
    await expect(signOut).rejects.toMatchObject({ code: 'cleanup' })
    expect(harness.deleted).toEqual([])
    gate.resolve()
    await harness.manager.dispose()
  }, 15_000)

  it('reuses the cached seat disposal so a sign-out cannot claim a clean close', async () => {
    const gate = deferred()
    const harness = await bootManager({
      seat: { readyError: new Error('activation boom'), disposeGate: gate.promise },
      budgets: { teardownMs: 300, pluginDisposeMs: 600 },
    })
    harness.manager.reconcile()
    await harness.flush()
    await waitFor(
      () => harness.manager.runtimeStatus(SERVER_NAME).servers[0],
      (row) => row.phase === 'failed',
      'the activation failure',
    )
    // rec.instance is already undefined; only the seat's cached pending disposal
    // remains. Answering disposeServerInstance(undefined)=clean would delete the grant.
    await expect(harness.manager.signOut(SERVER_NAME)).rejects.toMatchObject({ code: 'cleanup' })
    expect(harness.deleted).toEqual([])
    // The budget latch is now visible: the retry answers the fixed 409.
    await expect(harness.manager.signOut(SERVER_NAME)).rejects.toMatchObject({ code: 'cleanup' })
    expect(harness.deleted).toEqual([])
    gate.resolve()
    await harness.manager.dispose()
  }, 15_000)

  it('keeps the grant under a MIXED owner-budget + teardown/seat-budget latch (M6)', async () => {
    const instanceGate = deferred()
    const ownerGate = deferred()
    const harness = await bootManager({
      seat: {
        status: { state: 'connected', toolCount: 0, connectedAt: 1 },
        disposeGate: instanceGate.promise,
        owner: { startView: attemptView({ phase: 'authorized' }) },
      },
      budgets: { teardownMs: 40, oauthOwnerDisposeMs: 40, seatDisposeMs: 40, pluginDisposeMs: 600 },
    })
    harness.manager.reconcile()
    await harness.flush()
    await waitFor(() => harness.seats, (seats) => seats.length === 1, 'the seat')
    await harness.manager.authorize(SERVER_NAME)
    const owner = harness.owners[0] as FakeOwner
    owner.options.disposeGate = ownerGate.promise
    // Removal tears down the instance (budget) AND the seat's owner (budget):
    // the merged latch must NOT be treated as owner-only.
    harness.setDoc({ servers: [], overrides: {} })
    harness.manager.reconcile()
    await waitFor(
      () => harness.manager.runtimeStatus().servers.find((row) => row.name === SERVER_NAME)?.error?.code,
      (code) => code === 'cleanup',
      'the mixed orphan latch',
    )
    harness.setDoc({ servers: [httpDef()], overrides: {} })
    await expect(harness.manager.signOut(SERVER_NAME)).rejects.toMatchObject({ code: 'cleanup' })
    expect(harness.deleted).toEqual([])
    instanceGate.resolve()
    ownerGate.resolve()
    await harness.manager.dispose()
  }, 20_000)

  it('maps a foreign-namespace oauth.credentialKey to config on every OAuth action', async () => {
    const foreign = httpDef({ credentialKey: 'mcp-client/other-plugin' })
    const harness = await bootManager({
      doc: { servers: [foreign], overrides: {}, disabled: { [SERVER_NAME]: true } },
    })
    harness.manager.reconcile()
    await harness.flush()
    const expectConfig = (call: Promise<unknown>): Promise<void> =>
      expect(call).rejects.toMatchObject({ code: 'config', message: expect.stringContaining('must match') })
    await expectConfig(harness.manager.authorize(SERVER_NAME))
    await expectConfig(harness.manager.signOut(SERVER_NAME))
    await expectConfig(harness.manager.cancelAuthorization(SERVER_NAME, 'attempt-1'))
    await harness.manager.dispose()
  })

  it('fails closed on a duplicate oauth.credentialKey at mount and authorize', async () => {
    const key = String(SERVER_KEY)
    const subject = httpDef({ credentialKey: key })
    const twin: StreamableHttpServerDef = {
      ...httpDef({ credentialKey: key }),
      serverName: 'oauth-twin',
      url: 'http://127.0.0.1:2/mcp',
    }
    const harness = await bootManager({ doc: { servers: [subject, twin], overrides: {} } })
    harness.manager.reconcile()
    await harness.flush()
    const status = harness.manager.runtimeStatus(SERVER_NAME).servers[0]
    expect(status?.phase).toBe('failed')
    expect(status?.error?.code).toBe('config')
    // Fail-closed: the host never opens a seat/connection for the shared key.
    expect(harness.seats).toHaveLength(0)
    await expect(harness.manager.authorize(SERVER_NAME)).rejects.toMatchObject({ code: 'config' })
    await harness.manager.dispose()
  })

  it('rejects authorize/cancel/sign-out for unknown and non-OAuth servers', async () => {
    const plain: ServerDef = { serverName: SERVER_NAME, transport: 'streamable-http', url: 'http://127.0.0.1:1/mcp', headers: [] }
    const harness = await bootManager({ doc: { servers: [plain], overrides: {} } })
    harness.manager.reconcile()
    await expect(harness.manager.authorize('absent')).rejects.toMatchObject({ code: 'not-found' })
    await expect(harness.manager.authorize(SERVER_NAME)).rejects.toMatchObject({ code: 'oauth-not-configured' })
    await expect(harness.manager.cancelAuthorization(SERVER_NAME, 'attempt-1')).rejects.toMatchObject({ code: 'oauth-not-configured' })
    await expect(harness.manager.signOut(SERVER_NAME)).rejects.toMatchObject({ code: 'oauth-not-configured' })
    await harness.manager.dispose()
  })

  it('answers oauth-unavailable when the browser services are absent (headless)', async () => {
    const harness = await bootManager({ services: false })
    harness.manager.reconcile()
    await expect(harness.manager.authorize(SERVER_NAME)).rejects.toMatchObject({ code: 'oauth-unavailable' })
    await harness.manager.dispose()
  })

  it('does not lazily provision a disabled OAuth seat when the browser services are absent', async () => {
    const harness = await bootManager({
      services: false,
      doc: { servers: [httpDef()], overrides: {}, disabled: { [SERVER_NAME]: true } },
    })
    harness.manager.reconcile()
    await harness.flush()
    await expect(harness.manager.authorize(SERVER_NAME)).rejects.toMatchObject({ code: 'oauth-unavailable' })
    // The fixed unavailable code short-circuits BEFORE the lazy seat creation.
    expect(harness.seats).toHaveLength(0)
    await harness.manager.dispose()
  })

  it('treats a stale cancel id as a successful no-op', async () => {
    const harness = await bootManager()
    harness.manager.reconcile()
    await harness.flush()
    await harness.manager.authorize(SERVER_NAME)
    await expect(harness.manager.cancelAuthorization(SERVER_NAME, 'stale-attempt')).resolves.toMatchObject({ name: SERVER_NAME })
    expect(harness.owners[0]?.cancels).toEqual(['stale-attempt'])
    await harness.manager.dispose()
  })
})

// ---------------------------------------------------------------------------
// Routes: real actions, fixed statuses, no id echo
// ---------------------------------------------------------------------------

/** One registered route dispatch function. */
interface RouteDispatcher {
  path: string
  methods: string[]
  fetch(request: Request): Promise<Response>
}

/** Register the runtime routes over a fake manager and capture the dispatchers. */
function routeManager(partial: Partial<ManagerHandle>): ManagerHandle {
  const base = partial as ManagerHandle
  const requireMethod = (name: string): never => { throw new RuntimeActionError('internal', name + ' is not wired') }
  const runAction: ManagerHandle['runAction'] = async (request) => {
    switch (request.action) {
      case 'authorize':
        return base.authorize === undefined ? requireMethod('authorize') : base.authorize(request.server)
      case 'cancel-authorization': {
        if (base.cancelAuthorization === undefined) return requireMethod('cancelAuthorization')
        if (request.attemptId === undefined) throw new RuntimeActionError('bad-request', 'attemptId is required')
        return base.cancelAuthorization(request.server, request.attemptId)
      }
      case 'sign-out':
        return base.signOut === undefined ? requireMethod('signOut') : base.signOut(request.server)
      default:
        return requireMethod(request.action)
    }
  }
  return { ...base, runAction }
}

async function routeHarness(manager: Partial<ManagerHandle>): Promise<{ dispatch(path: string, body: unknown): Promise<Response>; dispatchers: RouteDispatcher[] }> {
  const ctx = new Context()
  const dispatchers: RouteDispatcher[] = []
  ctx.provide('connection', {
    fetch: {
      register(spec: RouteDispatcher): () => void {
        dispatchers.push(spec)
        return () => undefined
      },
    },
  })
  registerMcpScopeRoutes(ctx, routeManager(manager))
  await waitFor(() => (dispatchers.length === 3 ? dispatchers : undefined), () => true, 'three route dispatchers')
  return {
    dispatchers,
    async dispatch(path, body) {
      const spec = dispatchers.find((entry) => entry.path === path)
      if (spec === undefined) throw new Error('no dispatcher for ' + path)
      return await spec.fetch(new Request('http://host' + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }))
    },
  }
}

describe('routes', () => {
  it('accepts authorize/sign-out and validates the cancel-authorization id', async () => {
    const calls: string[] = []
    const manager: Partial<ManagerHandle> = {
      authorize: async (serverName) => {
        calls.push('authorize:' + serverName)
        return { name: serverName, phase: 'waiting-authorization', authorization: { id: 'attempt-1', phase: 'waiting-browser', authorizationUrl: 'https://as.example/a' } }
      },
      cancelAuthorization: async (serverName, id) => {
        calls.push('cancel:' + serverName + ':' + id)
        return { name: serverName, phase: 'waiting-authorization' }
      },
      signOut: async (serverName) => {
        calls.push('signOut:' + serverName)
        return { name: serverName, phase: 'connecting' }
      },
      runtimeStatus: () => ({ v: 1, at: 0, servers: [] }) as RuntimeStatusView,
      toolList: () => undefined,
    }
    const harness = await routeHarness(manager)
    const authorized = await harness.dispatch(MCP_SCOPE_ACTION_PATH, { action: 'authorize', server: SERVER_NAME })
    expect(authorized.status).toBe(200)
    expect(authorized.headers.get('cache-control')).toBe('no-store')
    const authorizedBody = await authorized.json() as { ok: boolean; value: { authorization?: RuntimeAuthorizationView } }
    expect(authorizedBody.ok).toBe(true)
    expect(authorizedBody.value.authorization).toMatchObject({ id: 'attempt-1', phase: 'waiting-browser' })

    const cancelled = await harness.dispatch(MCP_SCOPE_ACTION_PATH, { action: 'cancel-authorization', server: SERVER_NAME, attemptId: 'attempt-1' })
    expect(cancelled.status).toBe(200)
    const signedOut = await harness.dispatch(MCP_SCOPE_ACTION_PATH, { action: 'sign-out', server: SERVER_NAME })
    expect(signedOut.status).toBe(200)
    expect(calls).toEqual(['authorize:' + SERVER_NAME, 'cancel:' + SERVER_NAME + ':attempt-1', 'signOut:' + SERVER_NAME])

    // Missing / malformed ids are 400 and the submitted id is never echoed back.
    const missing = await harness.dispatch(MCP_SCOPE_ACTION_PATH, { action: 'cancel-authorization', server: SERVER_NAME })
    expect(missing.status).toBe(400)
    const malformed = await harness.dispatch(MCP_SCOPE_ACTION_PATH, { action: 'cancel-authorization', server: SERVER_NAME, attemptId: 'secret-id with space' })
    expect(malformed.status).toBe(400)
    expect(JSON.stringify(await malformed.json())).not.toContain('secret-id')
    const tooLong = await harness.dispatch(MCP_SCOPE_ACTION_PATH, { action: 'cancel-authorization', server: SERVER_NAME, attemptId: 'x'.repeat(65) })
    expect(tooLong.status).toBe(400)
  })

  it('maps OAuth business failures onto 409/500 without leaking upstream text', async () => {
    const unavailable: Partial<ManagerHandle> = {
      authorize: async () => {
        throw new RuntimeActionError('oauth-unavailable', OAUTH_ACTION_MESSAGES['oauth-unavailable'])
      },
      runtimeStatus: () => ({ v: 1, at: 0, servers: [] }) as RuntimeStatusView,
      toolList: () => undefined,
    }
    const harness = await routeHarness(unavailable)
    const busy = await harness.dispatch(MCP_SCOPE_ACTION_PATH, { action: 'authorize', server: SERVER_NAME })
    expect(busy.status).toBe(409)
    expect(await busy.json()).toMatchObject({ ok: false, error: { code: 'oauth-unavailable' } })

    const failed = await routeHarness({
      signOut: async () => {
        throw new RuntimeActionError('oauth-failed', 'authorization failed')
      },
      runtimeStatus: () => ({ v: 1, at: 0, servers: [] }) as RuntimeStatusView,
      toolList: () => undefined,
    })
    const response = await failed.dispatch(MCP_SCOPE_ACTION_PATH, { action: 'sign-out', server: SERVER_NAME })
    expect(response.status).toBe(500)
    expect(await response.json()).toMatchObject({ ok: false, error: { code: 'oauth-failed' } })

    const cleanup = await routeHarness({
      signOut: async () => {
        throw new RuntimeActionError('oauth-cleanup', 'the authorization attempt could not be cleaned up')
      },
      runtimeStatus: () => ({ v: 1, at: 0, servers: [] }) as RuntimeStatusView,
      toolList: () => undefined,
    })
    expect((await cleanup.dispatch(MCP_SCOPE_ACTION_PATH, { action: 'sign-out', server: SERVER_NAME })).status).toBe(500)
  })
})
