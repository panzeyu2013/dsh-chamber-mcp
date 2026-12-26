import { describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { fakeManager, mountRoutes, type RegisteredRoute } from '../support/route-kit.js'
import type { ManagerHandle } from '../../src/manager.js'
import {
  createHostEnvironmentReader,
  createHostImporter,
  type HostImportPorts,
  type HostImportOutcome,
  type HostImporter,
} from '../../src/import-host.js'
import { MCP_SCOPE_IMPORTS_PATH, type McpScopeRouteOptions } from '../../src/routes.js'
import { IMPORT_LIMITS, importUtf8Bytes, isImportScanView } from '../../src/shared/import-rules.js'
import { MCP_SCOPE_STATUS_PATH, type ImportItemView, type ImportScanView } from '../../src/shared/wire.js'
import { CLAUDE_PATH, CODEX_PATH, createImportWorld, type ImportWorldOptions } from '../support/import-fixture.js'
import { makeLogger, type CapturingLogger } from '../support/fixture-kit.ts'
import { bootManager, waitFor } from '../support/manager-kit.ts'
import { resetCleanupLatchesForTests, seedAbsentRowCleanupForTests } from '../../src/manager.js'

async function mount(routeOptions: McpScopeRouteOptions = {}, logger: CapturingLogger = makeLogger()) {
  return (await mountRoutes(fakeManager(), { routeOptions, logger })).routes
}

async function mountRoute(manager: ManagerHandle, routeOptions: McpScopeRouteOptions): Promise<RegisteredRoute> {
  const { routes } = await mountRoutes(manager, { routeOptions })
  const route = routes.get(MCP_SCOPE_IMPORTS_PATH)
  if (route === undefined) throw new Error('import route was not registered')
  return route
}

const importUrl = (query = ''): string => 'http://local' + MCP_SCOPE_IMPORTS_PATH + query
const getImport = (routes: Map<string, RegisteredRoute>, query = ''): Promise<Response> => {
  const route = routes.get(MCP_SCOPE_IMPORTS_PATH)
  if (route === undefined) throw new Error('import route not registered')
  return route.fetch(new Request(importUrl(query)))
}

const viewOf = (workspaceIds: readonly string[] = []): ImportScanView => ({
  v: 1,
  workspaceIds,
  sources: [
    { kind: 'codex', path: CODEX_PATH, state: 'missing' },
    { kind: 'claude-code', path: CLAUDE_PATH, state: 'missing' },
  ],
})

describe('host import scan route', () => {
  it('registers GET /api/mcp-scope.imports with the buffered carrier and never 404s when unconfigured', async () => {
    const routes = await mount()
    const route = routes.get(MCP_SCOPE_IMPORTS_PATH)
    expect(route?.methods).toEqual(['GET'])
    expect(route?.requestBody).toBe('buffered')
    const response = await getImport(routes)
    expect(response.status).toBe(503)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual({
      ok: false,
      error: { code: 'unavailable', message: 'import scan is unavailable' },
    })
  })

  it('rejects a GET body/content-length as a fixed 400 without invoking the importer', async () => {
    const scan = vi.fn(async () => ({ ok: true as const, value: viewOf() }))
    const routes = await mount({ importHost: { scan } })
    const cases: { body?: string; headers?: Headers }[] = [
      { body: 'x' },
      { headers: new Headers({ 'content-length': '1' }) },
      { headers: new Headers({ 'transfer-encoding': 'chunked' }) },
    ]
    for (const init of cases) {
      const request = {
        method: 'GET',
        url: importUrl(),
        headers: init.headers ?? new Headers(),
        body: init.body ?? null,
      } as unknown as Request
      const response = await routes.get(MCP_SCOPE_IMPORTS_PATH)!.fetch(request)
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({
        ok: false,
        error: { code: 'bad-request', message: 'invalid import scan request' },
      })
    }
    expect(scan).not.toHaveBeenCalled()
  })

  it('rejects any query parameter as a fixed 400 without invoking the importer', async () => {
    const scan = vi.fn(async () => ({ ok: true as const, value: viewOf() }))
    const routes = await mount({ importHost: { scan } })
    for (const query of ['?x=1', '?', '?server=x']) {
      const response = await getImport(routes, query)
      expect(response.status).toBe(400)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(await response.json()).toEqual({
        ok: false,
        error: { code: 'bad-request', message: 'invalid import scan request' },
      })
    }
    expect(scan).not.toHaveBeenCalled()
  })

  it('serves the scan view through the no-store envelope with HTTP 200', async () => {
    const view = viewOf(['ws-1'])
    const routes = await mount({ importHost: { scan: async () => ({ ok: true, value: view }) } })
    const response = await getImport(routes)
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual({ ok: true, value: view })
  })

  it('maps importer failure codes to 413/503/500 and never throws or leaks raw error text', async () => {
    const logger = makeLogger()
    for (const [code, status] of [['too-many', 413], ['unavailable', 503], ['internal', 500]] as const) {
      const routes = await mount({ importHost: { scan: async () => ({ ok: false, code }) } }, logger)
      const response = await getImport(routes)
      expect(response.status).toBe(status)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(await response.json()).toEqual({
        ok: false,
        error: {
          code,
          message: code === 'too-many' ? 'import scan result exceeds limits' : code === 'unavailable' ? 'import scan is unavailable' : 'import scan failed',
        },
      })
    }
    const throwing: HostImporter = {
      scan: async () => {
        throw new Error('RAW_ERROR_SECRET_CANARY')
      },
    }
    const routes = await mount({ importHost: throwing }, logger)
    const response = await getImport(routes)
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({
      ok: false,
      error: { code: 'internal', message: 'import scan failed' },
    })
    expect(logger.lines.map((line) => line.message).join(String.fromCharCode(10))).not.toContain('RAW_ERROR_SECRET_CANARY')

    const malformed = await mount({
      importHost: { scan: async () => ({ ok: true as const, value: { v: 1 } as never }) },
    })
    const malformedResponse = await getImport(malformed)
    expect(malformedResponse.status).toBe(500)
    expect(await malformedResponse.json()).toEqual({
      ok: false,
      error: { code: 'internal', message: 'import scan failed' },
    })

    const unknownCode = await mount({
      importHost: { scan: async () => ({ ok: false as const, code: 'weird' as never }) },
    })
    const unknownResponse = await getImport(unknownCode)
    expect(unknownResponse.status).toBe(500)
    expect(await unknownResponse.json()).toEqual({
      ok: false,
      error: { code: 'internal', message: 'import scan failed' },
    })
  })

  it('keeps the digest stable across route re-registration with the same apply-closure importer', async () => {
    const world = createImportWorld({
      files: { [CODEX_PATH]: '[mcp_servers.a]' + String.fromCharCode(10) + 'command = "node"' },
    })
    const importHost = createHostImporter(world.ports)
    const firstRoute = await mount({ importHost })
    const secondRoute = await mount({ importHost })
    const first = await getImport(firstRoute)
    const second = await getImport(secondRoute)
    const firstBody = (await first.json()) as { ok: true; value: ImportScanView }
    const secondBody = (await second.json()) as { ok: true; value: ImportScanView }
    const firstItem = firstBody.value.sources[0]?.state === 'read' ? firstBody.value.sources[0].servers[0] : undefined
    const secondItem = secondBody.value.sources[0]?.state === 'read' ? secondBody.value.sources[0].servers[0] : undefined
    expect(firstItem?.digest).toBeDefined()
    expect(secondItem?.digest).toBe(firstItem?.digest)
  })

  it('leaves dispatch through the existing routes alive after an import request error', async () => {
    const routes = await mount()
    const bad = await getImport(routes, '?x=1')
    expect(bad.status).toBe(400)
    const statusRoute = routes.get(MCP_SCOPE_STATUS_PATH)
    if (statusRoute === undefined) throw new Error('status route missing')
    const status = await statusRoute.fetch(new Request('http://local' + MCP_SCOPE_STATUS_PATH))
    expect(status.status).toBe(200)
    expect(status.headers.get('cache-control')).toBe('no-store')
  })

  it('maps injected port failures: document/registry/reserved -> 503, managed fail-open, workspace too-many -> 413', async () => {
    const baseWorld = createImportWorld({ files: {} })
    const base = baseWorld.ports
    const make = async (patch: Partial<typeof base>): Promise<Map<string, RegisteredRoute>> =>
      mount({
        importHost: createHostImporter({
          ...base,
          getDoc: () => baseWorld.doc,
          workspaceRegistry: { list: () => [] },
          reservedRuntimeNames: () => [],
          ...patch,
        }),
      })
    const docFail = await make({ getDoc: () => { throw new Error('doc') } })
    expect((await getImport(docFail)).status).toBe(503)
    const registryFail = await make({ workspaceRegistry: { list: () => { throw new Error('registry') } } })
    expect((await getImport(registryFail)).status).toBe(503)
    const reservedFail = await make({ reservedRuntimeNames: () => { throw new Error('reserved') } })
    expect((await getImport(reservedFail)).status).toBe(503)
    const managedFail = await make({ managedNames: () => { throw new Error('managed') } })
    expect((await getImport(managedFail)).status).toBe(200)
    const tooMany = await make({ workspaceRegistry: { list: () => Array.from({ length: 1025 }, (_, index) => ({ id: 'w' + String(index) })) } })
    expect((await getImport(tooMany)).status).toBe(413)
  })
})

function spyManager(): {
  manager: ManagerHandle
  runtimeStatus: ReturnType<typeof vi.fn>
  methods: Record<string, ReturnType<typeof vi.fn>>
} {
  const methods: Record<string, ReturnType<typeof vi.fn>> = {
    reconcile: vi.fn(),
    dispose: vi.fn(async () => {}),
    toolList: vi.fn(() => undefined),
    connect: vi.fn(async () => { throw new Error('must not connect') }),
    disconnect: vi.fn(async () => { throw new Error('must not disconnect') }),
    restart: vi.fn(async () => { throw new Error('must not restart') }),
    test: vi.fn(async () => { throw new Error('must not test') }),
    waitForChange: vi.fn(async () => {}),
    authorize: vi.fn(async () => { throw new Error('must not authorize') }),
    cancelAuthorization: vi.fn(async () => { throw new Error('must not cancel') }),
    signOut: vi.fn(async () => { throw new Error('must not sign out') }),
    runAction: vi.fn(async () => { throw new Error('must not run action') }),
  }
  const runtimeStatus = vi.fn(() => ({ v: 1, at: 0, servers: [{ name: 'orphan-row' }] }))
  const manager = { ...methods, runtimeStatus } as unknown as ManagerHandle
  return { manager, runtimeStatus, methods }
}

async function scanRoute(route: RegisteredRoute): Promise<ImportScanView> {
  const response = await route.fetch(new Request('http://local' + MCP_SCOPE_IMPORTS_PATH))
  expect(response.status).toBe(200)
  const body = (await response.json()) as { ok: true; value: ImportScanView }
  expect(body.ok).toBe(true)
  return body.value
}

describe('host import apply/route precheck integration', () => {
  it('injects live doc rows, official names and manager runtimeStatus names as exact name-taken blockers', async () => {
    const world = createImportWorld({
      files: {
        [CODEX_PATH]: ['[mcp_servers.taken]', 'command = "node"', '[mcp_servers.official]', 'command = "node"', '[mcp_servers.orphan-row]', 'command = "node"', '[mcp_servers.fresh]', 'command = "node"', '[mcp_servers.stay]', 'command = "node"'].join(String.fromCharCode(10)),
      },
      doc: {
        servers: [{ serverName: 'taken', transport: 'stdio', command: 'old' }],
        overrides: {},
        disabled: {},
      },
      managedNames: ['official'],
    })
    const { manager, runtimeStatus, methods } = spyManager()
    const ports: HostImportPorts = {
      ...world.ports,
      getDoc: () => world.doc,
      managedNames: () => ['official'],
      reservedRuntimeNames: () =>
        (runtimeStatus() as { servers: Array<{ name: string }> }).servers.map((server) => server.name),
      workspaceRegistry: { list: () => [] },
    }
    const route = await mountRoute(manager, { importHost: createHostImporter(ports) })
    const first = await scanRoute(route)
    expect(itemNamed(first, 'taken')).toMatchObject({ blocked: { kind: 'name-taken', detail: 'taken' } })
    expect(itemNamed(first, 'official')).toMatchObject({ blocked: { kind: 'name-taken', detail: 'official' } })
    expect(itemNamed(first, 'orphan-row')).toMatchObject({ blocked: { kind: 'name-taken', detail: 'orphan-row' } })
    expect(itemNamed(first, 'fresh').definition).toEqual({ transport: 'stdio', command: 'node' })
    expect(itemNamed(first, 'stay').digest).toBe(itemNamed(await scanRoute(route), 'stay').digest)
    expect(runtimeStatus).toHaveBeenCalledTimes(2)
    for (const method of Object.values(methods)) expect(method).not.toHaveBeenCalled()

    // A row added after the preview is caught by the forced second scan.
    world.doc.servers.push({ serverName: 'fresh', transport: 'stdio', command: 'added' })
    const second = await scanRoute(route)
    expect(itemNamed(second, 'fresh')).toMatchObject({ blocked: { kind: 'name-taken', detail: 'fresh' } })

    // A rebuilt importer keeps stable ids but produces fresh digests (old picks stale).
    const rebuiltRoute = await mountRoute(manager, { importHost: createHostImporter(ports) })
    const rebuilt = await scanRoute(rebuiltRoute)
    expect(itemNamed(rebuilt, 'stay').id).toBe(itemNamed(first, 'stay').id)
    expect(itemNamed(rebuilt, 'stay').digest).not.toBe(itemNamed(first, 'stay').digest)
  })

  it('reconciles an imported document through the real manager and publishes/revokes the seat capture', async () => {
    const booted = await bootManager({ seat: { readyStatus: { state: 'connected', toolCount: 0, connectedAt: 0 } } })
    try {
      booted.setDoc({
        servers: [{ serverName: 'imported', transport: 'stdio', command: 'node' }],
        overrides: { 'ws-a': { imported: true } },
      })
      booted.manager.reconcile()
      const seat = await booted.waitSeat('imported')
      await waitFor(() => booted.manager.runtimeStatus('imported').servers[0]?.phase === 'connected', 'imported seat connected')
      seat.setCapture({ tools: new Map(), sections: [], resources: new Map(), truncated: false, version: 1 })
      await waitFor(() => booted.applier.captures.has('imported'), 'published imported capture')
      expect(seat.configs).toHaveLength(1)
      expect(booted.manager.runtimeStatus().servers.map((server) => server.name)).toContain('imported')
      expect(booted.applier.reconciles).toBeGreaterThan(0)

      booted.setDoc({ servers: [], overrides: { 'ws-a': {} } })
      booted.manager.reconcile()
      await waitFor(() => !booted.applier.captures.has('imported'), 'revoked imported capture')
      expect(booted.manager.runtimeStatus().servers.some((server) => server.name === 'imported')).toBe(false)
    } finally {
      await booted.dispose()
    }
  })

  it('exposes process-wide cleanup-latch names even when no current record remains', async () => {
    seedAbsentRowCleanupForTests('latched-import-name')
    const booted = await bootManager()
    try {
      expect(booted.manager.cleanupLatchNames?.()).toContain('latched-import-name')
    } finally {
      await booted.dispose()
      resetCleanupLatchesForTests()
    }
  })

  it('reads the launchEnvironment process layer and falls back only on missing service/access errors', () => {
    const calls: unknown[][] = []
    const reader = createHostEnvironmentReader(
      () => ({ getFrom: (...args: unknown[]) => { calls.push(args); return { value: 'from-service' } } }),
      () => 'from-fallback',
    )
    expect(reader('CODEX_HOME')).toBe('from-service')
    expect(calls).toEqual([['CODEX_HOME', ['process']]])
    expect(createHostEnvironmentReader(() => ({ getFrom: () => undefined }), () => 'from-fallback')('CLAUDE_CONFIG_DIR')).toBeUndefined()
    // A malformed service without getFrom is not a fallback: no value is read.
    expect(createHostEnvironmentReader(() => ({}), () => 'from-fallback')('CODEX_HOME')).toBeUndefined()
    expect(createHostEnvironmentReader(() => ({ get getFrom() { throw new Error('denied') } }), () => 'from-fallback')('CODEX_HOME')).toBe('from-fallback')
    expect(createHostEnvironmentReader(() => ({ getFrom: () => { throw new Error('denied') } }), () => 'from-fallback')('X')).toBe('from-fallback')
    expect(createHostEnvironmentReader(() => { throw new Error('absent') }, () => 'from-fallback')('X')).toBe('from-fallback')
    expect(createHostEnvironmentReader(() => undefined, () => 'from-fallback')('X')).toBe('from-fallback')
  })
})

const TEMPLATE = '$' + '{SECRET_TOKEN}'

function scanOk(outcome: HostImportOutcome): ImportScanView {
  expect(outcome.ok).toBe(true)
  if (!outcome.ok) throw new Error('scan failed: ' + outcome.code)
  return outcome.value
}

function itemsOf(view: ImportScanView, sourceIndex: number): readonly ImportItemView[] {
  const source = view.sources[sourceIndex]
  if (source === undefined || source.state !== 'read') throw new Error('source not read')
  return source.servers
}

function itemNamed(view: ImportScanView, name: string): ImportItemView {
  for (const source of view.sources) {
    if (source.state !== 'read') continue
    for (const item of source.servers) if (item.name === name) return item
  }
  throw new Error('missing item ' + name)
}

async function scanWorld(options: ImportWorldOptions = {}): Promise<{ view: ImportScanView; world: ReturnType<typeof createImportWorld> }> {
  const world = createImportWorld(options)
  const outcome = await createHostImporter(world.ports).scan()
  return { view: scanOk(outcome), world }
}

function tomlEntry(name: string, body: readonly string[]): string {
  return '[mcp_servers.' + (name.includes(' ') ? JSON.stringify(name) : name) + ']' + String.fromCharCode(10) + body.join(String.fromCharCode(10))
}

describe('host import scanner: source discovery and read states', () => {
  it('locates user-level files via env or home, keeping Codex before Claude', async () => {
    const world = createImportWorld({
      env: { CODEX_HOME: '/alt/codex', CLAUDE_CONFIG_DIR: '   ' },
      files: {
        '/alt/codex/config.toml': '[mcp_servers.a]' + String.fromCharCode(10) + 'command = "node"',
        [CLAUDE_PATH]: '{"mcpServers":{"b":{"type":"http","url":"https://example.test/mcp"}}}',
      },
    })
    const view = scanOk(await createHostImporter(world.ports).scan())
    expect(view.sources.map((source) => source.kind)).toEqual(['codex', 'claude-code', 'kimi-code', 'zcode', 'antigravity', 'cursor', 'vscode', 'opencode'])
    expect(view.sources[0]?.path).toBe('/alt/codex/config.toml')
    expect(view.sources[1]?.path).toBe(CLAUDE_PATH)
    expect(view.v).toBe(1)
    expect(isImportScanView(view)).toBe(true)
  })

  it('reports missing files without parsing or reading the other path', async () => {
    const world = createImportWorld({ files: { [CODEX_PATH]: 'not = [valid' } })
    const view = scanOk(await createHostImporter(world.ports).scan())
    expect(view.sources[0]?.state).toBe('unreadable')
    expect(view.sources[1]?.state).toBe('missing')
    const missingWorld = createImportWorld()
    const missingView = scanOk(await createHostImporter(missingWorld.ports).scan())
    expect(missingView.sources.map((source) => source.state)).toEqual(Array(8).fill('missing'))
  })

  it('maps access errors, syntax errors and >4MiB files to fixed reasons without leaking text', async () => {
    const accessWorld = createImportWorld({
      files: { [CODEX_PATH]: '[mcp_servers.a]' + String.fromCharCode(10) + 'command = "node"' },
    })
    const secretError = new Error('EACCES /secret CANARY_ACCESS_TOKEN') as Error & { code?: string }
    accessWorld.ports.readFile = async (path: string): Promise<string> => {
      if (path === CODEX_PATH) throw secretError
      return '{"mcpServers":{}}'
    }
    const accessView = scanOk(await createHostImporter(accessWorld.ports).scan())
    expect(accessView.sources[0]).toMatchObject({ state: 'unreadable', reason: 'access' })
    expect(accessWorld.logger.lines.map((line) => line.message).join(String.fromCharCode(10))).not.toContain('CANARY_ACCESS_TOKEN')
    expect(accessWorld.logger.lines.every((line) => !line.message.includes(String.fromCharCode(10)))).toBe(true)

    const syntaxWorld = createImportWorld({
      files: {
        [CODEX_PATH]: 'mcp_servers = "CANARY_SYNTAX_TOKEN"',
        [CLAUDE_PATH]: '{"mcpServers":{"a":{"command":"CANARY_PARSE_TOKEN"',
      },
    })
    const syntaxView = scanOk(await createHostImporter(syntaxWorld.ports).scan())
    expect(syntaxView.sources.slice(0, 2).map((source) => source.state)).toEqual(['unreadable', 'unreadable'])
    expect(syntaxView.sources.slice(0, 2).map((source) => (source.state === 'unreadable' ? source.reason : undefined))).toEqual(['syntax', 'syntax'])
    expect(JSON.stringify(syntaxView)).not.toContain('CANARY_')
    expect(syntaxWorld.logger.lines.map((line) => line.message).join(String.fromCharCode(10))).not.toContain('CANARY_')

    const bigWorld = createImportWorld({
      files: { [CODEX_PATH]: 'a'.repeat(IMPORT_LIMITS.fileBytes + 1) },
    })
    let oversizedRead = 0
    bigWorld.ports.readFile = async () => {
      oversizedRead += 1
      throw new Error('oversized file must not be read')
    }
    const bigView = scanOk(await createHostImporter(bigWorld.ports).scan())
    expect(bigView.sources[0]).toMatchObject({ state: 'unreadable', reason: 'limit' })
    expect(oversizedRead).toBe(0)
  })

  it('strips a UTF-8 BOM and accepts CRLF JSON/TOML', async () => {
    const bom = String.fromCharCode(0xfeff)
    const world = createImportWorld({
      files: {
        [CODEX_PATH]: bom + [tomlEntry('a', ['command = "node"'])].join(String.fromCharCode(13, 10)),
        [CLAUDE_PATH]: bom + '{"mcpServers":{\r\n"b":{"type":"http","url":"https://example.test/mcp"}}}',
      },
    })
    const view = scanOk(await createHostImporter(world.ports).scan())
    expect(view.sources[0]?.state).toBe('read')
    expect(view.sources[1]?.state).toBe('read')
  })
})

describe('host import scanner: Codex mapping and blocked table', () => {
  it('maps stdio/remote/disabled, trims command/url/cwd, ignores env/headers and never leaks them', async () => {
    const text = [
      '[mcp_servers.fs]',
      'command = " npx "',
      'args = ["-y", "server"]',
      'cwd = " /work "',
      'env = { TOKEN = "ENV_SECRET_CANARY" }',
      'headers = { Authorization = "Bearer HEADER_SECRET_CANARY" }',
      '[mcp_servers.web]',
      'url = " https://example.test/mcp "',
      '[mcp_servers.off]',
      'command = "node"',
      'enabled = false',
    ].join(String.fromCharCode(10))
    const { view } = await scanWorld({ files: { [CODEX_PATH]: text } })
    const items = itemsOf(view, 0)
    expect(items.map((item) => item.name)).toEqual(['fs', 'web', 'off'])
    expect(itemNamed(view, 'fs').definition).toEqual({ transport: 'stdio', command: 'npx', args: ['-y', 'server'], cwd: '/work' })
    expect(itemNamed(view, 'web').definition).toEqual({ transport: 'streamable-http', url: 'https://example.test/mcp' })
    expect(itemNamed(view, 'off').disabled).toBe(true)
    expect(itemNamed(view, 'off').definition).toEqual({ transport: 'stdio', command: 'node' })
    const json = JSON.stringify(view)
    expect(json).not.toContain('ENV_SECRET_CANARY')
    expect(json).not.toContain('HEADER_SECRET_CANARY')
    expect(items.every((item) => item.blocked === undefined && item.definition !== undefined)).toBe(true)
    expect(isImportScanView(view)).toBe(true)

    const empty = createImportWorld({
      files: {
        [CODEX_PATH]: ['[mcp_servers.bare]', 'command = "node"', 'args = []', 'cwd = "   "'].join(String.fromCharCode(10)),
      },
    })
    const emptyView = scanOk(await createHostImporter(empty.ports).scan())
    expect(itemNamed(emptyView, 'bare').definition).toEqual({ transport: 'stdio', command: 'node' })
  })

  it('applies the unique Codex blocked priority table with fixed details', async () => {
    const lines: string[] = []
    const add = (name: string, body: readonly string[]): void => { lines.push(tomlEntry(name, body)) }
    add('badtype', ['command = "node"', 'enabled = "no"'])
    add('badtypetype', ['command = "node"', 'type = 7'])
    add('badargs', ['command = "node"', 'args = [""]'])
    add('badargs2', ['command = "node"', 'args = [" a"]'])
    add('badurl', ['url = "ftp://example.test/mcp"'])
    add('both', ['command = "node"', 'url = "https://example.test/mcp"'])
    add('missing', ['enabled = true'])
    add('tmpl', ['command = "node"', 'args = ["' + TEMPLATE + '"]'])
    add('cred', ['command = "node"', 'args = ["--token=SECRET_CANARY"]'])
    add('node_repl', ['command = "/Applications/ChatGPT.app/Contents/MacOS/bin"'])
    add('envbad', ['command = "node"', 'environment_id = "remote-1"'])
    add('envunsafe', ['command = "node"', 'environment_id = "<script>"'])
    add('wanttype', ['command = "node"', 'type = "http"'])
    add('wanttype2', ['url = "https://example.test/mcp"', 'type = "stdio"'])
    add('constructor', ['command = "node"'])
    add('bad name', ['command = "node"'])
    const takenDoc = {
      servers: [{ serverName: 'taken', transport: 'stdio' as const, command: 'x' }],
      overrides: {},
      disabled: {},
    }
    const { view } = await scanWorld({ files: { [CODEX_PATH]: lines.join(String.fromCharCode(10)) }, doc: takenDoc })
    expect(itemNamed(view, 'badtype').blocked).toEqual({ kind: 'entry', detail: 'enabled' })
    expect(itemNamed(view, 'badtypetype').blocked).toEqual({ kind: 'entry', detail: 'type' })
    expect(itemNamed(view, 'badargs').blocked).toEqual({ kind: 'entry', detail: 'args' })
    expect(itemNamed(view, 'badargs2').blocked).toEqual({ kind: 'entry', detail: 'args' })
    expect(itemNamed(view, 'badurl')).toMatchObject({ blocked: { kind: 'entry', detail: 'url' } })
    expect(itemNamed(view, 'both')).toMatchObject({ blocked: { kind: 'entry', detail: 'url' } })
    expect(itemNamed(view, 'missing')).toMatchObject({ blocked: { kind: 'entry', detail: 'command' } })
    expect(itemNamed(view, 'tmpl')).toMatchObject({ blocked: { kind: 'template' } })
    expect(itemNamed(view, 'cred')).toMatchObject({ blocked: { kind: 'credential' } })
    expect(itemNamed(view, 'node_repl')).toMatchObject({ blocked: { kind: 'app-entry' } })
    expect(itemNamed(view, 'envbad')).toMatchObject({ blocked: { kind: 'environment', detail: 'remote-1' } })
    expect(itemNamed(view, 'envunsafe').blocked).toEqual({ kind: 'environment' })
    expect(itemNamed(view, 'wanttype')).toMatchObject({ blocked: { kind: 'transport', detail: 'type' } })
    expect(itemNamed(view, 'wanttype2')).toMatchObject({ blocked: { kind: 'transport', detail: 'type' } })
    expect(itemNamed(view, 'constructor')).toMatchObject({ blocked: { kind: 'reserved' } })
    expect(itemNamed(view, 'bad name')).toMatchObject({ blocked: { kind: 'name-invalid' } })
    expect(JSON.stringify(view)).not.toContain('SECRET_CANARY')
    // Existing doc, official and runtime names are exact-only name-taken blockers.
    const takenWorld = createImportWorld({
      files: {
        [CODEX_PATH]: ['[mcp_servers.taken]', 'command = "node"', '[mcp_servers.official]', 'command = "node"', '[mcp_servers.orphan]', 'command = "node"'].join(String.fromCharCode(10)),
      },
      doc: takenDoc,
      managedNames: ['official'],
      reservedRuntimeNames: ['orphan'],
    })
    const takenView = scanOk(await createHostImporter(takenWorld.ports).scan())
    expect(itemNamed(takenView, 'taken')).toMatchObject({ blocked: { kind: 'name-taken', detail: 'taken' } })
    expect(itemNamed(takenView, 'official')).toMatchObject({ blocked: { kind: 'name-taken', detail: 'official' } })
    expect(itemNamed(takenView, 'orphan')).toMatchObject({ blocked: { kind: 'name-taken', detail: 'orphan' } })
  })

  it('bounds environment detail to safe <=64-char identifiers and omits unsafe details', async () => {
    const safe64 = 'a'.repeat(64)
    const long65 = 'a'.repeat(65)
    const text = [
      tomlEntry('env64', ['command = "node"', 'environment_id = "' + safe64 + '"']),
      tomlEntry('env65', ['command = "node"', 'environment_id = "' + long65 + '"']),
      tomlEntry('envspace', ['command = "node"', 'environment_id = "remote env"']),
    ].join(String.fromCharCode(10))
    const { view } = await scanWorld({ files: { [CODEX_PATH]: text } })
    expect(itemNamed(view, 'env64')).toMatchObject({ blocked: { kind: 'environment', detail: safe64 } })
    expect(itemNamed(view, 'env65').blocked).toEqual({ kind: 'environment' })
    expect(itemNamed(view, 'envspace').blocked).toEqual({ kind: 'environment' })
    expect(isImportScanView(view)).toBe(true)
  })

  it('enforces field, definition and source limits with limit details', async () => {
    const long = (length: number): string => 'x'.repeat(length)
    const lines = [
      tomlEntry('limcommand', ['command = "' + long(IMPORT_LIMITS.commandBytes + 1) + '"']),
      tomlEntry('limarg', ['command = "node"', 'args = ["' + long(IMPORT_LIMITS.argBytes + 1) + '"]']),
      tomlEntry('limargs', ['command = "node"', 'args = [' + Array.from({ length: IMPORT_LIMITS.argsCount + 1 }, () => '"a"').join(', ') + ']']),
      tomlEntry('limdef', ['command = "node"', 'args = [' + Array.from({ length: 5 }, () => '"' + long(3500) + '"').join(', ') + ']']),
    ].join(String.fromCharCode(10))
    const { view } = await scanWorld({ files: { [CODEX_PATH]: lines } })
    expect(itemNamed(view, 'limcommand')).toMatchObject({ blocked: { kind: 'limit', detail: 'command' } })
    expect(itemNamed(view, 'limarg')).toMatchObject({ blocked: { kind: 'limit', detail: 'arg' } })
    expect(itemNamed(view, 'limargs')).toMatchObject({ blocked: { kind: 'limit', detail: 'args' } })
    expect(itemNamed(view, 'limdef')).toMatchObject({ blocked: { kind: 'limit', detail: 'definition' } })

    const many = Array.from({ length: IMPORT_LIMITS.itemsPerSource + 1 }, (_, index) => tomlEntry('s' + String(index), ['command = "node"'])).join(String.fromCharCode(10))
    const manyWorld = createImportWorld({ files: { [CODEX_PATH]: many } })
    const outcome = await createHostImporter(manyWorld.ports).scan()
    expect(outcome).toEqual({ ok: false, code: 'too-many' })
  })
})

describe('host import scanner: Claude mapping and blocked table', () => {
  it('isolates very large argument lists and embedded secrets without losing other servers', async () => {
    const { view } = await scanWorld({ files: {
      [CODEX_PATH]: tomlEntry('ok', ['command = "node"']),
      [CLAUDE_PATH]: JSON.stringify({ mcpServers: {
        huge: { command: 'node', args: Array(200_000).fill('a') },
        proxy: { command: 'mcp-remote', args: ['https://host/mcp?key=CANARY_PROXY'] },
        token: { command: 'node', args: ['--github-token', 'CANARY_TOKEN'] },
        clean: { command: 'node', args: ['serve.js'] },
      } }),
    } })
    expect(itemNamed(view, 'huge').blocked).toEqual({ kind: 'limit', detail: 'args' })
    for (const name of ['proxy', 'token']) expect(itemNamed(view, name).blocked).toEqual({ kind: 'credential' })
    expect(JSON.stringify(view)).not.toContain('CANARY')
    for (const name of ['ok', 'clean']) expect(itemNamed(view, name).definition).toMatchObject({ command: 'node' })
  })

  const config = {
    disabledMcpServers: ['disabledentry', 'local'],
    mcpServers: {
      user: { type: 'stdio', command: 'node', args: ['a.js'], cwd: '/ignored', enabled: false, disabled: true },
      userremote: { type: 'http', url: 'https://example.test/mcp' },
      disabledentry: { type: 'stdio', command: 'node' },
      nostypeurl: { url: 'https://example.test/x' },
      stdiourl: { type: 'stdio', url: 'https://example.test/x' },
      badtype: { type: 'sse', url: 'https://example.test/x' },
      badfield: { type: 'stdio', command: 'node', args: [1] },
      badurl: { type: 'http', url: 'ftp://example.test/x' },
      credurl: { type: 'http', url: 'https://example.test/x?token=SECRET' },
      template: { type: 'stdio', command: 'node', args: [TEMPLATE] },
      controls: { type: 'http', url: 'https://example.test/x' + String.fromCharCode(1) },
    },
    projects: {
      '/work/proj/': {
        mcpServers: {
          local: { type: 'stdio', command: 'node', args: ['s.js'], cwd: '/ignored' },
          localremote: { type: 'http', url: 'https://example.test/mcp' },
          pdisabled: { type: 'stdio', command: 'node' },
        },
        disabledMcpServers: ['pdisabled'],
      },
      '/missing/proj': {
        mcpServers: {
          gone: { type: 'stdio', command: 'node' },
          goneRemote: { type: 'http', url: 'https://example.test/mcp' },
        },
      },
      ['/long/' + 'p'.repeat(IMPORT_LIMITS.projectBytes)]: {
        mcpServers: {
          longProject: { type: 'http', url: 'https://example.test/mcp' },
        },
      },
    },
  }
  it('maps scopes, project cwd, source-disabled tags and the Claude blocked priority table', async () => {
    const world = createImportWorld({
      files: { [CLAUDE_PATH]: JSON.stringify(config) },
      directories: ['/work/proj/'],
    })
    const view = scanOk(await createHostImporter(world.ports).scan())
    const items = itemsOf(view, 1)
    expect(itemNamed(view, 'user').definition).toEqual({ transport: 'stdio', command: 'node', args: ['a.js'] })
    expect(itemNamed(view, 'user').disabled).toBe(false)
    expect(itemNamed(view, 'userremote').definition).toEqual({ transport: 'streamable-http', url: 'https://example.test/mcp' })
    expect(itemNamed(view, 'disabledentry').disabled).toBe(true)
    expect(itemNamed(view, 'local').disabled).toBe(false)
    expect(itemNamed(view, 'nostypeurl')).toMatchObject({ blocked: { kind: 'entry', detail: 'type' } })
    expect(itemNamed(view, 'stdiourl')).toMatchObject({ blocked: { kind: 'entry', detail: 'type' } })
    expect(itemNamed(view, 'badtype')).toMatchObject({ blocked: { kind: 'transport', detail: 'type' } })
    expect(itemNamed(view, 'badfield')).toMatchObject({ blocked: { kind: 'entry', detail: 'args' } })
    expect(itemNamed(view, 'badurl')).toMatchObject({ blocked: { kind: 'entry', detail: 'url' } })
    expect(itemNamed(view, 'credurl')).toMatchObject({ blocked: { kind: 'credential' } })
    expect(itemNamed(view, 'template')).toMatchObject({ blocked: { kind: 'template' } })
    expect(itemNamed(view, 'controls')).toMatchObject({ blocked: { kind: 'credential' } })
    expect(itemNamed(view, 'local').definition).toEqual({ transport: 'stdio', command: 'node', args: ['s.js'], cwd: '/work/proj/' })
    expect(itemNamed(view, 'local').project).toBe('/work/proj/')
    expect(itemNamed(view, 'localremote').definition).toEqual({ transport: 'streamable-http', url: 'https://example.test/mcp' })
    expect(itemNamed(view, 'pdisabled').disabled).toBe(true)
    expect(itemNamed(view, 'gone')).toMatchObject({ blocked: { kind: 'directory' } })
    expect(itemNamed(view, 'goneRemote').definition).toEqual({ transport: 'streamable-http', url: 'https://example.test/mcp' })
    expect(itemNamed(view, 'longProject')).toMatchObject({ blocked: { kind: 'limit', detail: 'project' } })
    expect(itemNamed(view, 'longProject').project?.length).toBeLessThanOrEqual(IMPORT_LIMITS.displayProjectBytes)
    expect(items.length).toBeGreaterThan(10)
    expect(isImportScanView(view)).toBe(true)
  })

  it('keeps a Claude project path raw as cwd (no trim), bounds display and parses BOM/disabled scopes', async () => {
    const project = ' /work/spaced '
    const text = JSON.stringify({
      projects: {
        [project]: {
          mcpServers: { spaced: { type: 'stdio', command: 'node' } },
          disabledMcpServers: ['spaced'],
        },
      },
    })
    const world = createImportWorld({ files: { [CLAUDE_PATH]: text }, directories: [project] })
    const view = scanOk(await createHostImporter(world.ports).scan())
    const item = itemNamed(view, 'spaced')
    expect(item.project).toBe(project)
    expect(item.disabled).toBe(true)
    expect(item.definition).toEqual({ transport: 'stdio', command: 'node', cwd: project })
    expect(isImportScanView(view)).toBe(true)
  })

  it('rejects non-object tables as syntax and non-table entries as blocked entry', async () => {
    const world = createImportWorld({
      files: { [CLAUDE_PATH]: '{"mcpServers":{"a":"not-a-table"},"projects":{"p":{"mcpServers":{"b":{"type":"stdio","command":"node"}}}}}' },
      directories: ['p'],
    })
    const view = scanOk(await createHostImporter(world.ports).scan())
    expect(itemNamed(view, 'a')).toMatchObject({ blocked: { kind: 'entry' } })
    expect(itemNamed(view, 'b').definition).toEqual({ transport: 'stdio', command: 'node', cwd: 'p' })
    const bad = createImportWorld({ files: { [CLAUDE_PATH]: '{"mcpServers":[]}' } })
    const badView = scanOk(await createHostImporter(bad.ports).scan())
    expect(badView.sources[1]).toMatchObject({ state: 'unreadable', reason: 'syntax' })
  })

  it('blocks Claude project-local stdio when the project is not a directory or stat fails, but never for remote', async () => {
    const world = createImportWorld({
      files: {
        [CLAUDE_PATH]: JSON.stringify({
          projects: {
            '/work/file': { mcpServers: { fileLocal: { type: 'stdio', command: 'node' }, fileRemote: { type: 'http', url: 'https://example.test/mcp' } } },
            '/work/error': { mcpServers: { errorLocal: { type: 'stdio', command: 'node' } } },
          },
        }),
      },
    })
    const statCalls: string[] = []
    world.ports.stat = async (path: string): Promise<{ isDirectory(): boolean }> => {
      statCalls.push(path)
      if (path === '/work/file') return { isDirectory: () => false }
      throw new Error('stat failed')
    }
    const view = scanOk(await createHostImporter(world.ports).scan())
    expect(itemNamed(view, 'fileLocal')).toMatchObject({ blocked: { kind: 'directory' } })
    expect(itemNamed(view, 'errorLocal')).toMatchObject({ blocked: { kind: 'directory' } })
    expect(itemNamed(view, 'fileRemote').definition).toEqual({ transport: 'streamable-http', url: 'https://example.test/mcp' })
    expect(statCalls.sort()).toEqual(['/work/error', '/work/file'])
    expect(isImportScanView(view)).toBe(true)
  })
})

describe('host import scanner: ids, display, digest and ports', () => {
  it('hashes raw name/project into a fixed id, bounds displays and keeps digest stable per importer', async () => {
    const longName = String.fromCharCode(1) + 'x'.repeat(300)
    const world = createImportWorld({
      files: { [CLAUDE_PATH]: JSON.stringify({ projects: { '/p/': { mcpServers: { [longName]: { type: 'stdio', command: 'node' }, ok: { type: 'stdio', command: 'node' } } } } }) },
      directories: ['/p/'],
    })
    const ports = world.ports
    const importer = createHostImporter(ports)
    const first = scanOk(await importer.scan())
    const second = scanOk(await importer.scan())
    for (const source of first.sources) {
      if (source.state !== 'read') continue
      for (const item of source.servers) {
        expect(item.id).toMatch(/^imp_[0-9a-f]{32}$/)
        expect(item.digest).toMatch(/^[0-9a-f]{64}$/)
        expect(importUtf8Bytes(item.name)).toBeLessThanOrEqual(IMPORT_LIMITS.displayNameBytes)
      }
    }
    const expected = 'imp_' + createHash('sha256')
      .update(JSON.stringify(['claude-code', '/p/', 'ok']), 'utf8')
      .digest('hex')
      .slice(0, 32)
    expect(itemNamed(first, 'ok').id).toBe(expected)
    expect(itemNamed(second, 'ok').digest).toBe(itemNamed(first, 'ok').digest)
    const rebuilt = createHostImporter(ports)
    const third = scanOk(await rebuilt.scan())
    expect(itemNamed(third, 'ok').id).toBe(expected)
    expect(itemNamed(third, 'ok').digest).not.toBe(itemNamed(first, 'ok').digest)
    expect(isImportScanView(first)).toBe(true)
  })

  it('dedupes workspaceIds, distinguishes empty from failures and fails closed on limits', async () => {
    const empty = createImportWorld({ workspaceIds: [] })
    expect(scanOk(await createHostImporter(empty.ports).scan()).workspaceIds).toEqual([])
    const dup = createImportWorld({ workspaceIds: ['b', 'a', 'b'] })
    expect(scanOk(await createHostImporter(dup.ports).scan()).workspaceIds).toEqual(['b', 'a'])
    const registryError = createImportWorld()
    registryError.ports.workspaceRegistry = { list: () => { throw new Error('boom') } }
    expect(await createHostImporter(registryError.ports).scan()).toEqual({ ok: false, code: 'unavailable' })
    const docError = createImportWorld()
    docError.ports.getDoc = () => { throw new Error('boom') }
    expect(await createHostImporter(docError.ports).scan()).toEqual({ ok: false, code: 'unavailable' })
    const reservedError = createImportWorld()
    reservedError.ports.reservedRuntimeNames = () => { throw new Error('boom') }
    expect(await createHostImporter(reservedError.ports).scan()).toEqual({ ok: false, code: 'unavailable' })
    const managedError = createImportWorld()
    managedError.ports.managedNames = () => { throw new Error('boom') }
    expect((await createHostImporter(managedError.ports).scan()).ok).toBe(true)
    const tooMany = createImportWorld({ workspaceIds: Array.from({ length: IMPORT_LIMITS.workspaceIdsCount + 1 }, (_, index) => 'w' + String(index)) })
    expect(await createHostImporter(tooMany.ports).scan()).toEqual({ ok: false, code: 'too-many' })
    const tooLong = createImportWorld({ workspaceIds: ['w'.repeat(IMPORT_LIMITS.workspaceIdBytes + 1)] })
    expect(await createHostImporter(tooLong.ports).scan()).toEqual({ ok: false, code: 'too-many' })
    const badShape = createImportWorld()
    badShape.ports.workspaceRegistry = { list: () => ({}) as unknown as readonly unknown[] }
    expect(await createHostImporter(badShape.ports).scan()).toEqual({ ok: false, code: 'internal' })
  })

  it('never logs raw command/URL/file content and keeps source paths bounded safe', async () => {
    const world = createImportWorld({
      files: {
        [CODEX_PATH]: [
          '[mcp_servers.secret]',
          'command = "node"',
          'args = ["--token=LOG_SECRET_CANARY"]',
        ].join(String.fromCharCode(10)),
      },
    })
    const view = scanOk(await createHostImporter(world.ports).scan())
    expect(JSON.stringify(view)).not.toContain('LOG_SECRET_CANARY')
    expect(world.logger.lines.map((line) => line.message).join(String.fromCharCode(10))).not.toContain('LOG_SECRET_CANARY')
    expect(world.logger.lines.some((line) => line.message.includes('event=scan result=ok'))).toBe(true)
    const weird = createImportWorld({
      env: { CODEX_HOME: '/tmp/' + String.fromCharCode(1) + 'x'.repeat(600) },
    })
    const weirdView = scanOk(await createHostImporter(weird.ports).scan())
    const path = weirdView.sources[0]?.path ?? ''
    expect(importUtf8Bytes(path)).toBeLessThanOrEqual(IMPORT_LIMITS.pathBytes)
    expect(path.includes(String.fromCharCode(1))).toBe(false)
  })

  it('enforces the frozen limits on remote-entry args/cwd too', async () => {
    const world = createImportWorld({
      files: {
        [CODEX_PATH]: [
          tomlEntry('remote_arg', ['url = "https://example.com/mcp"', 'args = ["' + 'x'.repeat(IMPORT_LIMITS.argBytes + 1) + '"]']),
          tomlEntry('remote_many', ['url = "https://example.com/mcp"', 'args = [' + Array.from({ length: 129 }, () => '"x"').join(', ') + ']']),
          tomlEntry('remote_cwd', ['url = "https://example.com/mcp"', 'cwd = "' + 'x'.repeat(IMPORT_LIMITS.commandBytes + 1) + '"']),
        ].join(String.fromCharCode(10)),
      },
    })
    const view = scanOk(await createHostImporter(world.ports).scan())
    expect(itemNamed(view, 'remote_arg').blocked).toEqual({ kind: 'limit', detail: 'arg' })
    expect(itemNamed(view, 'remote_many').blocked).toEqual({ kind: 'limit', detail: 'args' })
    expect(itemNamed(view, 'remote_cwd').blocked).toEqual({ kind: 'limit', detail: 'cwd' })
    expect(isImportScanView(view)).toBe(true)
  })

  it('shares the environment detail charset with the runtime DTO validator', async () => {
    const world = createImportWorld({
      files: {
        [CODEX_PATH]: tomlEntry('envsafe', ['command = "node"', 'environment_id = "user@env:1"']),
      },
    })
    const view = scanOk(await createHostImporter(world.ports).scan())
    expect(itemNamed(view, 'envsafe')).toMatchObject({ blocked: { kind: 'environment', detail: 'user@env:1' } })
    expect(isImportScanView(view)).toBe(true)
    const unsafe = createImportWorld({
      files: {
        [CODEX_PATH]: tomlEntry('envunsafe', ['command = "node"', 'environment_id = "bad <script>"']),
      },
    })
    const unsafeView = scanOk(await createHostImporter(unsafe.ports).scan())
    expect(itemNamed(unsafeView, 'envunsafe').blocked).toEqual({ kind: 'environment' })
    expect(isImportScanView(unsafeView)).toBe(true)
  })
})

describe('additional user-level MCP sources', () => {
  it('rejects unfinished JSONC without falling back to a different OpenCode file', async () => {
    const { view } = await scanWorld({
      env: { XDG_CONFIG_HOME: '/cfg' },
      files: {
        '/cfg/opencode/opencode.jsonc': '{"mcp":{}} /* unfinished',
        '/cfg/opencode/opencode.json': '{"mcp":{"other":{"type":"local","command":["node"]}}}',
        '/cfg/Code/User/mcp.json': '// heading\r{"servers":{"vs":{"command":"demo"}}}',
      },
    })
    expect(view.sources.find(source => source.kind === 'opencode')).toMatchObject({
      state: 'unreadable', reason: 'syntax',
    })
    expect(itemNamed(view, 'vs').definition).toEqual({ transport: 'stdio', command: 'demo' })
  })

  it('normalizes six JSON sources and suppresses credentials, blocked definitions and nonlocal commands', async () => {
    const url = 'https://example.test/mcp'
    const { view } = await scanWorld({
      env: { KIMI_CODE_HOME: '/kimi', XDG_CONFIG_HOME: '/cfg' },
      files: {
        '/kimi/mcp.json': JSON.stringify({ mcpServers: {
          kimi: { command: 'node', transport: 'stdio', executor: 'local', enabled: false, env: { KEY: 'CANARY' } },
          foreign: { command: 'CANARY', executor: 'remote' },
          elsewhere: { command: 'CANARY', environment_id: 'other' },
          sse: { url, transport: 'sse' },
        } }),
        '/home/test/.zcode/cli/config.json': JSON.stringify({ mcp: { servers: { zed: { type: 'streamableHttp', url, enable: false } } } }),
        '/home/test/.gemini/config/mcp_config.json': JSON.stringify({ mcpServers: { anti: { serverUrl: url, disabled: true } } }),
        '/home/test/.cursor/mcp.json': JSON.stringify({ mcpServers: { cursor: { url, headers: { Authorization: 'CANARY' } } } }),
        '/cfg/Code/User/mcp.json': '{/* comment */"servers":{"vs":{"command":"demo","args":["a"],},},}',
        '/cfg/opencode/opencode.json': JSON.stringify({ mcp: { oc: { type: 'local', command: ['path with spaces', 'one'], environment: { KEY: 'CANARY' } } } }),
      },
    })
    expect(isImportScanView(view)).toBe(true)
    expect(JSON.stringify(view)).not.toContain('CANARY')
    expect(itemNamed(view, 'kimi')).toMatchObject({ disabled: true, definition: { command: 'node' } })
    for (const name of ['foreign', 'elsewhere', 'sse']) {
      expect(itemNamed(view, name).blocked?.kind).toBe(name === 'sse' ? 'transport' : 'environment')
      expect(itemNamed(view, name).definition).toBeUndefined()
    }
    for (const name of ['zed', 'anti', 'cursor']) {
      expect(itemNamed(view, name)).toMatchObject({ disabled: name !== 'cursor', definition: { transport: 'streamable-http', url } })
    }
    expect(itemNamed(view, 'vs').definition).toEqual({ transport: 'stdio', command: 'demo', args: ['a'] })
    expect(itemNamed(view, 'oc').definition).toEqual({ transport: 'stdio', command: 'path with spaces', args: ['one'] })
    expect(isImportScanView({ ...view, sources: view.sources.slice(0, 7) })).toBe(false)
    expect(isImportScanView({ ...view, sources: [...view.sources].reverse() })).toBe(false)
  })

  it('distinguishes exact saved endpoints from other name holders and different arguments', async () => {
    const url = 'https://example.test/mcp'
    const { view } = await scanWorld({
      doc: { servers: [
        { serverName: 'same', transport: 'streamable-http', url },
        { serverName: 'local', transport: 'stdio', command: 'node', cwd: '/tmp' },
        { serverName: 'other', transport: 'stdio', command: 'node', args: ['b'] },
      ], overrides: {}, disabled: { same: true } },
      files: { '/home/test/.cursor/mcp.json': JSON.stringify({ mcpServers: {
        same: { url }, local: { command: 'node', args: [], cwd: '/tmp' }, other: { command: 'node', args: ['a'] },
      } }) },
    })
    expect(isImportScanView(view)).toBe(true)
    for (const name of ['local', 'same']) {
      expect(itemNamed(view, name).blocked).toEqual({ kind: 'already-imported' })
      expect(itemNamed(view, name).definition).toBeUndefined()
    }
    expect(itemNamed(view, 'other').blocked?.kind).toBe('name-taken')
  })
})
