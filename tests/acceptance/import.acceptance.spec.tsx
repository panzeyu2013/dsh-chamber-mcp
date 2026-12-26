// @vitest-environment jsdom
/**
 * E16 black-box acceptance: Codex / Claude Code host-file import.
 *
 * Drives the REAL host importer through the Connection-carrier GET route,
 * the REAL `McpScopeController.importServers` write pipeline (with an in-memory
 * ConfigForm scope), the REAL settings section/dialog, and the REAL per-agent
 * applier + ToolRuntime for session visibility. Only the host IO/workspace/doc
 * ports and the scope carrier are test doubles (the repository's standard
 * harness seams).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mountRoutes, type RegisteredRoute } from '../support/route-kit.js'
import {
  McpScopeController,
  type CredentialsGateway,
  type ImportServersInput,
} from '../../src/client/controller.js'
import { validateDoc, type McpScopeDoc } from '../../src/shared/model.js'
import type {
  ImportClientFailureCode,
  ImportItemView,
  ImportScanView,
  ImportServerInput,
  ScanResult,
} from '../../src/shared/wire.js'
import { createHostImporter, type HostImportPorts } from '../../src/import-host.js'
import { MCP_SCOPE_IMPORTS_PATH } from '../../src/routes.js'
import type { ManagerHandle } from '../../src/manager.js'
import { zh } from '../../src/client/locales.js'
import { makeLogger } from '../support/fixture-kit.ts'
import {
  buttonByText,
  dialog,
  flush,
  labelCheckbox,
  mountSection,
  openImport,
  setValue,
  t,
  WS,
} from '../support/section-kit.ts'
import { cleanupSections } from '../support/section-harness.tsx'
import { FakeScope } from '../support/settings-scope.ts'
import {
  CLAUDE_PATH,
  CODEX_PATH,
  TEST_HOME,
  createImportWorld,
  type ImportWorld,
  type ImportWorldOptions,
} from '../support/import-fixture.js'
import { mountAgentHarness, toolDef } from '../support/agent-kit.ts'
import { nextTask, waitFor } from '../support/wait.ts'

const WORKSPACES = ['ws-a', 'ws-b', 'ws-c'] as const
const CANARY = /CANARY_[A-Z0-9_]+/

const CODEX_TOML = [
  '[mcp_servers.codex_std]',
  'command = "node"',
  'args = ["srv.js"]',
  'cwd = "/work"',
  'env = { API_TOKEN = "CANARY_CODEX_ENV" }',
  '[mcp_servers.codex_remote]',
  'url = "https://remote.example/mcp"',
  'http_headers = { Authorization = "Bearer CANARY_CODEX_HEADER" }',
  '[mcp_servers.source_off]',
  'command = "npx"',
  'enabled = false',
  '[mcp_servers.stale]',
  'url = "https://stale.example/mcp"',
  '[mcp_servers.existing]',
  'command = "nope"',
  '[mcp_servers.official]',
  'command = "nope"',
  '[mcp_servers.orphan-row]',
  'command = "nope"',
  '[mcp_servers.bad_secret]',
  'command = "node --token=CANARY_INLINE"',
].join(String.fromCharCode(10))

const CLAUDE_JSON = JSON.stringify({
  mcpServers: {
    claude_remote: {
      type: 'http',
      url: 'https://claude.example/mcp',
      headers: { Authorization: 'Bearer CANARY_CLAUDE_HEADER' },
      oauth: { token: 'CANARY_CLAUDE_OAUTH' },
    },
  },
  projects: {
    '/work/proj': {
      disabledMcpServers: ['proj_off'],
      mcpServers: {
        proj_on: { command: 'node', args: ['p.js'] },
        proj_off: { command: 'npx' },
      },
    },
  },
})

const BASE_DOC = (): McpScopeDoc => ({
  servers: [{ serverName: 'existing', transport: 'streamable-http', url: 'https://existing.example/mcp' }],
  overrides: { 'ws-other': { other: true }, 'ws-a': { old: true } },
  disabled: { existing: true, stale: true, keep: true },
})

function createAcceptanceWorld(options: Partial<ImportWorldOptions> = {}): ImportWorld {
  return createImportWorld({
    files: { [CODEX_PATH]: CODEX_TOML, [CLAUDE_PATH]: CLAUDE_JSON },
    directories: ['/work/proj'],
    home: TEST_HOME,
    env: {},
    doc: structuredClone(BASE_DOC()),
    workspaceIds: [...WORKSPACES],
    ...options,
  })
}

async function mountImportRoute(
  world: ImportWorld,
  overrides: Partial<HostImportPorts> = {},
) {
  const writeSpies: Record<string, ReturnType<typeof vi.fn>> = {}
  for (const method of [
    'reconcile', 'dispose', 'toolList', 'connect', 'disconnect', 'restart', 'test',
    'waitForChange', 'authorize', 'cancelAuthorization', 'signOut', 'runAction',
  ]) writeSpies[method] = vi.fn()
  const runtimeStatus = vi.fn(() => ({ v: 1 as const, at: 0, servers: [{ name: 'orphan-row' }] }))
  const manager = { ...writeSpies, runtimeStatus } as unknown as ManagerHandle
  const logger = makeLogger()
  const importHost = createHostImporter({
    ...world.ports,
    getDoc: () => world.doc,
    managedNames: () => ['official'],
    reservedRuntimeNames: () => runtimeStatus().servers.map((server) => server.name),
    logger,
    ...overrides,
  })
  const { routes } = await mountRoutes(manager, { logger, routeOptions: { importHost } })
  const route = routes.get(MCP_SCOPE_IMPORTS_PATH)
  if (route === undefined) throw new Error('import route not registered')
  return { route, writeSpies, runtimeStatus, logger }
}

async function fetchScan(route: RegisteredRoute): Promise<{
  response: Response
  body:
    | { ok: true; value: ImportScanView }
    | { ok: false; error: { code: string; message: string } }
}> {
  const response = await route.fetch(new Request('http://host.test' + MCP_SCOPE_IMPORTS_PATH, { method: 'GET' }))
  return { response, body: (await response.json()) as { ok: true; value: ImportScanView } | { ok: false; error: { code: string; message: string } } }
}

async function scanOk(route: RegisteredRoute): Promise<ImportScanView> {
  const { response, body } = await fetchScan(route)
  expect(response.status).toBe(200)
  expect(body.ok).toBe(true)
  if (!body.ok) throw new Error('scan failed')
  return body.value
}

async function sectionScan(route: RegisteredRoute): Promise<ScanResult> {
  const { response, body } = await fetchScan(route)
  if (!body.ok) return { ok: false, code: body.error.code as ImportClientFailureCode }
  if (response.status !== 200) return { ok: false, code: 'internal' }
  return { ok: true, value: body.value }
}

function allItems(view: ImportScanView): ImportItemView[] {
  const items: ImportItemView[] = []
  for (const source of view.sources) {
    if (source.state === 'read') items.push(...source.servers)
  }
  return items
}

function itemNamed(view: ImportScanView, name: string): ImportItemView {
  const item = allItems(view).find((candidate) => candidate.name === name)
  if (item === undefined) throw new Error('missing import item ' + name)
  return item
}

function importableInputs(view: ImportScanView): ImportServerInput[] {
  return allItems(view)
    .filter((item) => item.definition !== undefined)
    .map((item) => ({ id: item.id, name: item.name, definition: item.definition! }))
}

function makeCredentials() {
  const describe = vi.fn(async () => ({}))
  const set = vi.fn(async () => {})
  const unset = vi.fn(async () => {})
  const gateway = { describe, set, unset } as unknown as CredentialsGateway
  return { gateway, describe, set, unset }
}

beforeEach(() => { sessionStorage.clear() })
afterEach(() => { cleanupSections(); sessionStorage.clear() })

describe('E16 acceptance: Codex / Claude Code scan import', () => {
  it('serves a read-only GET scan of both sources with frozen DTO, name checks, canaries and no writes', async () => {
    const world = createAcceptanceWorld()
    const beforeDoc = JSON.stringify(world.doc)
    const beforeFiles = [...world.files.entries()].map(([path, text]) => [path, text] as const)
    const { route, writeSpies, runtimeStatus, logger } = await mountImportRoute(world)

    const view = await scanOk(route)
    expect(view.v).toBe(1)
    expect(view.workspaceIds).toEqual([...WORKSPACES])
    expect(view.sources.map((source) => source.kind)).toEqual(['codex', 'claude-code', 'kimi-code', 'zcode', 'antigravity', 'cursor', 'vscode', 'opencode'])
    expect(view.sources.slice(0, 2).every((source) => source.state === 'read')).toBe(true)
    expect(view.sources[0]).toMatchObject({ path: CODEX_PATH, state: 'read' })
    expect(view.sources[1]).toMatchObject({ path: CLAUDE_PATH, state: 'read' })

    const serialized = JSON.stringify(view)
    expect(serialized).not.toMatch(CANARY)
    for (const item of allItems(view)) {
      expect(item.id).toMatch(/^imp_[0-9a-f]{32}$/)
      expect(item.digest).toMatch(/^[0-9a-f]{64}$/)
      expect(Object.keys(item.definition ?? {})).not.toContain('env')
      expect(Object.keys(item.definition ?? {})).not.toContain('headers')
      expect(Object.keys(item.definition ?? {})).not.toContain('oauth')
    }
    expect(itemNamed(view, 'codex_std')).toMatchObject({
      disabled: false,
      definition: { transport: 'stdio', command: 'node', args: ['srv.js'], cwd: '/work' },
    })
    expect(itemNamed(view, 'codex_remote')).toMatchObject({
      definition: { transport: 'streamable-http', url: 'https://remote.example/mcp' },
    })
    expect(itemNamed(view, 'source_off')).toMatchObject({ disabled: true })
    expect(itemNamed(view, 'stale')).toMatchObject({ disabled: false, definition: { url: 'https://stale.example/mcp' } })
    expect(itemNamed(view, 'proj_on')).toMatchObject({
      project: '/work/proj',
      definition: { transport: 'stdio', command: 'node', args: ['p.js'], cwd: '/work/proj' },
    })
    expect(itemNamed(view, 'proj_off')).toMatchObject({ project: '/work/proj', disabled: true })
    expect(itemNamed(view, 'claude_remote')).toMatchObject({
      definition: { transport: 'streamable-http', url: 'https://claude.example/mcp' },
    })
    for (const [name, holder] of [['existing', 'existing'], ['official', 'official'], ['orphan-row', 'orphan-row']] as const) {
      const item = itemNamed(view, name)
      expect(item.blocked).toEqual({ kind: 'name-taken', detail: holder })
      expect(item.definition).toBeUndefined()
    }
    const bad = itemNamed(view, 'bad_secret')
    expect(bad.blocked).toEqual({ kind: 'credential' })
    expect(bad.definition).toBeUndefined()

    // Read-only: no writes/connects, doc/files untouched, only the read-only status name probe ran.
    expect(runtimeStatus).toHaveBeenCalled()
    for (const spy of Object.values(writeSpies)) expect(spy).not.toHaveBeenCalled()
    expect(JSON.stringify(world.doc)).toBe(beforeDoc)
    expect([...world.files.entries()].map(([path, text]) => [path, text] as const)).toEqual(beforeFiles)
    expect(logger.lines.map((line) => line.message).join(String.fromCharCode(10))).not.toMatch(CANARY)
    expect(logger.lines.map((line) => line.message).join(String.fromCharCode(10))).not.toContain('https://remote.example/mcp')

    // Unknown query params are a fixed 400 and never reach the importer.
    const query = await route.fetch(new Request('http://host.test' + MCP_SCOPE_IMPORTS_PATH + '?path=/etc/passwd'))
    expect(query.status).toBe(400)
    expect(await query.json()).toEqual({ ok: false, error: { code: 'bad-request', message: expect.any(String) } })
    for (const spy of Object.values(writeSpies)) expect(spy).not.toHaveBeenCalled()
  })

  it('maps missing, syntax and access states plus registry failure to fixed reasons without raw text', async () => {
    const malformed = createAcceptanceWorld({
      files: { [CODEX_PATH]: '[mcp_servers.bad]' + String.fromCharCode(10) + 'command = "CANARY_SYNTAX' },
    })
    const syntaxRoute = await mountImportRoute(malformed)
    const syntaxView = await scanOk(syntaxRoute.route)
    expect(syntaxView.sources.map((source) => source.state)).toEqual(['unreadable', ...Array(7).fill('missing')])
    expect(syntaxView.sources[0]).toMatchObject({ kind: 'codex', state: 'unreadable', reason: 'syntax' })
    expect(JSON.stringify(syntaxView)).not.toMatch(CANARY)
    expect(syntaxRoute.logger.lines.map((line) => line.message).join(String.fromCharCode(10))).not.toMatch(CANARY)

    const accessWorld = createAcceptanceWorld()
    const baseIo = accessWorld.ports
    const accessRoute = await mountImportRoute(accessWorld, {
      readFile: async (path: string) => {
        if (path === CLAUDE_PATH) {
          const error = new Error('CANARY_ACCESS_MESSAGE') as Error & { code?: string }
          error.code = 'EACCES'
          throw error
        }
        return baseIo.readFile(path)
      },
    })
    const accessView = await scanOk(accessRoute.route)
    expect(accessView.sources[0]?.state).toBe('read')
    expect(accessView.sources[1]).toMatchObject({ kind: 'claude-code', state: 'unreadable', reason: 'access' })
    expect(JSON.stringify(accessView)).not.toMatch(CANARY)
    expect(accessRoute.logger.lines.map((line) => line.message).join(String.fromCharCode(10))).not.toMatch(CANARY)

    const registryRoute = await mountImportRoute(createAcceptanceWorld(), {
      workspaceRegistry: { list: () => { throw new Error('CANARY_REGISTRY') } },
    })
    const registry = await fetchScan(registryRoute.route)
    expect(registry.response.status).toBe(503)
    expect(registry.body).toEqual({ ok: false, error: { code: 'unavailable', message: expect.any(String) } })
    expect(JSON.stringify(registry.body)).not.toMatch(CANARY)
    expect(registryRoute.logger.lines.map((line) => line.message).join(String.fromCharCode(10))).not.toMatch(CANARY)
  })

  it('writes scanned servers in one atomic revision-fenced mutate enabling every workspace and clearing stale disabled', async () => {
    const world = createAcceptanceWorld()
    const { route } = await mountImportRoute(world)
    const view = await scanOk(route)
    const inputs = importableInputs(view)
    expect(inputs.map((input) => input.name)).toEqual([
      'codex_std', 'codex_remote', 'source_off', 'stale', 'claude_remote', 'proj_on', 'proj_off',
    ])
    const scope = new FakeScope(BASE_DOC())
    const creds = makeCredentials()
    const controller = new McpScopeController(scope, creds.gateway)
    const outcome = await controller.importServers({ servers: inputs, workspaceIds: view.workspaceIds })
    expect(outcome).toEqual({
      ok: true,
      enabledWorkspaces: 3,
      results: inputs.map((input) => ({ id: input.id, name: input.name, status: 'imported' })),
    })
    expect(scope.mutateCalls).toHaveLength(1)
    expect(scope.mutateCalls[0]!.expectedRevision).toBe(1)
    expect(creds.set).not.toHaveBeenCalled()
    expect(creds.unset).not.toHaveBeenCalled()
    expect(validateDoc(scope.mirror)).toEqual([])
    expect(JSON.stringify(scope.mirror)).not.toMatch(CANARY)
    expect(scope.mirror.servers.map((server) => server.serverName)).toEqual([
      'existing', 'codex_std', 'codex_remote', 'source_off', 'stale', 'claude_remote', 'proj_on', 'proj_off',
    ])
    expect(scope.mirror.servers[0]).toEqual(BASE_DOC().servers[0])
    expect(scope.mirror.disabled ?? {}).toEqual({ existing: true, keep: true })
    expect(Object.hasOwn(scope.mirror.disabled ?? {}, 'stale')).toBe(false)
    for (const workspaceId of WORKSPACES) {
      const row = scope.mirror.overrides[workspaceId] ?? {}
      for (const input of inputs) expect(Object.hasOwn(row, input.name)).toBe(true)
    }
    expect(scope.mirror.overrides['ws-a']).toMatchObject({ old: true })
    expect(scope.mirror.overrides['ws-other']).toEqual({ other: true })
    const sourceOff = scope.mirror.servers.find((server) => server.serverName === 'source_off') as unknown as Record<string, unknown>
    expect(sourceOff).toMatchObject({ transport: 'stdio', command: 'npx' })
    expect(Object.hasOwn(scope.mirror.overrides['ws-c']!, 'source_off')).toBe(true)
    const projOn = scope.mirror.servers.find((server) => server.serverName === 'proj_on') as unknown as Record<string, unknown>
    expect(projOn).toMatchObject({ cwd: '/work/proj' })
  })

  it('produces tools for existing and later sessions of imported workspaces only (real applier + ToolRuntime)', async () => {
    const h = await mountAgentHarness()
    try {
      const wsA = await h.addWorkspace('a')
      const wsB = await h.addWorkspace('b')
      const wsC = await h.addWorkspace('c')
      const existingA = h.spawnAgent('agent-a', wsA)
      const existingB = h.spawnAgent('agent-b', wsB)
      const outside = h.spawnAgent('agent-out', undefined, undefined, { cwd: wsA.path })
      const noWorkspace = h.spawnAgent('agent-none', undefined)
      for (const agent of [existingA, existingB, outside, noWorkspace]) h.createAgent(agent)
      await nextTask()

      const world = createAcceptanceWorld()
      const { route } = await mountImportRoute(world)
      const view = await scanOk(route)
      const scope = new FakeScope(BASE_DOC())
      const controller = new McpScopeController(scope, makeCredentials().gateway)
      const outcome = await controller.importServers({ servers: importableInputs(view), workspaceIds: view.workspaceIds })
      expect(outcome.ok).toBe(true)

      h.overrides = scope.mirror.overrides
      h.globalDisabled.clear()
      for (const name of Object.keys(scope.mirror.disabled ?? {})) h.globalDisabled.add(name)
      const TOOL = 'mcp__codex_std__echo'
      h.push('codex_std', 1, new Map([[TOOL, toolDef(TOOL)]]))
      await nextTask()
      expect(h.ctx.tools.get(TOOL, existingA)).toBeDefined()
      expect(h.ctx.tools.get(TOOL, existingB)).toBeDefined()
      expect(h.ctx.tools.get(TOOL, outside)).toBeUndefined()
      expect(h.ctx.tools.get(TOOL, noWorkspace)).toBeUndefined()
      expect(h.ctx.tools.get(TOOL)).toBeUndefined()
      expect(h.ctx.tools.getAll().some((entry) => entry.name === TOOL)).toBe(false)

      // ws-c had no session at import time; a session started there later sees the imported server.
      const laterC = h.spawnAgent('agent-c', wsC)
      h.createAgent(laterC)
      await nextTask()
      expect(h.ctx.tools.get(TOOL, laterC)).toBeDefined()

      // A workspace created after the import stays OFF (default OFF).
      const wsFuture = await h.addWorkspace('future')
      expect(h.overrides['ws-future']).toBeUndefined()
      const future = h.spawnAgent('agent-future', wsFuture)
      h.createAgent(future)
      await nextTask()
      expect(h.ctx.tools.get(TOOL, future)).toBeUndefined()

      // A removed workspace revokes its tools fail-closed.
      h.workspaces = h.workspaces.filter((workspace) => workspace.id !== wsA.id)
      h.applier.reconcile()
      await nextTask()
      expect(h.ctx.tools.get(TOOL, existingA)).toBeUndefined()
      expect(h.ctx.tools.get(TOOL, existingB)).toBeDefined()
    } finally {
      h.cleanup()
    }
  })

  it('imports from Add through preview, risk confirmation, forced rescan, atomic write and results', async () => {
    const world = createAcceptanceWorld()
    const { route } = await mountImportRoute(world)
    const scope = new FakeScope(BASE_DOC())
    const creds = makeCredentials()
    const controller = new McpScopeController(scope, creds.gateway)
    const mounted = mountSection(
      structuredClone(BASE_DOC()),
      {
        scanServerImports: () => sectionScan(route),
        importServers: (input) => controller.importServers(input as ImportServersInput),
      },
      { wsItems: WS },
    )
    await flush()
    buttonByText(mounted.host, t('add.add'))!.click()
    await flush()
    expect(mounted.calls.scans).toBe(0)
    const panel = await openImport(mounted, { actionLabel: t('importScan.action') })
    await waitFor(
      () => panel.textContent?.includes('https://remote.example/mcp') === true,
      'import preview',
    )
    expect(panel.textContent).toContain('https://remote.example/mcp')
    expect(panel.textContent).toContain('https://claude.example/mcp')
    expect(panel.textContent).toContain('srv.js')
    expect(panel.textContent).toContain('/work/proj')
    expect(panel.textContent).not.toContain('nope')
    expect(panel.textContent).toContain(t('importScan.source.codex'))
    expect(panel.textContent).toContain(t('importScan.source.claudeCode'))
    expect(panel.textContent).toContain(t('importScan.project', { project: 'proj' }))
    expect(panel.textContent).toContain(t('importScan.tag.blocked'))
    expect(panel.textContent).toContain(t('importScan.tag.disabled'))
    expect(panel.textContent).toContain(t('importScan.blocked.name-taken.detail', { detail: 'existing' }))
    expect(panel.textContent).toContain(t('importScan.blocked.credential'))
    expect(panel.textContent).toContain(t('importScan.enableAllHint', { count: 3 }))
    expect(panel.textContent).not.toMatch(CANARY)

    for (const name of ['codex_std', 'codex_remote', 'stale', 'claude_remote']) {
      expect(labelCheckbox(panel, name).checked).toBe(true)
    }
    for (const name of ['source_off', 'proj_on', 'proj_off', 'existing', 'official', 'orphan-row', 'bad_secret']) {
      expect(labelCheckbox(panel, name).checked).toBe(false)
    }
    // Source-disabled entries stay selectable (D3: importing enables them); blocked entries do not.
    expect(labelCheckbox(panel, 'proj_off').disabled).toBe(false)
    expect(labelCheckbox(panel, 'source_off').disabled).toBe(false)
    expect(labelCheckbox(panel, 'existing').disabled).toBe(true)
    expect(labelCheckbox(panel, 'official').disabled).toBe(true)
    expect(labelCheckbox(panel, 'bad_secret').disabled).toBe(true)
    labelCheckbox(panel, 'source_off').click()
    labelCheckbox(panel, 'proj_on').click()
    await flush()
    expect(buttonByText(panel, t('importScan.import', { count: 6 }))).toBeDefined()

    buttonByText(panel, t('importScan.import', { count: 6 }))!.click()
    await flush()
    expect(panel.textContent).toContain(t('importScan.riskTitle'))
    expect(panel.textContent).toContain(t('importScan.riskCommands'))
    for (const fragment of ['node', 'srv.js', '/work', 'npx', 'p.js', '/work/proj']) {
      expect(panel.textContent).toContain(fragment)
    }
    expect(panel.textContent).not.toMatch(CANARY)
    const confirm = buttonByText(panel, t('importScan.import', { count: 6 })) as HTMLButtonElement
    expect(confirm.disabled).toBe(true)
    labelCheckbox(panel, t('importScan.riskAck')).click()
    await flush()
    expect(confirm.disabled).toBe(false)
    confirm.click()
    await waitFor(() => panel.textContent?.includes(t('importScan.result.title')) === true, 'import results')

    expect(mounted.calls.scans).toBe(2)
    expect(mounted.calls.writes.filter((write) => write === 'importServers')).toHaveLength(1)
    const importedCall = mounted.calls.writeArgs.find((entry) => entry.action === 'importServers')
    expect(importedCall).toBeDefined()
    expect((importedCall!.args[0] as ImportServersInput).workspaceIds).toEqual([...WORKSPACES])
    expect(panel.textContent).toContain(t('importScan.result.summary', { imported: 6, skipped: 0 }))
    expect(panel.textContent).toContain(t('importScan.result.enabledAll', { count: 3 }))
    expect(panel.textContent).toContain(t('importScan.result.futureHint'))
    expect(panel.textContent).toContain(t('importScan.result.outsideHint'))
    for (const name of ['codex_std', 'source_off', 'proj_on']) expect(panel.textContent).toContain(name)
    expect(panel.textContent).not.toMatch(CANARY)

    expect(scope.mutateCalls).toHaveLength(1)
    expect(scope.mutateCalls[0]!.expectedRevision).toBe(1)
    expect(creds.set).not.toHaveBeenCalled()
    expect(creds.unset).not.toHaveBeenCalled()
    expect(validateDoc(scope.mirror)).toEqual([])
    expect(JSON.stringify(scope.mirror)).not.toMatch(CANARY)
    expect(scope.mirror.servers.map((server) => server.serverName)).toEqual([
      'existing', 'codex_std', 'codex_remote', 'source_off', 'stale', 'claude_remote', 'proj_on',
    ])
    expect(Object.hasOwn(scope.mirror.disabled ?? {}, 'stale')).toBe(false)
    expect(scope.mirror.disabled ?? {}).toEqual({ existing: true, keep: true })
    for (const workspaceId of WORKSPACES) {
      const row = scope.mirror.overrides[workspaceId] ?? {}
      for (const name of ['codex_std', 'codex_remote', 'stale', 'claude_remote', 'source_off', 'proj_on']) {
        expect(Object.hasOwn(row, name)).toBe(true)
      }
    }
    expect(scope.mirror.overrides['ws-other']).toEqual({ other: true })
    expect(scope.mirror.overrides['ws-a']).toMatchObject({ old: true })
    buttonByText(panel, t('importScan.result.done'))!.click()
    await flush()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(mounted.calls.refresh.some((entry) => entry.silent === false)).toBe(true)
  })

  it('returns to a stale preview without writing when the forced second scan no longer matches picks', async () => {
    const world = createAcceptanceWorld({
      files: { [CODEX_PATH]: '[mcp_servers.alpha]' + String.fromCharCode(10) + 'url = "https://one.example/mcp"' },
    })
    const { route } = await mountImportRoute(world)
    const importServers = vi.fn(async () => ({ ok: true as const, results: [], enabledWorkspaces: 0 }))
    const mounted = mountSection(
      { servers: [], overrides: {} },
      { scanServerImports: () => sectionScan(route), importServers: importServers as never },
      { wsItems: WS },
    )
    await flush()
    const panel = await openImport(mounted, { actionLabel: t('importScan.action') })
    await waitFor(() => panel.textContent?.includes('alpha') === true, 'import preview')
    expect(labelCheckbox(panel, 'alpha').checked).toBe(true)
    // The file changes between preview and confirmation: digest changes.
    world.files.set(CODEX_PATH, '[mcp_servers.alpha]' + String.fromCharCode(10) + 'url = "https://two.example/mcp"')
    buttonByText(panel, t('importScan.import', { count: 1 }))!.click()
    await waitFor(() => panel.textContent?.includes(t('importScan.stale')) === true, 'stale preview')
    expect(mounted.calls.scans).toBe(2)
    expect(importServers).not.toHaveBeenCalled()
    expect(mounted.calls.writes).toEqual([])
    expect(panel.textContent).not.toContain(t('importScan.result.title'))
    expect(labelCheckbox(panel, 'alpha').disabled).toBe(false)
  })

  it('renders zh preview and result copy without missing keys and without raw host text', async () => {
    const world = createAcceptanceWorld({
      files: { [CODEX_PATH]: '[mcp_servers.alpha]' + String.fromCharCode(10) + 'url = "https://zh.example/mcp"' },
      workspaceIds: ['ws-a', 'ws-b', 'ws-c'],
    })
    const { route } = await mountImportRoute(world)
    const importServers = vi.fn(async (input: unknown) => {
      const typed = input as ImportServersInput
      return {
        ok: true as const,
        enabledWorkspaces: typed.workspaceIds.length,
        results: typed.servers.map((server) => ({ id: server.id, name: server.name, status: 'imported' as const })),
      }
    })
    const mounted = mountSection(
      { servers: [], overrides: {} },
      { scanServerImports: () => sectionScan(route), importServers: importServers as never },
      { wsItems: WS, locale: 'zh' },
    )
    await flush()
    const panel = await openImport(mounted, { actionLabel: zh['importScan.action'] })
    await waitFor(
      () => panel.textContent?.includes(zh['importScan.source.codex']) === true,
      'zh import preview',
    )
    expect(panel.textContent).toContain(zh['importScan.title'])
    expect(panel.textContent).toContain(zh['importScan.source.codex'])
    buttonByText(panel, zh['importScan.import'].replace('{count}', '1'))!.click()
    await waitFor(() => panel.textContent?.includes(zh['importScan.result.title']) === true, 'zh results')
    expect(importServers).toHaveBeenCalledTimes(1)
    expect(panel.textContent).toContain(zh['importScan.result.summary'].replace('{imported}', '1').replace('{skipped}', '0'))
    expect(panel.textContent).toContain(zh['importScan.result.enabledAll'].replace('{count}', '3'))
    expect(panel.textContent).toContain(zh['importScan.result.futureHint'])
    expect(panel.textContent).toContain(zh['importScan.result.outsideHint'])
    expect(mounted.missing).toEqual([])
    expect(panel.textContent).not.toMatch(CANARY)
  })

  it('keeps the independent paste import flow and its source-disabled semantics', async () => {
    const added: unknown[] = []
    const mounted = mountSection(
      { servers: [], overrides: {} },
      { addServer: async (input) => { added.push(input); return { ok: true } } },
    )
    await flush()
    buttonByText(mounted.host, t('add.add'))!.click()
    await flush()
    buttonByText(mounted.host, t('add.importConfig'))!.click()
    await flush()
    setValue(
      dialog().querySelector('textarea')!,
      [
        '[mcp_servers.paste_off]',
        'command = "node"',
        'args = ["p.js"]',
        'enabled = false',
        'env = { PASTE_TOKEN = "CANARY_PASTE_ENV" }',
        '[mcp_servers.skip]',
        'command = "node"',
        'environment_id = "other"',
      ].join(String.fromCharCode(10)),
    )
    buttonByText(dialog(), t('import.parse'))!.click()
    await flush()
    buttonByText(dialog(), t('editor.importUse', { name: 'paste_off' }))!.click()
    await flush()
    expect(mounted.text()).toContain(t('editor.importedDisabled'))
    expect(mounted.text()).toContain(t('import.droppedFields', { field: 'env' }))
    expect(mounted.text()).not.toMatch(CANARY)
    expect(mounted.live.doc.servers).toHaveLength(0)
    expect(mounted.live.doc.overrides).toEqual({})
    buttonByText(mounted.host, t('editor.saveAndTest'))!.click()
    await flush()
    expect(added).toHaveLength(1)
    expect(added[0]).toMatchObject({
      enabled: false,
      server: { serverName: 'paste_off', transport: 'stdio', command: 'node', args: ['p.js'] },
      secrets: [],
    })
    expect(JSON.stringify(added)).not.toMatch(CANARY)
    expect(mounted.live.doc.overrides).toEqual({})
  })
})
