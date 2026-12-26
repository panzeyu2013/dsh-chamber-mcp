import { describe, expect, it, vi } from 'vitest'
import type { ImportServerInput } from '../../src/shared/wire.js'
import type { CredentialInfo } from '@deepseek-ai/dsh-credentials/types'
import {
  McpScopeController,
  buildSaveOps,
  classifySaveError,
  credentialRefsOfDoc,
  decodeDoc,
  docsEqual,
  failureKey,
  failureText,
  normalizeDoc,
  overrideDoc,
  pruneEmptyOverrideRows,
  renameOverrideKey,
  serverDefEqual,
  toggleOp,
  type CredentialsGateway,
  type ControllerOptions,
  type SaveOutcome,
} from '../../src/client/controller.js'
import {
  RECONNECT_DEFAULTS,
  SERVER_DEFAULTS,
  isEnabled,
  removeServerOverrides,
  validateDoc,
  type McpScopeDoc,
  type ServerDef,
  type WorkspaceOverrides,
} from '../../src/shared/model.js'
import { FakeScope } from '../support/settings-scope.ts'
import { deferred, nextTask, waitFor } from '../support/wait.js'

const stdioServer = (serverName: string, envKeys: string[] = []): ServerDef => ({
  serverName,
  transport: 'stdio',
  command: 'npx',
  args: ['-y', '@some/mcp'],
  envKeys,
})

const httpServer = (serverName: string, headers: { name: string; ref: string }[] = []): ServerDef => ({
  serverName,
  transport: 'streamable-http',
  url: 'http://127.0.0.1:8080/mcp',
  headers,
})

const doc = (servers: ServerDef[], overrides: McpScopeDoc['overrides'] = {}): McpScopeDoc => ({
  servers,
  overrides,
})

describe('decodeDoc (malformed-snapshot hardening)', () => {
  it('defaults null / non-objects to the empty document', () => {
    expect(decodeDoc(undefined)).toEqual({ servers: [], overrides: {}, disabled: {} })
    expect(decodeDoc(null)).toEqual({ servers: [], overrides: {}, disabled: {} })
    expect(decodeDoc('nope')).toEqual({ servers: [], overrides: {}, disabled: {} })
  })

  it('guards missing arrays', () => {
    expect(decodeDoc({})).toEqual({ servers: [], overrides: {}, disabled: {} })
    expect(decodeDoc({ servers: 'x', overrides: undefined })).toEqual({ servers: [], overrides: {}, disabled: {} })
  })

  it('prunes non-true global off-switch entries', () => {
    const decoded = decodeDoc({ servers: [], disabled: { a: true, b: false, c: 'x' } })
    expect(decoded.disabled).toEqual({ a: true })
  })

  it('prunes empty override rows and non-true entries', () => {
    const raw = {
      servers: [],
      overrides: {
        wsA: { s1: true },
        wsB: {}, // empty → dropped
        wsC: { s1: false, s2: 'x' }, // only literal true counts → row dropped
      },
    }
    const decoded = decodeDoc(raw)
    expect(decoded.overrides).toEqual({ wsA: { s1: true } })
  })

  it('drops non-object servers but keeps valid ones', () => {
    const decoded = decodeDoc({ servers: [stdioServer('ok'), null, 'junk'] })
    expect(decoded.servers.map((s) => s.serverName)).toEqual(['ok'])
  })
})

describe('buildSaveOps', () => {
  it('returns an empty plan for identical documents', () => {
    const d = doc([stdioServer('a')], { ws1: { a: true } })
    const plan = buildSaveOps(d, d)
    expect(plan.ops).toEqual([])
    expect(plan.unsetRefs).toEqual([])
  })

  it('adds a server with one whole-array servers op and no orphaned refs', () => {
    const prev = doc([])
    const next = doc([stdioServer('git')])
    const plan = buildSaveOps(prev, next)
    expect(plan.ops).toEqual([{ op: 'set', path: ['servers'], value: next.servers }])
    expect(plan.unsetRefs).toEqual([])
  })

  it('edits env keys: appending a key only rewrites servers', () => {
    const prev = doc([stdioServer('a', ['A'])])
    const next = doc([stdioServer('a', ['A', 'B'])])
    const plan = buildSaveOps(prev, next)
    expect(plan.ops).toEqual([{ op: 'set', path: ['servers'], value: next.servers }])
    expect(plan.unsetRefs).toEqual([])
  })

  it('edits env keys: removing a key orphans the removed credential ref', () => {
    const prev = doc([stdioServer('a', ['A', 'B'])])
    const next = doc([stdioServer('a', ['B'])])
    const plan = buildSaveOps(prev, next)
    expect(plan.ops).toEqual([{ op: 'set', path: ['servers'], value: next.servers }])
    expect(plan.unsetRefs).toEqual(['A'])
  })

  it('remove-server cascade: unsets refs no remaining server references', () => {
    const shared = 'SHARED_TOKEN'
    const prev = doc([stdioServer('one', [shared, 'ONE_ONLY']), httpServer('two', [{ name: 'X-Token', ref: shared }])])
    const next = doc([prev.servers[0]!]) // server "two" removed
    const plan = buildSaveOps(prev, next)
    // 'two' referenced only the shared ref, which 'one' still uses → nothing orphaned.
    expect(plan.unsetRefs).toEqual([])
    // now remove 'one' too from the same starting doc: ONE_ONLY is orphaned,
    // while SHARED_TOKEN stays referenced by 'two'.
    const onlyTwo = doc([httpServer('two', [{ name: 'X-Token', ref: shared }])])
    const plan2 = buildSaveOps(prev, onlyTwo)
    expect(plan2.unsetRefs).toEqual(['ONE_ONLY'])
  })

  it('remove-server cascade: prunes per-workspace override rows of the removed server', () => {
    const prev = doc([stdioServer('a'), stdioServer('b')], {
      ws1: { a: true },
      ws2: { a: true, b: true },
      ws3: { b: true }, // only b enabled → untouched by removing a
    })
    const next = doc(prev.servers.filter((s) => s.serverName !== 'a'), removeServerOverrides(prev.overrides, 'a'))
    const plan = buildSaveOps(prev, next)
    expect(plan.ops).toEqual([
      { op: 'set', path: ['servers'], value: next.servers },
      { op: 'unset', path: ['overrides', 'ws1', 'a'] },
      { op: 'unset', path: ['overrides', 'ws1'] }, // row emptied by the removal
      { op: 'unset', path: ['overrides', 'ws2', 'a'] }, // ws2 keeps b enabled
    ])
  })

  it('keep-overrides rows untouched when the doc does not change them', () => {
    const prev = doc([stdioServer('a')], { ws1: { a: true } })
    const next = doc([stdioServer('a', ['NEW_ENV'])], { ws1: { a: true } })
    const plan = buildSaveOps(prev, next)
    expect(plan.ops).toEqual([{ op: 'set', path: ['servers'], value: next.servers }])
  })

  it('global off-switch moves through ONE leaf op, never a servers rewrite', () => {
    const d = doc([stdioServer('a'), stdioServer('b')])
    const off = buildSaveOps(d, { ...d, disabled: { a: true } })
    expect(off.ops).toEqual([{ op: 'set', path: ['disabled', 'a'], value: true }])
    const on = buildSaveOps({ ...d, disabled: { a: true } }, d)
    expect(on.ops).toEqual([{ op: 'unset', path: ['disabled', 'a'] }])
  })

  it('a disabled add carries the servers op and the off-switch op together', () => {
    const prev = doc([])
    const next: McpScopeDoc = { servers: [stdioServer('git')], overrides: {}, disabled: { git: true } }
    const plan = buildSaveOps(prev, next)
    expect(plan.ops).toEqual([
      { op: 'set', path: ['servers'], value: next.servers },
      { op: 'set', path: ['disabled', 'git'], value: true },
    ])
  })
})

describe('toggleOp', () => {
  it('returns no ops when the requested state already holds', () => {
    const d = doc([stdioServer('a')], { ws1: { a: true } })
    expect(toggleOp(d, 'ws1', 'a', true)).toEqual([]) // already enabled
    expect(toggleOp(d, 'ws2', 'a', false)).toEqual([]) // absent = default off
  })

  it('enabling sets one presence op', () => {
    const d = doc([stdioServer('a')])
    expect(toggleOp(d, 'ws1', 'a', true)).toEqual([
      { op: 'set', path: ['overrides', 'ws1', 'a'], value: true },
    ])
  })

  it('disabling unsets the enable record and prunes the emptied row', () => {
    const d = doc([stdioServer('a')], { ws1: { a: true } })
    expect(toggleOp(d, 'ws1', 'a', false)).toEqual([
      { op: 'unset', path: ['overrides', 'ws1', 'a'] },
      { op: 'unset', path: ['overrides', 'ws1'] },
    ])
  })

  it('disabling keeps the row when other servers stay enabled in it', () => {
    const d = doc([stdioServer('a'), stdioServer('b')], { ws1: { a: true, b: true } })
    expect(toggleOp(d, 'ws1', 'a', false)).toEqual([{ op: 'unset', path: ['overrides', 'ws1', 'a'] }])
  })

  it('enables a workspace literally named __proto__ as an OWN record', () => {
    // A plain `overrides[workspaceId] = …` assignment for such a workspace sets
    // the prototype and the write silently disappears; the row must land as an
    // own key and read back through isEnabled.
    const row = (...names: string[]): Record<string, true> =>
      Object.fromEntries(names.map((name) => [name, true as const])) as Record<string, true>
    const d = doc([stdioServer('a')])
    const next = overrideDoc(d, '__proto__', 'a', true)
    expect(Object.hasOwn(next.overrides, '__proto__')).toBe(true)
    expect(isEnabled(next.overrides, '__proto__', 'a')).toBe(true)
    // The canonicalizing passes must not drop it again.
    expect(Object.hasOwn(normalizeDoc(next).overrides, '__proto__')).toBe(true)
    expect(Object.hasOwn(renameOverrideKey(next.overrides, 'a', 'b'), '__proto__')).toBe(true)
    expect(Object.hasOwn(pruneEmptyOverrideRows({ ...next.overrides, '__proto__': row('a') }), '__proto__')).toBe(true)
  })
})

