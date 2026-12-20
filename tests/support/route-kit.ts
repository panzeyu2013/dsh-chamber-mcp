import { Context } from '@deepseek-ai/cordis'
import type { HostLogger } from '../../src/log.js'
import type { ManagerHandle } from '../../src/manager.js'
import { registerMcpScopeRoutes, type McpScopeRouteOptions } from '../../src/routes.js'
import type { RuntimeActionResult, RuntimeAuthorizeResult, RuntimePhase } from '../../src/shared/wire.js'
import { waitFor } from './wait.js'

export interface RegisteredRoute {
  path: string
  methods: readonly string[]
  requestBody: string
  fetch: (request: Request) => Promise<Response>
}

/** Register the real routes on a test connection and wait for Cordis activation. */
export async function mountRoutes(
  manager: ManagerHandle,
  options: {
    ctx?: Context
    connection?: boolean
    mcpManager?: unknown
    logger?: HostLogger
    routeOptions?: McpScopeRouteOptions
  } = {},
) {
  const routes = new Map<string, RegisteredRoute>()
  const ctx = options.ctx ?? new Context()
  if (options.mcpManager !== undefined) ctx.provide('mcpManager', options.mcpManager as never)
  if (options.connection !== false) {
    ctx.provide('connection', {
      fetch: {
        register(route: RegisteredRoute) {
          routes.set(route.path, route)
          return async () => { routes.delete(route.path) }
        },
      },
    } as never)
  }
  registerMcpScopeRoutes(ctx, manager, options.logger, options.routeOptions)
  if (options.connection === false) await new Promise<void>(resolve => setImmediate(resolve))
  else await waitFor(() => routes.size >= 4, 'the four MCP routes', 5_000)
  return { routes, ctx }
}

export const action = (name: string, phase: RuntimePhase = 'connecting'): RuntimeActionResult => ({ name, phase })

export const authorizeResult = (name: string): RuntimeAuthorizeResult => ({
  name,
  phase: 'waiting-authorization',
  authorization: { id: 'attempt-1', phase: 'waiting-browser', authorizationUrl: 'https://as.example/auth' },
})

/** Full ManagerHandle stub; every method is overridable per test. */
export function fakeManager(patch: Partial<ManagerHandle> = {}): ManagerHandle {
  const base: ManagerHandle = {
    reconcile: () => {},
    dispose: async () => {},
    runtimeStatus: () => ({ v: 1 as const, at: 42, servers: [] }),
    toolList: () => undefined,
    connect: async (name: string) => action(name),
    disconnect: async (name: string) => action(name, 'stopped'),
    restart: async (name: string) => action(name),
    test: async () => ({ ok: true, toolCount: 3 }),
    waitForChange: async () => {},
    authorize: async (name: string) => authorizeResult(name),
    cancelAuthorization: async (name: string) => action(name, 'waiting-authorization'),
    signOut: async (name: string) => action(name, 'waiting-authorization'),
    // Replaced below with a dispatcher over the MERGED handle so a patched
    // method (e.g. a restart that never settles) is what the route awaits.
    runAction: async () => { throw new Error('fakeManager: runAction not wired') },
  }
  const merged: ManagerHandle = { ...base, ...patch }
  if (patch.runAction === undefined) {
    merged.runAction = async (request, options) => {
      switch (request.action) {
        case 'connect':
          return merged.connect(request.server)
        case 'disconnect':
          return merged.disconnect(request.server)
        case 'restart':
          return merged.restart(request.server)
        case 'test':
          return merged.test(request.server, request.probe, options?.signal)
        case 'authorize':
          return merged.authorize(request.server)
        case 'cancel-authorization':
          return merged.cancelAuthorization(request.server, request.attemptId as string)
        case 'sign-out':
          return merged.signOut(request.server)
      }
    }
  }
  return merged
}
