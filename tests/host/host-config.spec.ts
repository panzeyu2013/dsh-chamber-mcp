/**
 * Unit tests of src/host-config.ts (document row -> upstream ConfigInput,
 * credential-key derivation, the one template parser, ref resolution) and of
 * the pure src/shared/defaults.ts model (normalizeServerDef) plus the frozen
 * src/shared/wire.ts vocabulary. No upstream connection is needed: the real
 * McpClientHost is used only for its pure validate() step.
 */

import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { McpClientHost, type Config } from '@deepseek-ai/dsh-mcp-client'
import { parseCredentialKey, type CredentialRef } from '@deepseek-ai/dsh-credentials'
import {
  HostConfigError,
  assertNoUnknownTemplate,
  deriveCredentialKey,
  expandTemplatesFor,
  extractTemplateRefs,
  resolveCredentialRefs,
  templateFor,
  templatedStringsOf,
  toUpstreamConfig,
  toUpstreamConfigInput,
  type HostValidate,
} from '../../src/host-config.ts'
import {
  CREDENTIAL_REF_PATTERN,
  RECONNECT_DEFAULTS,
  SERVER_DEFAULTS,
  SERVER_FIELD_NAMES,
  SERVER_NAME_PATTERN,
  TOOL_LOADING_MODES,
  isToolLoading,
  normalizeServerDef,
  type ServerDef,
  type StdioServerDef,
  type StreamableHttpServerDef,
} from '../../src/shared/defaults.ts'
import { credentialRefsInDefinition } from '../../src/upstream.js'
import {
  canonicalDoc,
  credentialRefsOf,
  hasCredentialTemplate,
  templatedValuesOf,
  validateDoc,
  type McpScopeDoc,
} from '../../src/shared/model.js'
import {
  MCP_CLIENT_KEY_PREFIX,
  MCP_SCOPE_ACTION_PATH,
  MCP_SCOPE_STATUS_PATH,
  MCP_SCOPE_TOOLS_PATH,
  type RuntimeActionKind,
  type RuntimeAuthorizationPhase,
  type RuntimeAuthorizationReason,
  type RuntimeErrorCode,
  type RuntimePhase,
} from '../../src/shared/wire.ts'

/** Credential token builder kept out of string literals (single source is templateFor). */
const token = (ref: string): string => templateFor(ref)

/** The real upstream host; only its pure validate() is exercised. */
const host = new McpClientHost(new Context())

/** A fresh ref set. */
function refs(...names: string[]): ReadonlySet<string> {
  return new Set(names)
}

/** A minimal stdio row. */
function stdio(overrides: Partial<StdioServerDef> = {}): StdioServerDef {
  return { serverName: 'alpha', transport: 'stdio', command: 'node', ...overrides }
}

/** A minimal http row. */
function http(overrides: Partial<StreamableHttpServerDef> = {}): StreamableHttpServerDef {
  return { serverName: 'beta', transport: 'streamable-http', url: 'https://mcp.example.test/mcp', ...overrides }
}

/** Read the code of a thrown HostConfigError (or undefined). */
function codeOf(run: () => unknown): string | undefined {
  try {
    run()
  } catch (error) {
    return error instanceof HostConfigError ? error.code : 'unexpected'
  }
  return undefined
}

function expectStdio(input: ReturnType<typeof toUpstreamConfigInput>): asserts input is Extract<ReturnType<typeof toUpstreamConfigInput>, { transport: 'stdio' }> {
  if (input.transport !== 'stdio') throw new Error('expected a stdio input')
}