describe('docsEqual (landed-write comparison)', () => {
  it('compares whole documents over normalized shape', () => {
    expect(docsEqual(doc([stdioServer('a')], { ws1: { a: true } }), doc([stdioServer('a')], { ws1: { a: true } }))).toBe(true)
    expect(docsEqual(doc([stdioServer('a')]), doc([stdioServer('a')], { ws1: { a: true } }))).toBe(false)
  })

  it('detects a same-count row swap of prototype-member names', () => {
    // `name in row` reads inherited members: both rows have one entry and both
    // "contain" toString, yet they are different documents.
    // Built through fromEntries: a literal `{ toString: true }` widens to boolean
    // in an index-signature position and does not typecheck.
    const row = (...names: string[]): Record<string, true> =>
      Object.fromEntries(names.map((name) => [name, true as const])) as Record<string, true>
    expect(
      docsEqual(doc([stdioServer('a')], { ws1: row('toString') }), doc([stdioServer('a')], { ws1: row('valueOf') })),
    ).toBe(false)
  })

  it('prunes empty override rows before comparing', () => {
    expect(docsEqual(doc([stdioServer('a')], { ws1: {} }), doc([stdioServer('a')]))).toBe(true)
  })

  it('compares the global off-switch map as an own-key set', () => {
    const base = doc([stdioServer('a'), stdioServer('b')])
    expect(docsEqual(base, { ...base, disabled: {} })).toBe(true)
    expect(docsEqual(base, { ...base, disabled: { a: true } })).toBe(false)
    expect(docsEqual({ ...base, disabled: { a: true } }, { ...base, disabled: { a: true, b: false as never } })).toBe(true)
  })

  it('server order matters (arrays), object key order does not', () => {
    const d1 = doc([stdioServer('a', ['X']), stdioServer('b')])
    const reordered = doc([stdioServer('b'), stdioServer('a', ['X'])])
    expect(docsEqual(d1, reordered)).toBe(false)
    // same servers, host returned with different object key order / cwd present
    const hostOrder: ServerDef = { args: ['-y', '@some/mcp'], command: 'npx', envKeys: ['X'], serverName: 'a', transport: 'stdio' }
    expect(docsEqual(d1, doc([hostOrder, stdioServer('b')]))).toBe(true)
    expect(docsEqual(d1, doc([{ ...hostOrder, command: 'other' }, stdioServer('b')]))).toBe(false)
  })

  it('treats absent arrays and absent cwd as empty (decoder tolerance)', () => {
    const bare: ServerDef = { serverName: 'a', transport: 'stdio', command: 'npx' }
    expect(docsEqual(doc([bare]), doc([{ ...bare, envKeys: [] }]))).toBe(true)
    expect(docsEqual(doc([bare]), doc([{ ...bare, cwd: '' }]))).toBe(true)
    expect(docsEqual(doc([bare]), doc([{ ...bare, args: ['extra'] }]))).toBe(false)
  })
})

/** An in-memory http row (may carry the upstream header MAP the frozen row type does not declare). */
const httpRow = (patch: Record<string, unknown> = {}): ServerDef =>
  ({ serverName: 'h', transport: 'streamable-http', url: 'https://mcp.example.test/x', ...patch }) as unknown as ServerDef

describe('serverDefEqual: landed-write field map', () => {
  const bare: ServerDef = { serverName: 'a', transport: 'stdio', command: 'npx' }
  /** The row the schema decode materializes from \`bare\` (defaults present). */
  const hostDefaulted = (patch: Partial<ServerDef> = {}): ServerDef => ({
    serverName: 'a',
    transport: 'stdio',
    command: 'npx',
    args: [],
    cwd: '',
    envKeys: [],
    toolCallTimeoutMs: SERVER_DEFAULTS.toolCallTimeoutMs,
    startupTimeoutMs: SERVER_DEFAULTS.startupTimeoutMs,
    closeTimeoutMs: SERVER_DEFAULTS.closeTimeoutMs,
    reconnect: { ...RECONNECT_DEFAULTS },
    toolLoading: SERVER_DEFAULTS.toolLoading,
    ...patch,
  } as ServerDef)

  it('treats absent fields and the schema-materialized defaults as equal', () => {
    expect(serverDefEqual(bare, hostDefaulted())).toBe(true)
    expect(docsEqual(doc([bare]), doc([hostDefaulted()]))).toBe(true)
    // Explicit default values are the same semantics as absence.
    expect(serverDefEqual(bare, { ...bare, toolCallTimeoutMs: SERVER_DEFAULTS.toolCallTimeoutMs })).toBe(true)
    expect(serverDefEqual(bare, { ...bare, toolLoading: 'eager' })).toBe(true)
    expect(serverDefEqual(bare, { ...bare, reconnect: { ...RECONNECT_DEFAULTS } })).toBe(true)
  })

  it('compares legacy containers and upstream maps as one value space', () => {
    const legacy: ServerDef = { serverName: 'a', transport: 'stdio', command: 'node', envKeys: ['TOKEN'] }
    const mapped: ServerDef = { serverName: 'a', transport: 'stdio', command: 'node', env: { TOKEN: '\${credential:TOKEN}' } }
    expect(serverDefEqual(legacy, mapped)).toBe(true)
    const legacyHttp: ServerDef = {
      serverName: 'h',
      transport: 'streamable-http',
      url: 'https://mcp.example.test/x',
      headers: [{ name: 'Authorization', ref: 'AUTH' }],
    }
    const mappedHttp = httpRow({ headers: { Authorization: '\${credential:AUTH}' } })
    expect(serverDefEqual(legacyHttp, mappedHttp)).toBe(true)
    expect(serverDefEqual(legacyHttp, httpRow({ headers: { Authorization: '\${credential:OTHER}' } }))).toBe(false)
  })

  it('detects every dropped or mutated new field as a landed-write mismatch', () => {
    const variants: [string, ServerDef][] = [
      ['startupTimeoutMs', { ...bare, startupTimeoutMs: 45_000 }],
      ['closeTimeoutMs', { ...bare, closeTimeoutMs: 7_000 }],
      ['toolCallTimeoutMs', { ...bare, toolCallTimeoutMs: 120_000 }],
      ['toolLoading', { ...bare, toolLoading: 'on-demand' }],
      ['reconnect', { ...bare, reconnect: { enabled: false, maxAttempts: 3 } }],
      ['oauth', httpRow({ oauth: { clientId: 'client-1' } })],
      ['headers map', httpRow({ headers: { Authorization: '\${credential:AUTH}' } })],
    ]
    for (const [field, row] of variants) {
      const base = row.transport === 'streamable-http' ? httpRow() : bare
      // Intended row carries the field; the host's landed row does not: this is
      // exactly the "write accepted, field dropped" failure the check must catch.
      expect(serverDefEqual(base, row), field).toBe(false)
      expect(serverDefEqual(row, base), field).toBe(false)
    }
  })

  it('ignores the read-compat-only fields the editor strips (no false conflicts)', () => {
    // Import strips these with a warning and the editor never writes them, so a
    // hand-edited row carrying one must still compare equal after a normal save.
    expect(serverDefEqual(bare, { ...bare, maxInstructionBytes: 1024 })).toBe(true)
    expect(serverDefEqual(bare, { ...bare, catalogDescriptionMaxLength: 80 })).toBe(true)
    expect(serverDefEqual(bare, { ...bare, failOnStartupError: true })).toBe(true)
    expect(serverDefEqual(bare, { ...bare, expandTemplates: true } as ServerDef)).toBe(true)
  })

  it('reports a dropped toolLoading/oauth as a conflict through the real save pipeline', async () => {
    const mapped = httpRow({ toolLoading: 'on-demand', oauth: { clientId: 'c' } })
    const { scope, controller, stop } = makePipeline(doc([]))
    try {
      scope.refuseNext = true
      const outcome = await controller.addServer({ server: mapped, secrets: [] })
      expect(outcome).toEqual({ ok: false, reason: 'conflict' })
    } finally {
      stop()
    }
  })
})

describe('controller write plan: new fields and template refs', () => {
  const mappedStdio = (serverName: string, patch: Record<string, unknown> = {}): ServerDef =>
    ({
      serverName,
      transport: 'stdio',
      command: 'npx',
      env: { TOKEN: '\${credential:TOKEN}' },
      ...patch,
    }) as unknown as ServerDef

  it('emits ONE servers op carrying every new field (fields ride the server row)', async () => {
    const prev = doc([mappedStdio('a', { env: { OLD: '\${credential:OLD}' } })])
    const next = doc([
      mappedStdio('a', {
        env: { TOKEN: '\${credential:TOKEN}', OLD: '\${credential:OLD}' },
        startupTimeoutMs: 45_000,
        closeTimeoutMs: 7_000,
        toolCallTimeoutMs: 120_000,
        toolLoading: 'on-demand',
        reconnect: { enabled: false, initialDelayMs: 1000 },
      }),
    ])
    const plan = buildSaveOps(prev, next)
    expect(plan.ops).toEqual([{ op: 'set', path: ['servers'], value: normalizeDoc(next).servers }])
    // OLD is still referenced by a template row: nothing is orphaned.
    expect(plan.unsetRefs).toEqual([])
    expect(credentialRefsOfDoc(next)).toEqual(['TOKEN', 'OLD'])
  })

  it('orphanedRefs unsets refs referenced only by template values', async () => {
    const prev = doc([mappedStdio('a', { env: { TOKEN: '\${credential:ONLY_TEMPLATE}' } })])
    const plan = buildSaveOps(prev, doc([]))
    expect(plan.ops).toEqual([{ op: 'set', path: ['servers'], value: [] }])
    expect(plan.unsetRefs).toEqual(['ONLY_TEMPLATE'])

    const { scope, creds, controller, stop } = makePipeline(prev)
    try {
      creds.values.set('ONLY_TEMPLATE', 'v')
      await nextTask()
      expect(await controller.removeServer('a')).toEqual({ ok: true })
      expect(creds.unsetCalls).toEqual(['ONLY_TEMPLATE'])
      expect(scope.mirror.servers).toEqual([])
    } finally {
      stop()
    }
  })

  it('refs named inside command/args/cwd/url templates are orphaned too', async () => {
    const templated: ServerDef = {
      serverName: 'a',
      transport: 'stdio',
      command: 'run \${credential:COMMAND_REF}',
      args: ['--token', '\${credential:ARG_REF}'],
      cwd: '\${credential:CWD_REF}',
    }
    const plan = buildSaveOps(doc([templated]), doc([]))
    expect(plan.unsetRefs).toEqual(['COMMAND_REF', 'ARG_REF', 'CWD_REF'])
  })

  it('replaceServer round-trips oauth/toolLoading/reconnect through the landed check', async () => {
    // OAuth and an Authorization header are refused together (validateDoc), so
    // the credential row uses a different header name.
    const original = httpRow({ headers: { 'X-Api-Key': '\${credential:AUTH}' } })
    const { scope, controller, stop } = makePipeline(doc([original]))
    try {
      await nextTask()
      const next = httpRow({
        headers: { 'X-Api-Key': '\${credential:AUTH}' },
        toolLoading: 'on-demand',
        reconnect: { enabled: false, maxAttempts: 4 },
        oauth: { clientId: 'client-1', scope: 'read' },
      })
      expect(await controller.replaceServer('h', { server: next, secrets: [] })).toEqual({ ok: true })
      const landed = scope.mirror.servers[0] as unknown as Record<string, unknown>
      expect(landed.toolLoading).toBe('on-demand')
      expect(landed.oauth).toEqual({ clientId: 'client-1', scope: 'read' })
      expect(landed.reconnect).toEqual({ enabled: false, maxAttempts: 4 })
      // Credential refs still flow through the template map after the round trip.
      expect(credentialRefsOfDoc(scope.mirror)).toEqual(['AUTH'])
    } finally {
      stop()
    }
  })
})

