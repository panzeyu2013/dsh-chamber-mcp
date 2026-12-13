/** Shared runtime-wire fixtures for the client and acceptance suites. */

/** JSON response with the content type the runtime store parses. */
export const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/** One status-wire row (wire v2: phase + configured + toolCount). */
export const liveView = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  phase: 'connected' as const,
  configured: true,
  attempts: 0,
  maxAttempts: 10,
  toolCount: 2,
  ...extra,
})