describe('host config: document -> upstream mapping', () => {
  it('materializes every resolved default for a minimal stdio row', () => {
    const input = toUpstreamConfigInput(stdio(), refs())
    expectStdio(input)
    expect(input.serverName).toBe('alpha')
    expect(input.command).toBe('node')
    expect(input.args).toEqual([])
    expect(input.cwd).toBe('')
    expect(input.env).toEqual({})
    expect(input.toolCallTimeoutMs).toBe(60_000)
    expect(input.startupTimeoutMs).toBe(30_000)
    expect(input.closeTimeoutMs).toBe(5_000)
    expect(input.reconnect).toEqual(RECONNECT_DEFAULTS)
    expect(input.toolLoading).toBe('eager')
    expect(input.catalogDescriptionMaxLength).toBe(160)
    expect(input.maxInstructionBytes).toBe(32_768)
    expect(input.failOnStartupError).toBe(false)
    expect(input.expandTemplates).toBe(false)
  })

  it('materializes the http fields including a derived OAuth block', () => {
    const input = toUpstreamConfigInput(
      http({ headers: { Authorization: 'Bearer ' + token('TOKEN') }, oauth: { clientId: 'cid', scope: 'read' } }),
      refs('TOKEN'),
    )
    if (input.transport !== 'streamable-http') throw new Error('expected an http input')
    expect(input.url).toBe('https://mcp.example.test/mcp')
    expect(input.headers).toEqual({ Authorization: 'Bearer ' + token('TOKEN') })
    expect(input.expandTemplates).toBe(true)
    expect(input.oauth).toBeDefined()
    expect(input.oauth?.credentialKey).toBe(String(deriveCredentialKey('beta')))
    expect(input.oauth?.clientId).toBe('cid')
    expect(input.oauth?.scope).toBe('read')
  })

  it('keeps an explicit OAuth credential key and its budgets', () => {
    const input = toUpstreamConfigInput(
      http({ oauth: { credentialKey: 'mcp-client/mcp-scope-explicit', requestTimeoutMs: 1_234, authorizationTimeoutMs: 5_678 } }),
      refs(),
    )
    if (input.transport !== 'streamable-http') throw new Error('expected an http input')
    expect(input.oauth).toEqual({
      credentialKey: 'mcp-client/mcp-scope-explicit',
      requestTimeoutMs: 1_234,
      authorizationTimeoutMs: 5_678,
    })
  })

  it('passes explicit knobs through and merges the reconnect defaults', () => {
    const input = toUpstreamConfigInput(
      stdio({
        startupTimeoutMs: 1_000,
        closeTimeoutMs: 2_000,
        toolCallTimeoutMs: 3_000,
        toolLoading: 'on-demand',
        reconnect: { enabled: false },
      }),
      refs(),
    )
    expectStdio(input)
    expect(input.startupTimeoutMs).toBe(1_000)
    expect(input.closeTimeoutMs).toBe(2_000)
    expect(input.toolCallTimeoutMs).toBe(3_000)
    expect(input.toolLoading).toBe('on-demand')
    expect(input.reconnect).toEqual({ ...RECONNECT_DEFAULTS, enabled: false })
  })

  it('always mounts with failOnStartupError:false (ready must settle on a failed attempt)', () => {
    const input = toUpstreamConfigInput(stdio({ failOnStartupError: true }), refs())
    expectStdio(input)
    expect(input.failOnStartupError).toBe(false)
  })


  it('prefers the env map over legacy envKeys and warns', () => {
    const warn = vi.fn()
    const input = toUpstreamConfigInput(stdio({ env: { A: token('A') }, envKeys: ['B'] }), refs('A'), { warn })
    expectStdio(input)
    expect(input.env).toEqual({ A: token('A') })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('envKeys ignored'))
  })

  it('translates legacy header rows to header templates', () => {
    const input = toUpstreamConfigInput(
      http({ headers: [{ name: 'Authorization', ref: 'TOKEN' }] }),
      refs('TOKEN'),
    )
    if (input.transport !== 'streamable-http') throw new Error('expected an http input')
    expect(input.headers).toEqual({ Authorization: token('TOKEN') })
    expect(input.expandTemplates).toBe(true)
  })

  it('refuses duplicate legacy header names case-insensitively', () => {
    expect(codeOf(() => toUpstreamConfigInput(
      http({ headers: [{ name: 'Authorization', ref: 'A' }, { name: 'authorization', ref: 'B' }] }),
      refs('A', 'B'),
    ))).toBe('duplicate-header')
  })

  it('refuses malformed legacy refs and header names', () => {
    expect(codeOf(() => toUpstreamConfigInput(stdio({ envKeys: ['1BAD'] }), refs('1BAD')))).toBe('invalid-ref')
    expect(codeOf(() => toUpstreamConfigInput(
      http({ headers: [{ name: 'Bad Header', ref: 'A' }] }),
      refs('A'),
    ))).toBe('invalid-ref')
    expect(codeOf(() => toUpstreamConfigInput(
      http({ headers: [{ name: 'X-A', ref: 'BAD REF' }] }),
      refs('BAD REF'),
    ))).toBe('invalid-ref')
  })

  it('refuses a malformed template occurrence when expansion is enabled', () => {
    const error = (() => {
      try {
        toUpstreamConfigInput(stdio({ command: 'node', args: [token('OK'), 'literal ' + '${HOME}'] }), refs('OK'))
        return undefined
      } catch (caught) {
        return caught
      }
    })()
    expect(error).toBeInstanceOf(HostConfigError)
    expect((error as HostConfigError).code).toBe('invalid-template')
    expect((error as HostConfigError).message).toContain('args[1]')
  })

  it('asserts the caller-supplied ref set equals the token-derived set', () => {
    const def = stdio({ command: 'node ' + token('MISSING') })
    expect(codeOf(() => toUpstreamConfigInput(def, refs()))).toBe('invalid-template')
    expect(codeOf(() => toUpstreamConfigInput(stdio(), refs('EXTRA')))).toBe('invalid-template')
    expect(codeOf(() => toUpstreamConfigInput(def, refs('MISSING')))).toBeUndefined()
  })

  it('uses exactly ONE host.validate call and returns its resolved object', () => {
    const resolved = { transport: 'stdio', serverName: 'alpha' } as unknown as Config
    const validate = vi.fn<HostValidate['validate']>(() => resolved)
    const result = toUpstreamConfig(stdio(), refs(), { host: { validate } })
    expect(result).toBe(resolved)
    expect(validate).toHaveBeenCalledTimes(1)
    expect(validate.mock.calls[0]?.[1]).toEqual(['servers', 'alpha'])
  })

  it('wraps a host rejection into a fixed invalid-config code with the cause retained', () => {
    const cause = new TypeError('upstream detail')
    let caught: unknown
    try {
      toUpstreamConfig(stdio(), refs(), { host: { validate: () => { throw cause } } })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(HostConfigError)
    expect((caught as HostConfigError).code).toBe('invalid-config')
    expect((caught as HostConfigError).cause).toBe(cause)
  })

  it('pins the reconnect defaults against the installed host', () => {
    const validated = host.validate({ transport: 'stdio', serverName: 'pinned', command: 'node' }, ['servers', 'pinned'])
    expect(validated.reconnect).toEqual(RECONNECT_DEFAULTS)
    expect(validated.toolCallTimeoutMs).toBe(SERVER_DEFAULTS.toolCallTimeoutMs)
    expect(validated.closeTimeoutMs).toBe(SERVER_DEFAULTS.closeTimeoutMs)
    expect(validated.toolLoading).toBe(SERVER_DEFAULTS.toolLoading)
    expect(validated.catalogDescriptionMaxLength).toBe(SERVER_DEFAULTS.catalogDescriptionMaxLength)
    expect(validated.maxInstructionBytes).toBe(SERVER_DEFAULTS.maxInstructionBytes)
  })

  it('preserves unknown reconnect keys for validateDoc and lets the host refuse them', () => {
    const row = stdio()
    row.reconnect = { bogus: 1 } as never
    const input = toUpstreamConfigInput(row, refs())
    expect((input.reconnect as Record<string, unknown>).bogus).toBe(1)
    let caught: unknown
    try {
      toUpstreamConfig(row, refs(), { host })
    } catch (error) {
      caught = error
    }
    expect((caught as HostConfigError).code).toBe('invalid-config')
    expect(String((caught as HostConfigError).cause)).toContain('reconnect option')
  })

  it('reports templated fields in a stable order', () => {
    expect(templatedStringsOf(stdio({
      command: 'node',
      args: [token('A')],
      cwd: token('C'),
      env: { K: token('E') },
    }))).toEqual([
      ['node', 'command'],
      [token('A'), 'args[0]'],
      [token('C'), 'cwd'],
      [token('E'), 'env[K]'],
    ])
    expect(templatedStringsOf(stdio({ envKeys: ['LEGACY'] }))).toEqual([
      [token('LEGACY'), 'envKeys'],
      ['node', 'command'],
    ])
    expect(templatedStringsOf(http({ url: 'https://x/' + token('U'), headers: { 'X-A': token('H') } })))
      .toEqual([['https://x/' + token('U'), 'url'], [token('H'), 'headers[X-A]']])
    expect(templatedStringsOf(http({ headers: [{ name: 'X-A', ref: 'R' }] })))
      .toEqual([['https://mcp.example.test/mcp', 'url'], [token('R'), 'headers[X-A]']])
    // A row carrying BOTH the env map and a legacy envKeys list serializes only
    // the emitted map (the adapter ignores the legacy container); the old second
    // walker kept the ignored envKeys entry — that drift is gone.
    expect(templatedStringsOf(stdio({ env: { K: token('E') }, envKeys: ['LEGACY'] })))
      .toEqual([['node', 'command'], [token('E'), 'env[K]']])
  })

  it('derives expandTemplates from the emitted value space only', () => {
    expect(expandTemplatesFor(stdio())).toBe(false)
    expect(expandTemplatesFor(stdio({ command: 'echo ' + '${HOME}' }))).toBe(false)
    expect(expandTemplatesFor(stdio({ args: [token('A')] }))).toBe(true)
    expect(expandTemplatesFor(stdio({ envKeys: ['A'] }))).toBe(true)
    expect(expandTemplatesFor(http({ headers: [{ name: 'X-A', ref: 'A' }] }))).toBe(true)
    // The ignored legacy container cannot force expansion either.
    expect(expandTemplatesFor(stdio({ env: { K: 'plain' }, envKeys: ['A'] }))).toBe(false)
  })
})

