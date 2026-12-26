import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'

/** Only the workspace that accounts this session may grant access. */
export interface WorkspaceRegistryLike {
  resolveBySession(sessionId: SessionId): { readonly id: string } | undefined
}

/**
 * dsh 0.4 records membership independently of environment directories. An
 * unaccounted delegation child may follow its parent session, including a
 * directly accounted parent whose agent has already gone away. A normal fork
 * never inherits access. Missing ancestry, cycles and lookup failures deny.
 */
export function workspaceIdOf(
  agent: Agent,
  registry: WorkspaceRegistryLike,
  getAgent: (id: SessionId) => Agent | undefined,
): string | undefined {
  try {
    let id = agent.id
    let current: Agent | undefined = agent
    const seen = new Set<SessionId>()
    while (!seen.has(id)) {
      const owner = registry.resolveBySession(id)
      if (owner !== undefined) return owner.id
      current ??= getAgent(id)
      if (current?.id !== id) return undefined
      const header = current.session.header
      if (header.origin !== 'subagent' || !header.parentSession) return undefined
      seen.add(id)
      id = header.parentSession
      current = undefined
    }
  } catch {
    // A registry failure must also revoke a previously published generation.
    return undefined
  }
  return undefined
}
