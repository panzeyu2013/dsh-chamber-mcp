/**
 * Shared real-service mount recipe for host suites on dsh 0.2.3.
 *
 * The 0.2.3 line adds sessionProjections to the SystemPrompt plugin's injects,
 * so a bare ctx.plugin(SystemPrompt) stays PENDING (fiber.await() resolves for a
 * pending fiber) and every downstream factory ctx is undefined. Mount the
 * projection registry first, then SystemPrompt, then the real ToolRuntime, then
 * the tools-injecting factory ctx that agent scopes derive from.
 *
 * @module
 */

import type { Context } from '@deepseek-ai/cordis'
import SessionProjections from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { ToolDefinition, ToolRegistry } from '@deepseek-ai/dsh-tools'

/** Minimal root registry: alpha.4 requires a selected root for real compositions. */
class TestToolRoot implements ToolRegistry {
  private readonly own = new Map<string, ToolDefinition>()
  private readonly sources = new Set<Pick<ToolRegistry, 'get' | 'getAll'>>()

  register(tool: ToolDefinition): () => void {
    this.own.set(tool.name, tool)
    return () => void this.own.delete(tool.name)
  }

  include(source: Pick<ToolRegistry, 'get' | 'getAll'>): () => void {
    this.sources.add(source)
    return () => void this.sources.delete(source)
  }

  get(name: string, scope?: Parameters<ToolRegistry['get']>[1]): ToolDefinition | undefined {
    const own = this.own.get(name)
    if (own !== undefined) return own
    for (const source of this.sources) {
      const found = source.get(name, scope)
      if (found !== undefined) return found
    }
    return undefined
  }

  getAll(scope?: Parameters<ToolRegistry['getAll']>[0]): readonly ToolDefinition[] {
    const out = [...this.own.values()]
    for (const source of this.sources) out.push(...source.getAll(scope))
    return out
  }
}

/** Contexts the recipe provides. */
interface RealMount {
  /** The tools-injecting fiber ctx under which agent scopes are created. */
  readonly factoryCtx: Context
}

/**
 * Mount real services and return the factory ctx.
 * @param ctx - root context of the suite.
 * @param options - optional stub prompt executor.
 * @returns the factory ctx under which agent scopes resolve tools.
 */
export async function mountReal(ctx: Context): Promise<RealMount> {
  await ctx.plugin(SessionProjections)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  // alpha.4 requires a selected root registry; the production app loads one.
  ctx.tools.setRoot(new TestToolRoot())
  let factoryCtx!: Context
  const factoryPlugin = function agentFactory(c: Context): void {
    factoryCtx = c
  }
  ;(factoryPlugin as unknown as { inject: string[] }).inject = ['tools']
  await ctx.plugin(factoryPlugin)
  return { factoryCtx }
}