describe('host config: credential keys', () => {
  it('derives the namespaced key and pins the reviewed examples', () => {
    expect(String(deriveCredentialKey('alpha'))).toBe('mcp-client/mcp-scope-8ed3f6ad685b959e')
    expect(String(deriveCredentialKey('GitHub'))).toBe('mcp-client/mcp-scope-f911e414cf6bdfc5')
    expect(String(deriveCredentialKey('My_Server'))).toBe('mcp-client/mcp-scope-7115d58347ed501b')
    expect(String(deriveCredentialKey('alpha')).startsWith(MCP_CLIENT_KEY_PREFIX)).toBe(true)
  })

  it('is deterministic, distinct and parseable for every legal server name', () => {
    const names = ['a', 'A_b-C', 'x'.repeat(32), 'alpha', 'GitHub']
    const keys = names.map((name) => String(deriveCredentialKey(name)))
    expect(new Set(keys).size).toBe(names.length)
    expect(String(deriveCredentialKey('alpha'))).toBe(String(deriveCredentialKey('alpha')))
    for (const key of keys) {
      expect(() => parseCredentialKey(key)).not.toThrow()
      expect(key.startsWith('mcp-client/mcp-scope-')).toBe(true)
    }
  })
})

describe('host config: the single template parser', () => {
  it('formats one credential token and refuses a malformed ref', () => {
    expect(templateFor('TOKEN')).toBe('${credential:TOKEN}')
    expect(codeOf(() => templateFor('1BAD'))).toBe('invalid-ref')
  })

  it('extracts refs in template order and ignores literal text', () => {
    expect(extractTemplateRefs('${credential:A}/x/${credential:B}')).toEqual(['A', 'B'])
    expect(extractTemplateRefs('plain ${HOME} text')).toEqual([])
    expect(extractTemplateRefs('${credential:1BAD}')).toEqual([])
  })

  it('rejects non-token occurrences and accepts exact tokens', () => {
    expect(() => assertNoUnknownTemplate('${credential:OK}', 'where')).not.toThrow()
    expect(codeOf(() => assertNoUnknownTemplate('${HOME}', 'where'))).toBe('invalid-template')
    expect(codeOf(() => assertNoUnknownTemplate('${credential:OK}${HOME}', 'where'))).toBe('invalid-template')
    expect(codeOf(() => assertNoUnknownTemplate('${x${credential:A}', 'where'))).toBe('invalid-template')
  })

  it('resolves refs through a provider and refuses missing/control-character values', async () => {
    const values = new Map<string, string>([['GOOD', 's3cret'], ['BLANK', ''], ['BAD', 'line1\nline2']])
    const credentials = {
      resolve: async (ref: CredentialRef) => {
        const value = values.get(String(ref))
        return value === undefined ? undefined : { value, source: 'test' }
      },
    }
    const resolved = await resolveCredentialRefs(['GOOD'], credentials)
    expect(resolved.get('GOOD')).toBe('s3cret')
    await expect(resolveCredentialRefs(['MISSING'], credentials)).rejects.toMatchObject({ code: 'invalid-ref' })
    await expect(resolveCredentialRefs(['BLANK'], credentials)).rejects.toMatchObject({ code: 'invalid-ref' })
    await expect(resolveCredentialRefs(['BAD'], credentials)).rejects.toMatchObject({ code: 'invalid-ref' })
    await expect(resolveCredentialRefs(['1BAD'], credentials)).rejects.toMatchObject({ code: 'invalid-ref' })
    // The rejection never carries the resolved value.
    await resolveCredentialRefs(['BAD'], credentials).catch((error: unknown) => {
      expect((error as Error).message).not.toContain('line1')
    })
  })
})