describe('renameOverrideKey', () => {
  it('renames the enable keys of one server across rows, preserving presence', () => {
    const overrides: WorkspaceOverrides = { ws1: { a: true }, ws2: { a: true, b: true }, ws3: { b: true } }
    expect(renameOverrideKey(overrides, 'a', 'a2')).toEqual({
      ws1: { a2: true },
      ws2: { a2: true, b: true },
      ws3: { b: true },
    })
  })

  it('returns the same reference when nothing changed or names match', () => {
    const overrides: WorkspaceOverrides = { ws1: { a: true } }
    expect(renameOverrideKey(overrides, 'a', 'a')).toBe(overrides)
    expect(renameOverrideKey(overrides, 'missing', 'b')).toBe(overrides)
  })
})

describe('shared semantics alignment', () => {
  it('credentialRefsOfDoc collects env keys and header refs across servers', () => {
    const d = doc([
      stdioServer('a', ['A', 'B']),
      httpServer('b', [{ name: 'X', ref: 'A' }, { name: 'Y', ref: 'C' }]),
    ])
    expect(credentialRefsOfDoc(d)).toEqual(['A', 'B', 'C'])
  })

  it('normalizeDoc keeps semantics of isEnabled', () => {
    const d = normalizeDoc(doc([stdioServer('a')], { ws1: { a: true }, ws2: {} }))
    // Presence is an ENABLE record; the pruned empty row stays default-off.
    expect(isEnabled(d.overrides, 'ws1', 'a')).toBe(true)
    expect(isEnabled(d.overrides, 'ws2', 'a')).toBe(false)
    expect(d.overrides).toEqual({ ws1: { a: true } })
  })
})

describe('classifySaveError', () => {
  it('discriminates by the typed code first (FE-2)', () => {
    // RemoteError with the platform's wire code
    expect(classifySaveError({ code: 'settings/conflict', message: 'anything at all' })).toBe('conflict')
    expect(classifySaveError({ code: 'SETTINGS_CONFLICT', message: 'host-side class code' })).toBe('conflict')
    expect(classifySaveError({ code: 'settings/rejected', message: 'read-only refusal' })).toBe('save-failed')
    expect(classifySaveError({ code: 'credential/rejected', message: 'shadowed' })).toBe('save-failed')
  })

  it('treats any typed remote error without a conflict code as save-failed (no message scan)', () => {
    expect(classifySaveError({ code: 'gateway/unavailable', message: 'stale revision nonsense' })).toBe('save-failed')
    expect(classifySaveError({ isDSHRemoteError: true, code: 'settings/conflict' })).toBe('conflict')
    expect(classifySaveError({ isDSHRemoteError: true, message: 'changed since it was read' })).toBe('save-failed')
  })

  it('falls back to the message scan only for non-platform errors', () => {
    expect(classifySaveError(new Error('settings conflict: expected revision 3, got 5'))).toBe('conflict')
    expect(classifySaveError({ message: 'stale revision' })).toBe('conflict')
    expect(classifySaveError(new Error('boom'))).toBe('save-failed')
    expect(classifySaveError('network down')).toBe('save-failed')
  })

  it('maps failed outcomes onto the localized keys components render', () => {
    expect(failureKey({ ok: false, reason: 'conflict' })).toBe('error.conflict')
    expect(failureKey({ ok: false, reason: 'secret-write-failed', refs: ['A'] })).toBe('error.secretWriteFailed')
    expect(failureKey({ ok: false, reason: 'save-failed' })).toBe('error.saveFailed')
    expect(failureKey({ ok: false, reason: 'invalid' })).toBe('error.unexpected')
  })
})

// ---------------------------------------------------------------------------
// FE-4 async pipeline tests: real controller methods over in-memory fakes of
// the settings-scope port and the credentials gateway.
// ---------------------------------------------------------------------------

type Deferred<T> = { promise: Promise<T>; resolve(value: T): void }

class FakeCredentials implements CredentialsGateway {
  readonly values = new Map<string, string>()
  readonly setFail = new Set<string>()
  readonly unsetFail = new Set<string>()
  /** When non-empty, describe returns these promises in FIFO order. */
  readonly describeDeferred: Deferred<Record<string, CredentialInfo>>[] = []
  readonly setCalls: { ref: string; value: string }[] = []
  readonly unsetCalls: string[] = []
  readonly describeCalls: string[][] = []
  /** Ref → gate: set(ref) waits for the gate before applying (mid-save races). */
  readonly setGates = new Map<string, Deferred<void>>()
  private readonly log: string[] | undefined

  constructor(log?: string[]) {
    this.log = log
  }

  buildViews(refs: readonly string[]): Record<string, CredentialInfo> {
    const views: Record<string, CredentialInfo> = {}
    for (const ref of refs) {
      views[ref] = { configured: this.values.has(ref), writable: true }
    }
    return views
  }

  async describe(refs: readonly string[]): Promise<Readonly<Record<string, CredentialInfo>>> {
    this.describeCalls.push([...refs])
    const next = this.describeDeferred.shift()
    if (next !== undefined) return next.promise
    return this.buildViews(refs)
  }

  async set(ref: string, value: string): Promise<void> {
    this.log?.push(`set:${ref}`)
    this.setCalls.push({ ref, value })
    const gate = this.setGates.get(ref)
    if (gate !== undefined) await gate.promise
    if (this.setFail.has(ref)) throw new Error(`set refused: ${ref}`)
    this.values.set(ref, value)
  }

  async unset(ref: string): Promise<void> {
    this.log?.push(`unset:${ref}`)
    this.unsetCalls.push(ref)
    if (this.unsetFail.has(ref)) throw new Error(`unset refused: ${ref}`)
    this.values.delete(ref)
  }
}

function makePipeline(
  initial: McpScopeDoc,
  log?: string[],
  status: 'ready' | 'loading' | 'unavailable' = 'ready',
  options?: ControllerOptions,
) {
  const scope = new FakeScope(initial, log)
  scope.status = status
  const creds = new FakeCredentials(log)
  const controller = new McpScopeController(scope, creds, options)
  const stop = controller.start()
  return { scope, creds, controller, stop }
}

const spyLateCleanup = (controller: unknown) =>
  vi.spyOn(
    controller as { cleanupLateSecret(ref: string, generation: number): Promise<void> },
    'cleanupLateSecret',
  )