describe('defaults: normalizeServerDef', () => {
  it('ignores non-objects and structurally unusable rows', () => {
    expect(normalizeServerDef(null)).toBeUndefined()
    expect(normalizeServerDef('x')).toBeUndefined()
    expect(normalizeServerDef({ transport: 'stdio' })).toBeUndefined()
    expect(normalizeServerDef({ serverName: 's', transport: 'websocket' })).toBeUndefined()
    expect(normalizeServerDef({ serverName: 's', transport: 'stdio' })).toBeUndefined()
    expect(normalizeServerDef({ serverName: 's', transport: 'streamable-http' })).toBeUndefined()
  })

  it('materializes no defaults and drops unknown keys', () => {
    const row = normalizeServerDef({ serverName: 's', transport: 'stdio', command: 'node', surprise: true })
    expect(row).not.toBeUndefined()
    expect(row && 'toolCallTimeoutMs' in row).toBe(false)
    expect(row && 'startupTimeoutMs' in row).toBe(false)
    expect(row && 'connectTimeoutMs' in row).toBe(false)
    expect(row && 'surprise' in row).toBe(false)
  })

  it('prefers the env map over legacy envKeys and filters non-strings', () => {
    const withEnv = normalizeServerDef({ serverName: 's', transport: 'stdio', command: 'node', env: { A: 'x', B: 3 }, envKeys: ['OLD'], args: ['a', 3] })
    expect(withEnv).toMatchObject({ env: { A: 'x' }, args: ['a'] })
    expect(withEnv && 'envKeys' in withEnv).toBe(false)
    const legacy = normalizeServerDef({ serverName: 's', transport: 'stdio', command: 'node', envKeys: ['TOKEN', 2] })
    expect(legacy).toMatchObject({ envKeys: ['TOKEN'] })
  })

  it('normalizes the http row including headers and OAuth', () => {
    const map = normalizeServerDef({ serverName: 'h', transport: 'streamable-http', url: 'https://x', headers: { A: 'b' }, oauth: { clientId: 'cid', scope: 'read' } })
    expect(map).toMatchObject({ headers: { A: 'b' }, oauth: { clientId: 'cid', scope: 'read' } })
    const rows = normalizeServerDef({ serverName: 'h', transport: 'streamable-http', url: 'https://x', headers: [{ name: 'A', ref: 'R' }, { name: 1 }] })
    expect(rows).toMatchObject({ headers: [{ name: 'A', ref: 'R' }] })
    const emptyOauth = normalizeServerDef({ serverName: 'h', transport: 'streamable-http', url: 'https://x', oauth: {} })
    expect(emptyOauth && 'oauth' in emptyOauth).toBe(false)
  })

  it('keeps the known knob fields and drops the derived expandTemplates', () => {
    const row = normalizeServerDef({
      serverName: 's',
      transport: 'stdio',
      command: 'node',
      startupTimeoutMs: 1_000,
      closeTimeoutMs: 2_000,
      maxInstructionBytes: 4_096,
      catalogDescriptionMaxLength: 80,
      toolLoading: 'on-demand',
      failOnStartupError: false,
      expandTemplates: true,
    })
    expect(row).toMatchObject({
      startupTimeoutMs: 1_000,
      closeTimeoutMs: 2_000,
      maxInstructionBytes: 4_096,
      catalogDescriptionMaxLength: 80,
      toolLoading: 'on-demand',
      failOnStartupError: false,
    })
    expect(row && 'expandTemplates' in row).toBe(false)
    // A typo'd enum value survives for validateDoc to report.
    expect(normalizeServerDef({ serverName: 's', transport: 'stdio', command: 'node', toolLoading: 'lazy' }))
      .toMatchObject({ toolLoading: 'lazy' })
  })

  it('is idempotent', () => {
    const raw = { serverName: 's', transport: 'stdio', command: 'node', timeoutMs: 1000, envKeys: ['A'], reconnect: { enabled: false } }
    const once = normalizeServerDef(raw)
    const twice = normalizeServerDef(once)
    expect(twice).toEqual(once)
    expect(once).not.toBe(raw)
  })

  it('exposes the frozen identifier contracts', () => {
    expect(SERVER_NAME_PATTERN.test('A_b-1')).toBe(true)
    expect(SERVER_NAME_PATTERN.test('bad name')).toBe(false)
    expect(CREDENTIAL_REF_PATTERN.test('TOKEN_1')).toBe(true)
    expect(SERVER_FIELD_NAMES.toolCallTimeoutMs).toBe('toolCallTimeoutMs')
    expect(TOOL_LOADING_MODES).toEqual(['eager', 'on-demand'])
    expect(isToolLoading('eager')).toBe(true)
    expect(isToolLoading('lazy')).toBe(false)
  })
})

describe('wire contract: frozen paths and enums', () => {
  it('pins the three Fetch paths and the credential namespace prefix', () => {
    expect(MCP_SCOPE_STATUS_PATH).toBe('/api/mcp-scope.status')
    expect(MCP_SCOPE_ACTION_PATH).toBe('/api/mcp-scope.action')
    expect(MCP_SCOPE_TOOLS_PATH).toBe('/api/mcp-scope.tools')
    expect(MCP_CLIENT_KEY_PREFIX).toBe('mcp-client/')
  })

  it('lists every wire union member exactly once', () => {
    const phases: RuntimePhase[] = [
      'connected', 'connecting', 'reconnecting', 'waiting-credentials',
      'waiting-authorization', 'failed', 'stopped', 'disabled', 'unknown',
    ]
    const codes: RuntimeErrorCode[] = [
      'gave-up', 'reconnect-disabled', 'generation-stuck', 'forbidden', 'timeout',
      'spawn-failed', 'protocol', 'connection-failed', 'load', 'cleanup', 'conflict',
      'config', 'seam', 'invalid-credential',
    ]
    const reasons: RuntimeAuthorizationReason[] = ['missing', 'expired', 'binding', 'rejected', 'scope']
    const attemptPhases: RuntimeAuthorizationPhase[] = [
      'starting', 'waiting-browser', 'exchanging', 'committing', 'authorized', 'cancelled', 'failed',
    ]
    const actions: RuntimeActionKind[] = [
      'connect', 'disconnect', 'restart', 'test', 'authorize', 'cancel-authorization', 'sign-out',
    ]
    for (const list of [phases, codes, reasons, attemptPhases, actions]) {
      expect(new Set(list).size).toBe(list.length)
    }
    expect(phases).toHaveLength(9)
    expect(actions).toHaveLength(7)
  })
})

/** Resolve one document row through the adapter + the real host. */
function resolveParity(def: ServerDef) {
  return toUpstreamConfig(def, credentialRefsInDefinition(def), { host })
}

const parityStdio = (extra: Partial<StdioServerDef> = {}): StdioServerDef => ({
  serverName: 'files',
  transport: 'stdio',
  command: '/usr/bin/mcp-files',
  ...extra,
})

const parityHttp = (extra: Partial<Extract<ServerDef, { transport: 'streamable-http' }>> = {}): ServerDef => ({
  serverName: 'github',
  transport: 'streamable-http',
  url: 'https://mcp.example.com/github',
  ...extra,
})

/** One literal shell-brace expression (never a credential token). */
const LITERAL_BRACES = '/usr/bin/mcp-' + '${HOME}'
/** One literal credential-shaped but invalid occurrence. */
const INVALID_TOKEN = '${credential:1BAD}'