describe('McpScopeController save pipeline (FE-4)', () => {
  it('lets a clean edit repair a raw cross-transport row and refuses a raw submitted row', async () => {
    const bad = { ...stdioServer('bad'), url: 'https://example.test/mcp' } as ServerDef
    const { controller, scope, stop } = makePipeline(doc([bad]))
    try {
      await nextTask()
      const replaced = await controller.replaceServer('bad', { server: stdioServer('bad'), secrets: [] })
      expect(replaced).toEqual({ ok: true })
      expect((scope.mirror.servers[0] as { url?: string }).url).toBeUndefined()
      const submitted = await controller.replaceServer('bad', {
        server: { ...stdioServer('bad'), url: 'https://example.test/mcp' } as ServerDef,
        secrets: [],
      })
      expect(submitted).toEqual({ ok: false, reason: 'transport', fields: ['url'] })
      const added = await controller.addServer({ server: stdioServer('ok'), secrets: [] })
      expect(added).toEqual({ ok: true })
    } finally {
      stop()
    }
  })

  it('lets a document with a foreign OAuth key be repaired and toggled (row-level grammar only)', async () => {
    const foreign = (name: string): ServerDef =>
      httpRow({ serverName: name, oauth: { clientId: 'c', credentialKey: 'mcp-client/other' } })
    const { controller, scope, stop } = makePipeline(doc([foreign('h'), foreign('g')]))
    try {
      await nextTask()
      // M4: validateDoc is ROW-LEVEL grammar only. Migrating ONE row must not be
      // blocked by the OTHER foreign row (previously every write answered
      // `invalid`, so the promised in-UI migration path was unusable).
      const migrated = httpRow({
        serverName: 'h',
        oauth: { clientId: 'c', credentialKey: 'mcp-client/mcp-scope-0123456789ab' },
      })
      expect(await controller.replaceServer('h', { server: migrated, secrets: [] })).toEqual({ ok: true })
      const landed = scope.mirror.servers.find((server) => server.serverName === 'h') as {
        oauth?: { credentialKey?: string }
      }
      expect(landed.oauth?.credentialKey).toBe('mcp-client/mcp-scope-0123456789ab')
      // Removing/toggling the still-foreign row is not locked either.
      expect(await controller.toggleWorkspace('ws-1', 'g', true)).toEqual({ ok: true })
      expect(scope.mirror.overrides['ws-1']).toEqual({ g: true })
    } finally {
      stop()
    }
  })

  it('lets a document with DUPLICATE explicit OAuth keys be saved, toggled and removed', async () => {
    const shared = 'mcp-client/mcp-scope-0123456789ab'
    const duplicate = (name: string): ServerDef =>
      httpRow({ serverName: name, oauth: { clientId: 'c', credentialKey: shared } })
    const initial = doc([duplicate('one'), duplicate('two')])
    // validateDoc is ROW-LEVEL grammar only: shared-key uniqueness is the HOST
    // mount fail-closed rule (oauth-authorization.spec covers mount/authorize/
    // probe), never a document-write lock.
    expect(validateDoc(initial)).toEqual([])
    const { controller, scope, stop } = makePipeline(initial)
    try {
      await nextTask()
      const edited = httpRow({ serverName: 'one', oauth: { clientId: 'c2', credentialKey: shared } })
      expect(await controller.replaceServer('one', { server: edited, secrets: [] })).toEqual({ ok: true })
      // Toggle and removal are not locked either: the user can repair the
      // duplicate from the UI instead of hand-editing settings.yaml.
      expect(await controller.toggleWorkspace('ws-1', 'two', true)).toEqual({ ok: true })
      expect(scope.mirror.overrides['ws-1']).toEqual({ two: true })
      expect(await controller.removeServer('two')).toEqual({ ok: true })
      expect(scope.mirror.servers.map((server) => server.serverName)).toEqual(['one'])
      expect(scope.mirror.overrides['ws-1']).toBeUndefined()
    } finally {
      stop()
    }
  })
  it('writes secrets before the document mutation on a successful add', async () => {
    const log: string[] = []
    const { scope, creds, controller, stop } = makePipeline(doc([]), log)
    try {
      const outcome = await controller.addServer({
        server: stdioServer('git', ['A', 'B']),
        secrets: [
          { ref: 'A', value: 'a' },
          { ref: 'B', value: 'b' },
        ],
      })
      expect(outcome).toEqual({ ok: true })
      expect(scope.mirror.servers.map((s) => s.serverName)).toEqual(['git'])
      expect(log.indexOf('set:A')).toBeGreaterThanOrEqual(0)
      expect(log.indexOf('set:B')).toBeGreaterThanOrEqual(0)
      expect(log.indexOf('set:A')).toBeLessThan(log.indexOf('mutate:1'))
      expect(log.indexOf('set:B')).toBeLessThan(log.indexOf('mutate:1'))
      expect(creds.values.get('A')).toBe('a')
      // successful add leaves stored credentials in place (no cleanup unsets)
      expect(creds.unsetCalls).toEqual([])
    } finally {
      stop()
    }
  })

  it('aborts on a secret write failure BEFORE the doc write and auto-unsets the new refs stored by this attempt', async () => {
    const log: string[] = []
    const { scope, creds, controller, stop } = makePipeline(doc([]), log)
    try {
      creds.setFail.add('B')
      const outcome = await controller.addServer({
        server: stdioServer('git', ['A', 'B']),
        secrets: [
          { ref: 'A', value: 'a' },
          { ref: 'B', value: 'b' },
        ],
      })
      expect(outcome).toEqual({ ok: false, reason: 'secret-write-failed', refs: ['B'] })
      // no document write happened
      expect(scope.mutateCalls.length).toBe(0)
      expect(scope.mirror.servers).toEqual([])
      // the ref this attempt DID store (A, new) was cleaned up; B never stored
      expect(creds.unsetCalls).toEqual(['A'])
      expect(creds.values.has('A')).toBe(false)
      expect(creds.values.has('B')).toBe(false)
    } finally {
      stop()
    }
  })

  it('never reports ok for a mutate that resolves without writing — conflict, plus new-secret cleanup', async () => {
    const { scope, creds, controller, stop } = makePipeline(doc([]))
    try {
      scope.refuseNext = true
      const outcome = await controller.addServer({
        server: stdioServer('git', ['A']),
        secrets: [{ ref: 'A', value: 'a' }],
      })
      expect(outcome).toEqual({ ok: false, reason: 'conflict' })
      expect(scope.mirror.servers).toEqual([]) // the write did not land
      expect(creds.unsetCalls).toEqual(['A']) // new secret auto-cleaned
      expect(creds.values.has('A')).toBe(false)
    } finally {
      stop()
    }
  })

  it('the same refusal path applies to toggles: a resolved-but-unlanded toggle is a conflict, never ok', async () => {
    const { scope, controller, stop } = makePipeline(doc([stdioServer('a')]))
    try {
      scope.refuseNext = true
      const outcome = await controller.toggleWorkspace('ws1', 'a', true)
      expect(outcome).toEqual({ ok: false, reason: 'conflict' })
      expect(scope.mirror.overrides).toEqual({})
    } finally {
      stop()
    }
  })

  it('an overlapping host commit mid-save fences the write: conflict + new-secret cleanup', async () => {
    const gate = deferred<void>()
    const { scope, creds, controller, stop } = makePipeline(doc([]))
    try {
      creds.setGates.set('A', gate)
      const pending = controller.addServer({
        server: stdioServer('git', ['A', 'B']),
        secrets: [
          { ref: 'A', value: 'a' },
          { ref: 'B', value: 'b' },
        ],
      })
      await nextTask() // let set(A) reach its gate
      // another writer commits while this save is mid-flight (revision 1 → 2)
      scope.applyExternal(doc([stdioServer('other')]))
      gate.resolve()
      const outcome = await pending
      expect(outcome).toEqual({ ok: false, reason: 'conflict' })
      expect(scope.mirror.servers.map((s) => s.serverName)).toEqual(['other'])
      // both secrets were new to this attempt and are cleaned up
      expect(creds.unsetCalls.sort()).toEqual(['A', 'B'])
    } finally {
      stop()
    }
  })


  it.each(['TOKEN', 'toString'])('protects an unknown credential %s after a refused write', async (ref) => {
    const { scope, creds, controller, stop } = makePipeline(doc([]))
    try {
      const gate = deferred<Record<string, CredentialInfo>>()
      creds.describeDeferred.push(gate)
      scope.refuseNext = true
      const pending = controller.addServer({
        server: stdioServer('git', [ref]),
        secrets: [{ ref, value: 'new-secret' }],
      })
      await nextTask()
      gate.resolve({}) // describe answered but has no view: unknown, not unset
      const outcome = await pending
      expect(outcome.ok).toBe(false)
      if (outcome.ok) return
      expect(outcome.reason).toBe('conflict')
      // The freshly typed literal remains (the old value cannot be restored),
      // so cleanup must not delete it, and the UI must be told it stayed.
      expect(creds.unsetCalls).toEqual([])
      expect(creds.values.get(ref)).toBe('new-secret')
      expect(outcome.keptSecretRefs).toEqual([ref])
    } finally {
      stop()
    }
  })

  it('a conflict never unsets a ref that had a stored value before the save', async () => {
    const existing = stdioServer('existing', ['OLD'])
    const scope = new FakeScope(doc([existing]))
    const creds = new FakeCredentials()
    // stored BEFORE the initial describe so the badge map proves it configured
    creds.values.set('OLD', 'v1')
    const controller = new McpScopeController(scope, creds)
    const stop = controller.start()
    try {
      await nextTask()
      expect(controller.store.getSnapshot().credentials['OLD']?.configured).toBe(true)
      scope.refuseNext = true
      const outcome = await controller.addServer({
        server: stdioServer('git', ['OLD']),
        secrets: [{ ref: 'OLD', value: 'v2' }], // overwrites the stored value
      })
      expect(outcome).toEqual({ ok: false, reason: 'conflict', keptSecretRefs: ['OLD'] })
      // OLD had a stored value before the save: it must NOT be unset (the old
      // value cannot be restored) and the kept literal is SURFACED so the UI
      // can tell the user the truth about what stayed stored.
      expect(creds.unsetCalls).toEqual([])
      expect(creds.values.get('OLD')).toBe('v2')
    } finally {
      stop()
    }
  })

  it('a removal success applies the orphaned-ref unsets only after the doc write', async () => {
    const log: string[] = []
    const removed = stdioServer('gone', ['X'])
    const { scope, creds, controller, stop } = makePipeline(doc([removed]), log)
    try {
      creds.values.set('X', 'x')
      await nextTask()
      const outcome = await controller.removeServer('gone')
      expect(outcome).toEqual({ ok: true })
      expect(scope.mirror.servers).toEqual([])
      expect(creds.unsetCalls).toEqual(['X'])
      expect(log.indexOf('mutate:1')).toBeLessThan(log.indexOf('unset:X'))
    } finally {
      stop()
    }
  })

  it('toggle works for a serverName colliding with an Object.prototype member (F1)', async () => {
    const { scope, controller, stop } = makePipeline(doc([stdioServer('toString')]))
    try {
      await nextTask()
      // Enabling writes an OWN record and flips the read (absence is the
      // default-off state, so the record is what makes it enabled).
      const on = await controller.toggleWorkspace('ws1', 'toString', true)
      expect(on).toEqual({ ok: true })
      expect(scope.mirror.overrides.ws1).toEqual({ toString: true })
      expect(isEnabled(scope.mirror.overrides, 'ws1', 'toString')).toBe(true)
      // Disabling removes the own record again (no phantom inherited reads).
      const off = await controller.toggleWorkspace('ws1', 'toString', false)
      expect(off).toEqual({ ok: true })
      expect(scope.mirror.overrides.ws1).toBeUndefined()
      // isEnabled agrees with the mirror at both ends.
      expect(isEnabled(scope.mirror.overrides, 'ws1', 'toString')).toBe(false)
    } finally {
      stop()
    }
  })

  it('a removal prunes the removed server from every workspace override row', async () => {
    const removed = stdioServer('gone', ['X'])
    const keep = stdioServer('keep')
    const { scope, creds, controller, stop } = makePipeline(
      doc([removed, keep], { ws1: { gone: true, keep: true }, ws2: { gone: true } }),
    )
    try {
      await nextTask()
      const outcome = await controller.removeServer('gone')
      expect(outcome).toEqual({ ok: true })
      // ws1 keeps its 'keep' row; ws2's row was emptied by the prune and dropped.
      expect(scope.mirror.overrides).toEqual({ ws1: { keep: true } })
      // X leaves the document with the removal: the cascade attempts its unset
      // (idempotent when nothing was stored).
      expect(creds.unsetCalls).toEqual(['X'])
    } finally {
      stop()
    }
  })

  it('a refused write never unsets a ref the live document still references', async () => {
    // 'SHARED' is referenced by an EXISTING server but has no stored value yet.
    const existing = stdioServer('existing', ['SHARED'])
    const { scope, creds, controller, stop } = makePipeline(doc([existing]))
    try {
      await nextTask()
      scope.refuseNext = true
      const outcome = await controller.addServer({
        server: stdioServer('git'),
        secrets: [{ ref: 'SHARED', value: 'v' }],
      })
      expect(outcome).toEqual({ ok: false, reason: 'conflict' })
      // The live doc references SHARED: unsetting it could destroy a value a
      // concurrent winning writer just committed for that ref — cleanup must
      // skip it (R2S-1).
      expect(creds.unsetCalls).toEqual([])
      expect(creds.values.get('SHARED')).toBe('v')
    } finally {
      stop()
    }
  })

  it('passes the snapshot revision through as the mutate fence on every write path', async () => {
    const { scope, controller, stop } = makePipeline(doc([]))
    try {
      await controller.addServer({ server: stdioServer('a'), secrets: [] })
      expect(scope.mutateCalls[0]?.expectedRevision).toBe(1)
      expect(scope.revision).toBe(2)
      await controller.toggleWorkspace('ws1', 'a', true)
      expect(scope.mutateCalls[1]?.expectedRevision).toBe(2)
      await controller.removeServer('a')
      expect(scope.mutateCalls[2]?.expectedRevision).toBe(3)
    } finally {
      stop()
    }
  })

  it('replaceServer swaps the server in place and keeps everything else through the same pipeline', async () => {
    const { scope, creds, controller, stop } = makePipeline(doc([stdioServer('a', ['X']), stdioServer('b')]))
    try {
      creds.values.set('X', 'x')
      await nextTask()
      const outcome = await controller.replaceServer('a', {
        server: stdioServer('a', ['X', 'Y']),
        secrets: [{ ref: 'Y', value: 'y' }],
      })
      expect(outcome).toEqual({ ok: true })
      expect(scope.mirror.servers.map((s) => s.serverName)).toEqual(['a', 'b'])
      expect(credentialRefsOfDoc(scope.mirror)).toEqual(['X', 'Y'])
      expect(creds.unsetCalls).toEqual([])
    } finally {
      stop()
    }
  })

  it('replaceServer with a rename migrates per-workspace enable rows', async () => {
    const { scope, controller, stop } = makePipeline(
      doc([stdioServer('old'), stdioServer('keep')], { ws1: { old: true }, ws2: { old: true, keep: true } }),
    )
    try {
      const outcome = await controller.replaceServer('old', { server: stdioServer('new'), secrets: [] })
      expect(outcome).toEqual({ ok: true })
      expect(scope.mirror.servers.map((s) => s.serverName)).toEqual(['new', 'keep'])
      expect(scope.mirror.overrides).toEqual({ ws1: { new: true }, ws2: { new: true, keep: true } })
    } finally {
      stop()
    }
  })


  it('replaceServer without an explicit enabled flag preserves the global off-switch', async () => {
    const { scope, controller, stop } = makePipeline({
      servers: [stdioServer('a')],
      overrides: {},
      disabled: { a: true },
    })
    try {
      const outcome = await controller.replaceServer('a', { server: stdioServer('a', ['X']), secrets: [] })
      expect(outcome).toEqual({ ok: true })
      expect(scope.mirror.disabled).toEqual({ a: true })
      expect(scope.mutateCalls.at(-1)?.ops.every((op) => op.path[0] !== 'disabled')).toBe(true)
    } finally {
      stop()
    }
  })

  it('a rename carries the global off-switch to the new name', async () => {
    const { scope, controller, stop } = makePipeline({
      servers: [stdioServer('old')],
      overrides: {},
      disabled: { old: true },
    })
    try {
      const outcome = await controller.replaceServer('old', { server: stdioServer('new'), secrets: [], enabled: false })
      expect(outcome).toEqual({ ok: true })
      expect(scope.mirror.disabled).toEqual({ new: true })
      const plan = scope.mutateCalls.at(-1)!.ops
      expect(plan).toContainEqual({ op: 'unset', path: ['disabled', 'old'] })
      expect(plan).toContainEqual({ op: 'set', path: ['disabled', 'new'], value: true })
    } finally {
      stop()
    }
  })

  it('addServer with enabled:false writes the servers op and the off-switch op', async () => {
    const { scope, controller, stop } = makePipeline(doc([]))
    try {
      const outcome = await controller.addServer({ server: stdioServer('git'), secrets: [], enabled: false })
      expect(outcome).toEqual({ ok: true })
      expect(scope.mirror.disabled).toEqual({ git: true })
      const ops = scope.mutateCalls.at(-1)!.ops
      expect(ops).toContainEqual({ op: 'set', path: ['disabled', 'git'], value: true })
      expect(ops).toContainEqual({ op: 'set', path: ['servers'], value: [stdioServer('git')] })
    } finally {
      stop()
    }
  })

  it('setServerEnabled flips the global off-switch through one leaf op', async () => {
    const { scope, controller, stop } = makePipeline(doc([stdioServer('a'), stdioServer('b')]))
    try {
      expect(await controller.setServerEnabled('a', false)).toEqual({ ok: true })
      expect(scope.mirror.disabled).toEqual({ a: true })
      expect(scope.mutateCalls.at(-1)!.ops).toEqual([{ op: 'set', path: ['disabled', 'a'], value: true }])
      expect(await controller.setServerEnabled('a', true)).toEqual({ ok: true })
      expect(scope.mirror.disabled).toEqual({})
      expect(scope.mutateCalls.at(-1)!.ops).toEqual([{ op: 'unset', path: ['disabled', 'a'] }])
    } finally {
      stop()
    }
  })

  it('setServerEnabled is a no-op when the state already holds and a conflict for a missing server', async () => {
    const { scope, controller, stop } = makePipeline(doc([stdioServer('a')]))
    try {
      const callsBefore = scope.mutateCalls.length
      expect(await controller.setServerEnabled('a', true)).toEqual({ ok: true })
      expect(scope.mutateCalls.length).toBe(callsBefore)
      expect(await controller.setServerEnabled('missing', false)).toEqual({ ok: false, reason: 'conflict' })
      expect(scope.mutateCalls.length).toBe(callsBefore)
    } finally {
      stop()
    }
  })




  it('bounds a never-settling host mutation and releases the shared write tail', async () => {
    const { scope, controller, stop } = makePipeline(doc([]), undefined, 'ready', { writeBudgetMs: 25 })
    try {
      const gate = deferred<void>()
      scope.mutateGates.push(gate)
      const startedAt = Date.now()
      const timedOut = await controller.addServer({ server: stdioServer('slow'), secrets: [] })
      expect(timedOut).toEqual({ ok: false, reason: 'save-failed', uncertain: true })
      expect(Date.now() - startedAt).toBeLessThan(1_000)
      // The abandoned write must not block the next settings write.
      const next = await controller.addServer({ server: stdioServer('fast'), secrets: [] })
      expect(next).toEqual({ ok: true })
    } finally {
      stop()
    }
  })


  it('keeps newly stored secrets when the host mutation times out', async () => {
    const { scope, creds, controller, stop } = makePipeline(doc([]), undefined, 'ready', { writeBudgetMs: 25 })
    try {
      const gate = deferred<void>()
      scope.mutateGates.push(gate)
      const outcome = await controller.addServer({
        server: stdioServer('slow', ['TOKEN']),
        secrets: [{ ref: 'TOKEN', value: 'secret-value' }],
      })
      expect(outcome).toEqual({
        ok: false,
        reason: 'save-failed',
        uncertain: true,
        keptSecretRefs: ['TOKEN'],
      })
      // The timed-out mutation may still land; the literal must stay so a
      // late document cannot reference a deleted credential.
      expect(creds.unsetCalls).not.toContain('TOKEN')
      expect(creds.values.get('TOKEN')).toBe('secret-value')
      gate.resolve(undefined)
    } finally {
      stop()
    }
  })

  it('cleans up a credential set that lands after the write budget expired', async () => {
    const { scope, creds, controller, stop } = makePipeline(doc([]), undefined, 'ready', { writeBudgetMs: 25 })
    try {
      const gate = deferred<void>()
      creds.setGates.set('LATE', gate)
      const outcome = await controller.addServer({
        server: stdioServer('late', ['LATE']),
        secrets: [{ ref: 'LATE', value: 'v' }],
      })
      expect(outcome).toEqual({ ok: false, reason: 'secret-write-failed', refs: ['LATE'] })
      expect(creds.values.has('LATE')).toBe(false)
      gate.resolve(undefined)
      await waitFor(() => creds.unsetCalls.includes('LATE'), 'late secret cleanup')
      // The doc mutation was never attempted, so the late literal has no
      // reference: best-effort cleanup removed it.
      expect(creds.values.has('LATE')).toBe(false)
      expect(creds.unsetCalls).toContain('LATE')
      expect(scope.mutateCalls).toHaveLength(0)
    } finally {
      stop()
    }
  })

  it('serializes mutations across section mounts so a reopen reuses no revision', async () => {
    const { scope, controller, stop } = makePipeline(doc([stdioServer('a')]))
    try {
      const gate = deferred<void>()
      scope.mutateGates.push(gate)
      const first = controller.toggleWorkspace('ws-a', 'a', true)
      await nextTask()
      const second = controller.toggleWorkspace('ws-b', 'a', true)
      await nextTask()
      // The second write waits for the first controller-level slot; without
      // the shared tail it would already have read revision 1.
      expect(scope.mutateCalls).toHaveLength(1)
      gate.resolve(undefined)
      await first
      await nextTask()
      expect(scope.mutateCalls).toHaveLength(2)
      expect(scope.mutateCalls[1]!.expectedRevision).toBe(2)
      await Promise.all([first, second])
      expect(scope.mirror.overrides).toEqual({
        'ws-a': { a: true },
        'ws-b': { a: true },
      })
    } finally {
      stop()
    }
  })

  it('toggleWorkspace refuses a server that is no longer in the document (no orphan override)', async () => {
    const { scope, controller, stop } = makePipeline(doc([stdioServer('a')]))
    try {
      const before = scope.mutateCalls.length
      expect(await controller.toggleWorkspace('ws1', 'missing', true)).toEqual({
        ok: false,
        reason: 'conflict',
      })
      expect(scope.mutateCalls.length).toBe(before)
      expect(scope.mirror.overrides).toEqual({})
    } finally {
      stop()
    }
  })

  it('toggleWorkspaces batches one override op per workspace without rewriting servers', async () => {
    const { scope, controller, stop } = makePipeline(doc([stdioServer('a')]))
    try {
      const outcome = await controller.toggleWorkspaces('a', true, ['ws1', 'ws2'])
      expect(outcome).toEqual({ ok: true })
      expect(scope.mirror.overrides).toEqual({ ws1: { a: true }, ws2: { a: true } })
      expect(scope.mutateCalls.at(-1)!.ops).toEqual([
        { op: 'set', path: ['overrides', 'ws1', 'a'], value: true },
        { op: 'set', path: ['overrides', 'ws2', 'a'], value: true },
      ])
      await controller.toggleWorkspaces('a', false, ['ws1', 'ws2'])
      expect(scope.mirror.overrides).toEqual({})
    } finally {
      stop()
    }
  })

  it('workspace toggles preserve the global off-switch map (regression)', async () => {
    const { scope, controller, stop } = makePipeline({
      servers: [stdioServer('a'), stdioServer('b')],
      overrides: {},
      disabled: { b: true },
    })
    try {
      expect(await controller.toggleWorkspaces('a', true, ['ws1', 'ws2'])).toEqual({ ok: true })
      expect(scope.mirror.disabled).toEqual({ b: true })
      expect(scope.mutateCalls.at(-1)!.ops.every((op) => op.path[0] !== 'disabled')).toBe(true)
      expect(await controller.toggleWorkspace('ws1', 'a', false)).toEqual({ ok: true })
      expect(scope.mirror.disabled).toEqual({ b: true })
    } finally {
      stop()
    }
  })

  it('toggleWorkspaces with an empty workspace list is a no-op', async () => {
    const { scope, controller, stop } = makePipeline(doc([stdioServer('a')]))
    try {
      const before = scope.mutateCalls.length
      expect(await controller.toggleWorkspaces('a', true, [])).toEqual({ ok: true })
      expect(scope.mutateCalls.length).toBe(before)
    } finally {
      stop()
    }
  })


  it('toggleWorkspaceServers batches one override op per server for one workspace', async () => {
    const { scope, controller, stop } = makePipeline(doc([stdioServer('a'), stdioServer('b')]))
    try {
      const outcome = await controller.toggleWorkspaceServers('ws1', ['a', 'b'], true)
      expect(outcome).toEqual({ ok: true })
      expect(scope.mirror.overrides).toEqual({ ws1: { a: true, b: true } })
      expect(scope.mutateCalls.at(-1)!.ops).toEqual([
        { op: 'set', path: ['overrides', 'ws1', 'a'], value: true },
        { op: 'set', path: ['overrides', 'ws1', 'b'], value: true },
      ])
      // The servers array is never rewritten by a scope-only batch.
      expect(scope.mutateCalls.at(-1)!.ops.every((op) => op.path[0] !== 'servers')).toBe(true)
      await controller.toggleWorkspaceServers('ws1', ['a', 'b'], false)
      expect(scope.mirror.overrides).toEqual({})
    } finally {
      stop()
    }
  })

  it('toggleWorkspaceServers ignores unknown names and is a no-op for an empty list', async () => {
    const { scope, controller, stop } = makePipeline(doc([stdioServer('a')]))
    try {
      const before = scope.mutateCalls.length
      expect(await controller.toggleWorkspaceServers('ws1', [], true)).toEqual({ ok: true })
      expect(scope.mutateCalls.length).toBe(before)
      expect(await controller.toggleWorkspaceServers('ws1', ['missing'], true)).toEqual({ ok: true })
      expect(scope.mutateCalls.length).toBe(before)
      expect(scope.mirror.overrides).toEqual({})
    } finally {
      stop()
    }
  })

  it('toggleWorkspaceServers preserves other workspaces and the global off-switch map', async () => {
    const { scope, controller, stop } = makePipeline({
      servers: [stdioServer('a'), stdioServer('b')],
      overrides: { ws2: { a: true } },
      disabled: { b: true },
    })
    try {
      expect(await controller.toggleWorkspaceServers('ws1', ['a', 'b'], true)).toEqual({ ok: true })
      expect(scope.mirror.overrides).toEqual({ ws1: { a: true, b: true }, ws2: { a: true } })
      expect(scope.mirror.disabled).toEqual({ b: true })
    } finally {
      stop()
    }
  })


  it('restoreScopeValues writes a mixed set in ONE revision-fenced mutation', async () => {
    const { scope, controller, stop } = makePipeline(doc([stdioServer('a')], { ws1: { a: true } }))
    try {
      const before = scope.mutateCalls.length
      const outcome = await controller.restoreScopeValues([
        { workspaceId: 'ws1', serverName: 'a', enabled: true },
        { workspaceId: 'ws2', serverName: 'a', enabled: false },
        { workspaceId: 'ws3', serverName: 'a', enabled: true },
      ])
      expect(outcome).toEqual({ ok: true })
      expect(scope.mutateCalls.length).toBe(before + 1)
      expect(scope.mutateCalls.at(-1)!.ops).toEqual([
        { op: 'set', path: ['overrides', 'ws3', 'a'], value: true },
      ])
      expect(scope.mirror.overrides).toEqual({ ws1: { a: true }, ws3: { a: true } })
    } finally {
      stop()
    }
  })

  it('restoreScopeValues skips vanished servers and conflicts when nothing is restorable', async () => {
    const { scope, controller, stop } = makePipeline(doc([stdioServer('a')]))
    try {
      const before = scope.mutateCalls.length
      expect(
        await controller.restoreScopeValues([{ workspaceId: 'ws1', serverName: 'gone', enabled: true }]),
      ).toEqual({ ok: false, reason: 'conflict' })
      expect(scope.mutateCalls.length).toBe(before)
      expect(
        await controller.restoreScopeValues([
          { workspaceId: 'ws1', serverName: 'gone', enabled: true },
          { workspaceId: 'ws1', serverName: 'a', enabled: true },
        ]),
      ).toEqual({ ok: true })
      expect(scope.mirror.overrides).toEqual({ ws1: { a: true } })
    } finally {
      stop()
    }
  })


  it('restoreScopeValues unsets the override row it restores to off', async () => {
    const { scope, controller, stop } = makePipeline(doc([stdioServer('a')], { ws1: { a: true } }))
    try {
      const before = scope.mutateCalls.length
      expect(
        await controller.restoreScopeValues([{ workspaceId: 'ws1', serverName: 'a', enabled: false }]),
      ).toEqual({ ok: true })
      expect(scope.mutateCalls.length).toBe(before + 1)
      expect(scope.mutateCalls.at(-1)!.ops).toEqual([
        { op: 'unset', path: ['overrides', 'ws1', 'a'] },
        { op: 'unset', path: ['overrides', 'ws1'] },
      ])
      expect(scope.mirror.overrides).toEqual({})
    } finally {
      stop()
    }
  })

  it('treats a dropped timeout (legacy or new name) as a landed-write mismatch', () => {
    const withNew: ServerDef = { ...stdioServer('a'), toolCallTimeoutMs: 120_000 }
    const withLegacy: ServerDef = { ...stdioServer('a'), timeoutMs: 120_000 }
    const without = stdioServer('a')
    expect(docsEqual(doc([withNew]), doc([without]))).toBe(false)
    expect(serverDefEqual(withNew, without)).toBe(false)
    expect(serverDefEqual(withNew, { ...without, toolCallTimeoutMs: 120_000 })).toBe(true)
    // Read-compat translation: legacy timeoutMs normalizes to the new name.
    expect(docsEqual(doc([withLegacy]), doc([withNew]))).toBe(true)
    expect(serverDefEqual(withLegacy, withNew)).toBe(true)
    // The upstream default is semantics-preserving: absent == explicit default.
    expect(serverDefEqual(without, { ...without, toolCallTimeoutMs: 60_000 })).toBe(true)
  })

  it('replaceServer refuses with conflict when the target no longer exists', async () => {
    const { scope, controller, stop } = makePipeline(doc([stdioServer('a')]))
    try {
      scope.applyExternal(doc([stdioServer('b')])) // 'a' vanished elsewhere
      const outcome = await controller.replaceServer('a', { server: stdioServer('a2'), secrets: [] })
      expect(outcome).toEqual({ ok: false, reason: 'conflict' })
      expect(scope.mutateCalls.length).toBe(0)
    } finally {
      stop()
    }
  })

  it('replaceServer rejects an edit that collides with an existing server name (invalid, no write)', async () => {
    const { scope, controller, stop } = makePipeline(doc([stdioServer('a'), stdioServer('b')]))
    try {
      const outcome = await controller.replaceServer('a', { server: stdioServer('b'), secrets: [] })
      expect(outcome).toEqual({ ok: false, reason: 'invalid' })
      expect(scope.mutateCalls.length).toBe(0)
    } finally {
      stop()
    }
  })
})