describe('document -> upstream config adapter', () => {
  it('host.validate accepts the adapted config; defaults are the single shared table', () => {
    const config = resolveParity(parityStdio())
    expect(config.transport).toBe('stdio')
    // The four exposed knobs + the upstream materialized defaults come from
    // SERVER_DEFAULTS, and the real host agrees with every value.
    expect(config.toolCallTimeoutMs).toBe(SERVER_DEFAULTS.toolCallTimeoutMs)
    expect(config.startupTimeoutMs).toBe(SERVER_DEFAULTS.startupTimeoutMs)
    expect(config.closeTimeoutMs).toBe(SERVER_DEFAULTS.closeTimeoutMs)
    expect(config.toolLoading).toBe(SERVER_DEFAULTS.toolLoading)
    expect(config.catalogDescriptionMaxLength).toBe(SERVER_DEFAULTS.catalogDescriptionMaxLength)
    expect(config.maxInstructionBytes).toBe(SERVER_DEFAULTS.maxInstructionBytes)
    expect(config.failOnStartupError).toBe(false)
    expect(config.expandTemplates).toBe(false)
    expect(config.reconnect).toEqual(RECONNECT_DEFAULTS)
    if (config.transport !== 'stdio') throw new Error('expected a stdio config')
    expect(config.args).toEqual([...SERVER_DEFAULTS.args])
    expect(config.cwd).toBe(SERVER_DEFAULTS.cwd)
    expect(config.env).toEqual({ ...SERVER_DEFAULTS.env })
    // expandTemplates is DERIVED from the content, never stored in the document.
    const templated = normalizeServerDef({
      serverName: 'files',
      transport: 'stdio',
      command: '/usr/bin/mcp-files',
      env: { FILES_TOKEN: templateFor('FILES_TOKEN') },
    })!
    expect(resolveParity(templated).expandTemplates).toBe(true)
  })

  it('maps the four exposed fields and merges the reconnect defaults', () => {
    const config = resolveParity(
      parityStdio({
        toolCallTimeoutMs: 1_234,
        startupTimeoutMs: 2_500,
        closeTimeoutMs: 700,
        toolLoading: 'on-demand',
        reconnect: { maxAttempts: 2 },
      }),
    )
    expect(config.toolCallTimeoutMs).toBe(1_234)
    expect(config.startupTimeoutMs).toBe(2_500)
    expect(config.closeTimeoutMs).toBe(700)
    expect(config.toolLoading).toBe('on-demand')
    expect(config.reconnect).toEqual({ ...RECONNECT_DEFAULTS, maxAttempts: 2 })
  })

  it('translates legacy fields at read time without mutating the document', () => {
    const legacy = {
      serverName: 'legacy',
      transport: 'stdio',
      command: '/usr/bin/mcp-legacy',
      envKeys: ['LEGACY_TOKEN'],
      timeoutMs: 5_000,
    }
    const snapshot = JSON.stringify(legacy)
    const doc = canonicalDoc({ servers: [legacy], overrides: {} })
    const row = doc.servers[0] as StdioServerDef
    // envKeys stays a legacy container on the document row; the adapter rewrites it.
    expect(row.envKeys).toEqual(['LEGACY_TOKEN'])
    expect(JSON.stringify(legacy)).toBe(snapshot)
    // The adapter is ALSO callable on a raw legacy row (before canonicalDoc): it
    // then translates the same forms itself and warns exactly once per form,
    // naming fields/refs only (never values).
    const raw = legacy as unknown as ServerDef
    const warns: string[] = []
    const input = toUpstreamConfigInput(raw, credentialRefsInDefinition(raw), {
      warn: (message) => void warns.push(message),
    })
    expect(input.toolCallTimeoutMs).toBe(5_000)
    expect(input.transport === 'stdio' ? input.env : {}).toEqual({
      LEGACY_TOKEN: templateFor('LEGACY_TOKEN'),
    })
    expect(input.expandTemplates).toBe(true)
    expect(warns.filter((message) => message.includes('timeoutMs translated'))).toHaveLength(1)
    expect(warns.filter((message) => message.includes('legacy envKeys row translated'))).toHaveLength(1)
    // Both names present: the new one wins and the alias is not warned about.
    const both = normalizeServerDef({ ...legacy, toolCallTimeoutMs: 9_000 })!
    const bothWarns: string[] = []
    const bothInput = toUpstreamConfigInput(both, credentialRefsInDefinition(both), {
      warn: (message) => void bothWarns.push(message),
    })
    expect(bothInput.toolCallTimeoutMs).toBe(9_000)
    expect(bothWarns.some((message) => message.includes('timeoutMs'))).toBe(false)
  })

  it('refuses the same names, refs and bounds the document refuses', () => {
    const cases: Array<{ def: ServerDef; docError: RegExp; hostError: RegExp }> = [
      {
        def: parityStdio({ serverName: 'has space' }),
        docError: /name must match/,
        hostError: /server name must match/,
      },
      {
        def: parityStdio({ envKeys: ['1BAD'] }),
        docError: /env key "1BAD"/,
        hostError: /not a POSIX identifier/,
      },
      {
        def: parityStdio({ envKeys: ['TOKEN'], command: LITERAL_BRACES }),
        docError: /is not a template token/,
        hostError: /is not a template token/,
      },
      {
        def: parityStdio({ reconnect: { maxAttempts: 0 } }),
        docError: /maxAttempts must be a positive integer/,
        hostError: /reconnect|maxAttempts|positive|no less than 1/,
      },
      {
        def: parityStdio({ startupTimeoutMs: 0 }),
        docError: /startupTimeoutMs must be an integer/,
        hostError: /startupTimeoutMs|no less than 1/,
      },
      {
        def: parityStdio({ toolLoading: 'sometimes' as never }),
        docError: /toolLoading must be one of/,
        hostError: /toolLoading/,
      },
    ]
    for (const { def, docError, hostError } of cases) {
      const doc: McpScopeDoc = { servers: [def], overrides: {} }
      expect(validateDoc(doc).join('; '), 'document refusal for ' + def.serverName).toMatch(docError)
      // The mounted host is the mount-time authority and refuses the same input:
      // either the adapter throws first (HostConfigError) or validate does.
      let message = ''
      try {
        resolveParity(def)
        throw new Error('expected the adapter to refuse ' + def.serverName)
      } catch (error) {
        const cause = error instanceof Error ? String((error as { cause?: unknown }).cause ?? '') : ''
        message = error instanceof HostConfigError ? error.code + ' ' + error.message + ' ' + cause : String(error)
      }
      expect(message).toMatch(hostError)
      expect(message).not.toMatch(/expected the adapter/)
    }
  })

  it('refuses oauth beside an Authorization header and malformed or foreign credential keys', () => {
    const conflict = parityHttp({ oauth: {}, headers: [{ name: 'Authorization', ref: 'TOKEN' }] })
    const modernConflict = parityHttp({ oauth: { clientId: 'cid' }, headers: { authorization: token('TOKEN') } })
    for (const row of [conflict, modernConflict]) {
      expect(validateDoc({ servers: [row], overrides: {} }).join('; '))
        .toMatch(/oauth and an Authorization header cannot be configured together/)
      expect(() => resolveParity(row)).toThrow(/OAuth and an Authorization header|rejected the resolved configuration/)
    }
    expect(codeOf(() => resolveParity(conflict))).toBe('invalid-config')
    let conflictError: unknown
    try {
      resolveParity(modernConflict)
    } catch (caught) {
      conflictError = caught
    }
    expect(conflictError).toBeInstanceOf(HostConfigError)
    expect((conflictError as HostConfigError).code).toBe('invalid-config')
    expect(String((conflictError as HostConfigError).cause)).toContain('Authorization header')

    const malformed = parityHttp({ oauth: { credentialKey: 'Bad Key' } })
    expect(validateDoc({ servers: [malformed], overrides: {} }).join('; ')).toMatch(/oauth.credentialKey must match/)
    let error: unknown
    try {
      resolveParity(malformed)
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(HostConfigError)
    expect((error as HostConfigError).code).toBe('invalid-config')
    for (const credentialKey of ['not-a-key', 'mcp-client/Bad', 'mcp-client/other']) {
      expect(codeOf(() => toUpstreamConfigInput(http({ oauth: { credentialKey } }), refs())), credentialKey).toBe('invalid-config')
    }

    // OAuth on stdio is refused by both layers too.
    const stdioOauth = { ...parityStdio(), oauth: {} } as unknown as ServerDef
    expect(validateDoc({ servers: [stdioOauth], overrides: {} }).join('; '))
      .toMatch(/oauth is supported only on streamable-http/)
    expect(() => resolveParity(stdioOauth)).toThrow(/OAuth is supported only on streamable-http/)
    expect(codeOf(() => resolveParity(stdioOauth))).toBe('unsupported-oauth')
  })

  it('keeps literal braces only when no credential token forces template expansion', () => {
    // Documented deviation from the official manager: a server with no token at
    // all keeps a literal brace expression (the official manager expands
    // unconditionally and would refuse it).
    const literal = parityStdio({ command: LITERAL_BRACES })
    expect(validateDoc({ servers: [literal], overrides: {} })).toEqual([])
    const config = resolveParity(literal)
    expect(config.expandTemplates).toBe(false)
    expect(config.transport === 'stdio' ? config.command : '').toBe(LITERAL_BRACES)
    // As soon as one token exists, the host refuses a non-token occurrence —
    // which is exactly the trap validateDoc rejects before a write.
    const trapped = parityStdio({ envKeys: ['TOKEN'], command: LITERAL_BRACES })
    expect(() => resolveParity(trapped)).toThrow(/is not a template token/)
    // A credential-shaped occurrence that is not a valid token is refused by the
    // parser once expansion is on (a valid token elsewhere in the row).
    const invalid = parityStdio({ env: { A: INVALID_TOKEN, B: templateFor('TOKEN') } })
    expect(() => resolveParity(invalid)).toThrow(/is not a template token/)
  })

  it('never materializes a credential VALUE into the config input', () => {
    const def = parityStdio({ env: { FILES_TOKEN: templateFor('FILES_TOKEN'), LITERAL: 'plain-value' } })
    const input = toUpstreamConfigInput(def, credentialRefsInDefinition(def))
    // The adapter is pure: it does not resolve credentials at all.
    expect(input.transport).toBe('stdio')
    const env = (input.transport === 'stdio' ? input.env : {}) ?? {}
    expect(env.FILES_TOKEN).toBe(templateFor('FILES_TOKEN'))
    // No resolved credential value can appear because the adapter never reads one.
    expect(JSON.stringify(input)).not.toContain('sk-live-')
    // And template parsing is the one shared grammar.
    expect(extractTemplateRefs(env.FILES_TOKEN!)).toEqual(['FILES_TOKEN'])
    expect(templatedStringsOf(def).some(([value]) => value === templateFor('FILES_TOKEN'))).toBe(true)
  })
})

describe('credentials diagnostics SEC-02 parity', () => {
  const badValue = 'token-with\r\n-injection'

  it('rejects CR/LF/NUL credential values by ref only and never echoes the value', async () => {
    await expect(
      resolveCredentialRefs(['TOKEN'], { resolve: async () => ({ value: badValue, source: 'test' }) }),
    ).rejects.toMatchObject({ name: 'HostConfigError', code: 'invalid-ref' })
    let message = ''
    try {
      await resolveCredentialRefs(['TOKEN'], { resolve: async () => ({ value: badValue, source: 'test' }) })
    } catch (error) {
      message = String(error)
    }
    expect(message).toContain('TOKEN')
    expect(message).not.toContain(badValue)
    // A missing ref is refused the same way.
    await expect(
      resolveCredentialRefs(['MISSING'], { resolve: async () => undefined }),
    ).rejects.toThrow(/is not configured/)
  })

  it('rejects a rotated bad value on the next resolution (no preflight TOCTOU cache)', async () => {
    let calls = 0
    const provider = {
      resolve: async () => {
        calls += 1
        return calls === 1 ? { value: 'good-value', source: 'test' } : { value: badValue, source: 'test' }
      },
    }
    const first = await resolveCredentialRefs(['TOKEN'], provider)
    expect(first.get('TOKEN')).toBe('good-value')
    await expect(resolveCredentialRefs(['TOKEN'], provider)).rejects.toMatchObject({ code: 'invalid-ref' })
    expect(calls).toBe(2)
  })

  it('bounds the credential-ref grammar the document and the adapter share', () => {
    expect(() => credentialRefsInDefinition(parityStdio({ envKeys: ['1BAD'] }))).toThrow(HostConfigError)
    expect(() => templateFor('1BAD')).toThrow(HostConfigError)
    expect(templateFor('TOKEN')).toBe('${credential:TOKEN}')
  })
})

describe('ONE credential-template value space (model <-> host adapter parity)', () => {
  /**
   * Representative rows covering EVERY templated field and both container
   * forms: stdio command/args/cwd/env map + legacy envKeys, and http url/header
   * map + legacy {name,ref} header rows.
   */
  const rows: ServerDef[] = [
    {
      serverName: 'stdio-modern',
      transport: 'stdio',
      command: '/usr/bin/' + templateFor('CMD_TOKEN'),
      args: ['--flag', templateFor('ARG_TOKEN')],
      cwd: templateFor('CWD_TOKEN'),
      env: { TOKEN: templateFor('ENV_TOKEN'), PLAIN: 'plain-value' },
    },
    {
      serverName: 'stdio-legacy',
      transport: 'stdio',
      command: 'node',
      envKeys: ['LEGACY_A', 'LEGACY_B'],
    },
    {
      serverName: 'http-modern',
      transport: 'streamable-http',
      url: 'https://x/' + templateFor('URL_TOKEN'),
      headers: { Authorization: 'Bearer ' + templateFor('HDR_TOKEN') },
    },
    {
      serverName: 'http-legacy',
      transport: 'streamable-http',
      url: 'https://x',
      headers: [{ name: 'Authorization', ref: 'HDR_ROW' }],
    },
    {
      // Non-canonical drift probe: BOTH containers on one row. The adapter (and
      // so the browser walker) must agree that the map wins and the legacy list
      // is ignored — the old walkers disagreed here (the latent drift).
      serverName: 'stdio-both',
      transport: 'stdio',
      command: 'node',
      env: { KEPT: templateFor('MAP_REF') },
      envKeys: ['IGNORED_REF'],
    },
  ]

  it('enumerates every templated field identically from both entry points', () => {
    for (const def of rows) {
      // model.ts re-exports the shared walker under the document-model names.
      const modelValues = templatedValuesOf(def).map(({ field, value }) => ({ field, value }))
      const hostValues = templatedStringsOf(def).map(([value, field]) => ({ field, value }))
      expect(hostValues, def.serverName).toEqual(modelValues)
    }
  })

  it('derives identical refs and identical expansion from both entry points', () => {
    for (const def of rows) {
      const modelRefs = credentialRefsOf(def)
      const hostRefs = [...new Set(templatedStringsOf(def).flatMap(([value]) => extractTemplateRefs(value)))]
      expect(hostRefs, def.serverName).toEqual(modelRefs)
      // The adapter's own pre-mount ref set (upstream.ts) reads the same walk.
      expect([...credentialRefsInDefinition(def)], def.serverName).toEqual(modelRefs)
      // Expansion detection: model-side (over the shared value space) == the
      // host wrapper == "a token exists in the emitted refs".
      const modelExpanded = templatedValuesOf(def).some(({ value }) => hasCredentialTemplate(value))
      expect(expandTemplatesFor(def), def.serverName).toBe(modelExpanded)
      expect(expandTemplatesFor(def), def.serverName).toBe(credentialRefsInDefinition(def).size > 0)
    }
  })

  it('never counts the ignored legacy container from either side', () => {
    const drift = rows.find((def) => def.serverName === 'stdio-both') as StdioServerDef
    expect(credentialRefsOf(drift)).toEqual(['MAP_REF'])
    expect([...credentialRefsInDefinition(drift)]).toEqual(['MAP_REF'])
    expect(expandTemplatesFor(drift)).toBe(true)
    // Same row without a token in the EMITTED space: neither side may let the
    // ignored envKeys list turn expansion on or invent a ref.
    const noToken: StdioServerDef = { ...drift, env: { KEPT: 'plain' } }
    expect(expandTemplatesFor(noToken)).toBe(false)
    expect(credentialRefsOf(noToken)).toEqual([])
    expect([...credentialRefsInDefinition(noToken)]).toEqual([])
  })
})