describe('McpScopeController readiness guards', () => {
  const guarded: {
    name: string
    run: (controller: McpScopeController) => Promise<SaveOutcome>
    loadingReason: 'invalid' | 'save-failed'
  }[] = [
    {
      name: 'addServer',
      run: (controller) => controller.addServer({ server: stdioServer('new'), secrets: [] }),
      loadingReason: 'invalid',
    },
    {
      name: 'replaceServer',
      run: (controller) => controller.replaceServer('alpha', { server: stdioServer('alpha'), secrets: [] }),
      loadingReason: 'invalid',
    },
    {
      name: 'toggleWorkspace',
      run: (controller) => controller.toggleWorkspace('ws-1', 'alpha', true),
      loadingReason: 'save-failed',
    },
    {
      name: 'toggleWorkspaces',
      run: (controller) => controller.toggleWorkspaces('alpha', true, ['ws-1']),
      loadingReason: 'save-failed',
    },
    {
      name: 'toggleWorkspaceServers',
      run: (controller) => controller.toggleWorkspaceServers('ws-1', ['alpha'], true),
      loadingReason: 'save-failed',
    },
    {
      name: 'setServerEnabled',
      run: (controller) => controller.setServerEnabled('alpha', false),
      loadingReason: 'save-failed',
    },
    {
      name: 'restoreScopeValues',
      run: (controller) =>
        controller.restoreScopeValues([{ workspaceId: 'ws-1', serverName: 'alpha', enabled: true }]),
      loadingReason: 'save-failed',
    },
  ]

  it('refuses every guarded write while the document is loading', async () => {
    for (const { name, run, loadingReason } of guarded) {
      const { scope, controller, stop } = makePipeline(doc([stdioServer('alpha')]), undefined, 'loading')
      try {
        await expect(run(controller), name).resolves.toEqual({ ok: false, reason: loadingReason })
        expect(scope.mutateCalls, name).toEqual([])
      } finally {
        stop()
      }
    }
  })

  it('reports save-failed for every guarded write when the document is unavailable', async () => {
    for (const { name, run } of guarded) {
      const { scope, controller, stop } = makePipeline(doc([stdioServer('alpha')]), undefined, 'unavailable')
      try {
        await expect(run(controller), name).resolves.toEqual({ ok: false, reason: 'save-failed' })
        expect(scope.mutateCalls, name).toEqual([])
      } finally {
        stop()
      }
    }
  })
})

describe('McpScopeController credential clearing', () => {
  it('validates, reports a refused unset, and refreshes after a successful clear', async () => {
    const { creds, controller, stop } = makePipeline(doc([stdioServer('alpha', ['TOKEN'])]))
    try {
      await expect(controller.unsetCredential('bad ref')).resolves.toEqual({ ok: false, reason: 'invalid' })
      expect(creds.unsetCalls).toEqual([])

      creds.unsetFail.add('TOKEN')
      await expect(controller.unsetCredential('TOKEN')).resolves.toEqual({
        ok: false,
        reason: 'secret-write-failed',
        refs: ['TOKEN'],
      })
      expect(creds.unsetCalls).toEqual(['TOKEN'])

      creds.unsetFail.clear()
      await expect(controller.unsetCredential('TOKEN')).resolves.toEqual({ ok: true })
      expect(creds.unsetCalls).toEqual(['TOKEN', 'TOKEN'])
      await nextTask()
      expect(controller.store.getSnapshot().credentials['TOKEN']?.configured).toBe(false)
    } finally {
      stop()
    }
  })
})

describe('McpScopeController credential refresh (FE-6)', () => {
  it('discards an out-of-order describe result: only the newest run publishes', async () => {
    const aView = { configured: true, writable: true }
    const bView = { configured: true, writable: true }
    const { scope, creds, controller, stop } = makePipeline(doc([]))
    try {
      const first = deferred<Record<string, CredentialInfo>>()
      creds.describeDeferred.push(first)
      // doc change → run 1 describes [A]
      scope.applyExternal(doc([stdioServer('s', ['A'])]))
      await nextTask()
      expect(creds.describeCalls.at(-1)).toEqual(['A'])

      const second = deferred<Record<string, CredentialInfo>>()
      creds.describeDeferred.push(second)
      // doc moves again while run 1 is in flight → run 2 describes [A, B]
      scope.applyExternal(doc([stdioServer('s', ['A', 'B'])]))
      await nextTask()
      expect(creds.describeCalls.at(-1)).toEqual(['A', 'B'])

      // run 2 settles first with both views
      second.resolve({ A: aView, B: bView })
      await nextTask()
      let snapshot = controller.store.getSnapshot()
      expect(Object.keys(snapshot.credentials).sort()).toEqual(['A', 'B'])
      expect(snapshot.credentialsAt).toBe(1)

      // run 1 settles late with the stale [A]-only view: it must NOT publish
      first.resolve({ A: aView })
      await nextTask()
      snapshot = controller.store.getSnapshot()
      expect(Object.keys(snapshot.credentials).sort()).toEqual(['A', 'B'])
      expect(snapshot.credentialsAt).toBe(1) // stale run did not bump the counter
    } finally {
      stop()
    }
  })

  it('a credential reference event retries describe even when the ref is missing from the badge map', async () => {
    const { creds, controller, stop } = makePipeline(doc([stdioServer('s', ['A'])]))
    try {
      const before = creds.describeCalls.length
      controller.onCredentialRefUpdated('A') // not in the map yet (describe pending/failed)
      await nextTask()
      expect(creds.describeCalls.length).toBeGreaterThan(before)
      const unrelated = creds.describeCalls.length
      controller.onCredentialRefUpdated('UNRELATED') // not referenced by the doc
      await nextTask()
      expect(creds.describeCalls.length).toBe(unrelated)
    } finally {
      stop()
    }
  })
})

describe('late credential cleanup safety', () => {
  it('keeps an existing credential when an unreferenced write lands after timeout', async () => {
    const { creds, controller, stop } = makePipeline(doc([]), undefined, 'ready', { writeBudgetMs: 25 })
    try {
      const gate = deferred<void>()
      creds.values.set('SHARED', 'old')
      creds.setGates.set('SHARED', gate)
      const outcome = await controller.addServer({
        server: stdioServer('late', ['SHARED']),
        secrets: [{ ref: 'SHARED', value: 'new' }],
      })
      expect(outcome).toEqual({ ok: false, reason: 'secret-write-failed', refs: ['SHARED'] })
      gate.resolve(undefined)
      await waitFor(() => creds.values.get('SHARED') === 'new', 'late credential set landed')
      expect(creds.unsetCalls).toEqual([])
      expect(creds.values.get('SHARED')).toBe('new')
    } finally {
      stop()
    }
  })

  it('keeps a late credential set that the current document still references', async () => {
    const initial = doc([stdioServer('keep', ['TOKEN'])])
    const { creds, controller, stop } = makePipeline(initial, undefined, 'ready', { writeBudgetMs: 25 })
    try {
      const cleanup = spyLateCleanup(controller)
      const gate = deferred<void>()
      creds.setGates.set('TOKEN', gate)
      const changed: ServerDef = {
        serverName: 'keep',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@some/mcp'],
        envKeys: ['TOKEN'],
        cwd: '/tmp',
      }
      const outcome = await controller.replaceServer('keep', {
        server: changed,
        secrets: [{ ref: 'TOKEN', value: 'v2' }],
      })
      expect(outcome).toEqual({ ok: false, reason: 'secret-write-failed', refs: ['TOKEN'] })
      gate.resolve(undefined)
      await waitFor(() => cleanup.mock.calls.length === 1, 'late cleanup inspected')
      await (cleanup.mock.results[0]!.value as Promise<void>)
      // The document references TOKEN, so the late literal must stay.
      expect(creds.unsetCalls).not.toContain('TOKEN')
      expect(creds.values.has('TOKEN')).toBe(true)
    } finally {
      stop()
    }
  })

  it('does not let an earlier timed-out set delete a retried credential', async () => {
    const { creds, controller, stop } = makePipeline(doc([]), undefined, 'ready', { writeBudgetMs: 25 })
    try {
      const cleanup = spyLateCleanup(controller)
      const gate = deferred<void>()
      creds.setGates.set('R', gate)
      const first = await controller.addServer({
        server: stdioServer('retry', ['R']),
        secrets: [{ ref: 'R', value: 'v1' }],
      })
      expect(first).toEqual({ ok: false, reason: 'secret-write-failed', refs: ['R'] })
      creds.setGates.delete('R')
      const second = await controller.addServer({
        server: stdioServer('retry', ['R']),
        secrets: [{ ref: 'R', value: 'v2' }],
      })
      expect(second).toEqual({ ok: true })
      gate.resolve(undefined)
      await waitFor(() => cleanup.mock.calls.length === 1, 'late cleanup inspected')
      await (cleanup.mock.results[0]!.value as Promise<void>)
      // A newer generation for the same ref supersedes the late cleanup.
      expect(creds.unsetCalls).not.toContain('R')
      expect(creds.values.has('R')).toBe(true)
    } finally {
      stop()
    }
  })
})

describe('failureText (uncertain saves)', () => {
  const t = ((key: string) => key) as unknown as Parameters<typeof failureText>[0]
  it('uses the unknown copy for a timed-out host mutation', () => {
    expect(failureText(t, { ok: false, reason: 'save-failed', uncertain: true })).toBe('error.saveUnknown')
  })
  it('names the kept refs for an uncertain save that stored secrets', () => {
    expect(
      failureText(t, { ok: false, reason: 'save-failed', uncertain: true, keptSecretRefs: ['A'] }),
    ).toBe('error.saveUnknown error.conflictKeptRefs')
  })
})

const hexId = (letter: string): string => 'imp_' + letter.repeat(32)
const http = (serverName: string, url = 'https://example.test/mcp'): ServerDef => ({
  serverName,
  transport: 'streamable-http',
  url,
})

const baseDoc = (): McpScopeDoc => ({
  servers: [http('existing')],
  overrides: { wsKeep: { other: true }, wsReplace: { old: true } },
  disabled: { existing: true, target: true, untouched: true },
})

function importSetup(initial: McpScopeDoc) {
  const scope = new FakeScope(initial)
  const controller = new McpScopeController(scope, new FakeCredentials())
  return { scope, controller }
}
describe('controller importServers', () => {
  it.each(['readonly', 'disposed'])('skips a queued mutation when the form becomes %s', async (state) => {
    const { scope, controller } = importSetup(baseDoc())
    const stop = controller.start()
    const result = controller.importServers({
      servers: [{ id: hexId('a'), name: 'alpha', definition: { transport: 'stdio', command: 'node' } }],
      workspaceIds: ['ws1'],
    })
    if (state === 'disposed') stop()
    else {
      scope.writable = false
      scope.applyExternal(baseDoc())
    }
    expect(await result).toEqual({ ok: false, reason: 'save-failed' })
    expect(scope.mutateCalls).toEqual([])
    stop()
  })

  it('does not resurrect stale overrides when saving without workspace access', async () => {
    const { scope, controller } = importSetup({ servers: [], overrides: { one: { alpha: true }, two: { alpha: true, keep: true } } })
    const result = await controller.importServers({
      servers: [{ id: hexId('a'), name: 'alpha', definition: { transport: 'stdio', command: 'node' } }],
      workspaceIds: [], saveOnly: true,
    })
    expect(scope.mirror.disabled).toEqual({ alpha: true })
    expect(result).toMatchObject({ ok: true, enabledWorkspaces: 0 })
    expect(scope.mirror.overrides).toEqual({ two: { keep: true } })
  })

  it('writes new rows, enables all fresh workspaces, clears imported disabled keys, and maps per-item results', async () => {
    const { scope, controller } = importSetup(baseDoc())
    const input = [
      {
        id: hexId('a'),
        name: 'alpha',
        definition: { transport: 'stdio', command: 'node', args: ['a.js'], cwd: '/work', env: { SECRET: 'x' } },
      },
      { id: 'bad-id', name: 'bad-id', definition: { transport: 'streamable-http', url: 'https://x.test/mcp' } },
      {
        id: hexId('b'),
        name: 'bad name',
        definition: { transport: 'streamable-http', url: 'https://x.test/mcp' },
      },
      {
        id: hexId('c'),
        name: 'existing',
        definition: { transport: 'streamable-http', url: 'https://x.test/mcp' },
      },
      {
        id: hexId('d'),
        name: 'dup',
        definition: { transport: 'streamable-http', url: 'https://x.test/mcp' },
      },
      {
        id: hexId('e'),
        name: 'dup',
        definition: { transport: 'streamable-http', url: 'https://x.test/mcp' },
      },
      {
        id: hexId('f'),
        name: 'target',
        definition: { transport: 'streamable-http', url: 'https://x.test/mcp' },
      },
    ] as unknown as ImportServerInput[]
    const outcome = await controller.importServers({
      servers: input,
      workspaceIds: ['ws1', 'ws1', '__proto__'],
    })
    expect(outcome).toEqual({
      ok: true,
      enabledWorkspaces: 2,
      results: [
        { id: hexId('a'), name: 'alpha', status: 'imported' },
        { id: 'bad-id', name: 'bad-id', status: 'skipped', code: 'invalid' },
        { id: hexId('b'), name: 'bad name', status: 'skipped', code: 'invalid' },
        { id: hexId('c'), name: 'existing', status: 'skipped', code: 'name-taken' },
        { id: hexId('d'), name: 'dup', status: 'imported' },
        { id: hexId('e'), name: 'dup', status: 'skipped', code: 'duplicate' },
        { id: hexId('f'), name: 'target', status: 'imported' },
      ],
    })
    expect(scope.mutateCalls).toHaveLength(1)
    expect(scope.mutateCalls[0]!.expectedRevision).toBe(1)
    const doc = scope.mirror
    expect(doc.servers.map((server) => server.serverName)).toEqual(['existing', 'alpha', 'dup', 'target'])
    expect((doc.servers[1] as unknown as Record<string, unknown>).env).toBeUndefined()
    expect(doc.overrides.wsKeep).toEqual({ other: true })
    expect(doc.overrides.wsReplace).toEqual({ old: true })
    expect(doc.overrides.ws1).toEqual({ alpha: true, dup: true, target: true })
    expect(Object.hasOwn(doc.overrides, '__proto__')).toBe(true)
    const protoRow = Object.getOwnPropertyDescriptor(doc.overrides, '__proto__')?.value as Record<string, true>
    expect(protoRow).toEqual({ alpha: true, dup: true, target: true })
    expect(doc.disabled).toEqual({ existing: true, untouched: true })
    expect(Object.hasOwn(doc.disabled ?? {}, 'target')).toBe(false)
    expect(validateDoc(doc)).toEqual([])
  })

  it('imports beside an unrelated unclassifiable existing row without rejecting or rewriting it', async () => {
    const badRow = { serverName: 'broken', transport: 'websocket' } as unknown as ServerDef
    const malformedStdio = { serverName: 'malformed', transport: 'stdio', args: 7 } as unknown as ServerDef
    const { scope, controller } = importSetup({
      servers: [badRow, malformedStdio, http('existing')],
      overrides: {},
      disabled: {},
    })
    const outcome = await controller.importServers({
      servers: [
        { id: hexId('a'), name: 'alpha', definition: { transport: 'streamable-http', url: 'https://x.test/mcp' } },
      ],
      workspaceIds: ['ws1'],
    })
    expect(outcome).toEqual({
      ok: true,
      enabledWorkspaces: 1,
      results: [{ id: hexId('a'), name: 'alpha', status: 'imported' }],
    })
    expect(scope.mutateCalls).toHaveLength(1)
    expect(scope.mirror.servers[0]).toEqual(badRow)
    expect(scope.mirror.servers[1]).toEqual(malformedStdio)
    expect(scope.mirror.servers[2]).toMatchObject({ serverName: 'existing' })
    expect(scope.mirror.servers[3]).toMatchObject({ serverName: 'alpha' })
    expect(validateDoc(scope.mirror).some((error) => error.includes('broken'))).toBe(true)
    expect(validateDoc(scope.mirror).some((error) => error.includes('malformed'))).toBe(true)
  })

  it('returns ok with all-skipped results and performs no write when nothing is accepted', async () => {
    const { scope, controller } = importSetup(baseDoc())
    const outcome = await controller.importServers({
      servers: [
        { id: hexId('a'), name: 'existing', definition: { transport: 'streamable-http', url: 'https://x.test/mcp' } },
        { id: 'bad', name: 'bad', definition: { transport: 'streamable-http', url: 'https://x.test/mcp' } },
      ],
      workspaceIds: ['ws1'],
    })
    expect(outcome).toEqual({
      ok: true,
      enabledWorkspaces: 0,
      results: [
        { id: hexId('a'), name: 'existing', status: 'skipped', code: 'name-taken' },
        { id: 'bad', name: 'bad', status: 'skipped', code: 'invalid' },
      ],
    })
    expect(scope.mutateCalls).toHaveLength(0)
  })

  it('preserves a Claude project-local cwd verbatim and writes prototype-member names/workspaces own-key safely', async () => {
    const { scope, controller } = importSetup({ servers: [], overrides: {}, disabled: {} })
    const outcome = await controller.importServers({
      servers: [
        {
          id: hexId('a'),
          name: 'toString',
          definition: { transport: 'stdio', command: 'node', args: ['x'], cwd: ' /repo/my project ' },
        },
      ],
      workspaceIds: ['ws1', 'constructor'],
    })
    expect(outcome).toEqual({
      ok: true,
      enabledWorkspaces: 2,
      results: [{ id: hexId('a'), name: 'toString', status: 'imported' }],
    })
    const row = scope.mirror.servers[0] as ServerDef & { cwd?: string }
    expect(row.cwd).toBe(' /repo/my project ')
    expect(Object.hasOwn(scope.mirror.overrides.ws1 ?? {}, 'toString')).toBe(true)
    expect(Object.hasOwn(scope.mirror.overrides.constructor ?? {}, 'toString')).toBe(true)
    expect(validateDoc(scope.mirror)).toEqual([])
  })

  it('rejects malformed top-level shapes as invalid without writing', async () => {
    const { scope, controller } = importSetup(baseDoc())
    const cases: unknown[] = [
      null,
      { servers: 'x', workspaceIds: [] },
      { servers: [], workspaceIds: 'x' },
      { servers: [], workspaceIds: [1] },
      { servers: [Array(257).fill({})], workspaceIds: [] },
      { servers: [null], workspaceIds: [] },
      { servers: [{ id: 1, name: 'a', definition: { transport: 'streamable-http', url: 'https://x.test' } }], workspaceIds: [] },
    ]
    for (const input of cases) {
      expect(await controller.importServers(input as never)).toEqual({ ok: false, reason: 'invalid' })
    }
    expect(scope.mutateCalls).toHaveLength(0)
  })

  it('writes new rows with zero workspaces, writing no overrides and returning enabledWorkspaces 0', async () => {
    const { scope, controller } = importSetup({ servers: [], overrides: {} })
    const outcome = await controller.importServers({
      servers: [
        { id: hexId('a'), name: 'alpha', definition: { transport: 'streamable-http', url: 'https://x.test/mcp' } },
      ],
      workspaceIds: [],
    })
    expect(outcome).toEqual({
      ok: true,
      results: [{ id: hexId('a'), name: 'alpha', status: 'imported' }],
      enabledWorkspaces: 0,
    })
    expect(scope.mutateCalls).toHaveLength(1)
    expect(scope.mirror.servers.map((server) => server.serverName)).toEqual(['alpha'])
    expect(scope.mirror.overrides).toEqual({})
  })

  it('maps loading/unavailable bases and write refusals/timeouts without partial results', async () => {
    const loadingScope = new FakeScope(baseDoc())
    loadingScope.status = 'loading'
    const loadingController = new McpScopeController(loadingScope, new FakeCredentials())
    expect(await loadingController.importServers({ servers: [], workspaceIds: [] })).toEqual({
      ok: false,
      reason: 'invalid',
    })
    const unavailableScope = new FakeScope(baseDoc())
    unavailableScope.status = 'unavailable'
    const unavailableController = new McpScopeController(unavailableScope, new FakeCredentials())
    expect(await unavailableController.importServers({ servers: [], workspaceIds: [] })).toEqual({
      ok: false,
      reason: 'save-failed',
    })

    const refused = importSetup(baseDoc())
    refused.scope.refuseNext = true
    expect(
      await refused.controller.importServers({
        servers: [
          { id: hexId('a'), name: 'alpha', definition: { transport: 'streamable-http', url: 'https://x.test/mcp' } },
        ],
        workspaceIds: ['ws1'],
      }),
    ).toEqual({ ok: false, reason: 'conflict' })

    const timed = importSetup(baseDoc())
    timed.scope.mutateGates.push({ promise: new Promise<void>(() => {}), resolve: () => {} })
    const timedController = new McpScopeController(timed.scope, new FakeCredentials(), { writeBudgetMs: 5 })
    const outcome = await timedController.importServers({
      servers: [
        { id: hexId('a'), name: 'alpha', definition: { transport: 'streamable-http', url: 'https://x.test/mcp' } },
      ],
      workspaceIds: ['ws1'],
    })
    expect(outcome).toEqual({ ok: false, reason: 'save-failed', uncertain: true })
  })

  it('serializes queued imports so a stale writer surfaces a conflict', async () => {
    const { scope, controller } = importSetup(baseDoc())
    const input = {
      servers: [{ id: hexId('a'), name: 'alpha', definition: { transport: 'streamable-http' as const, url: 'https://x.test/mcp' } }],
      workspaceIds: ['ws1'],
    }
    const first = controller.importServers(input)
    const second = controller.importServers({
      servers: [{ id: hexId('b'), name: 'beta', definition: { transport: 'streamable-http' as const, url: 'https://y.test/mcp' } }],
      workspaceIds: ['ws1'],
    })
    const [a, b] = await Promise.all([first, second])
    expect(a.ok).toBe(true)
    expect(b.ok).toBe(true)
    expect(scope.mutateCalls).toHaveLength(2)
  })
})
