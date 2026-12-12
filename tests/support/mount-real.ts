/**
 * The real dsh service chain used by the production mount and agent tests.
 * A pending Cordis fiber can resolve await() without providing its service.
 * Mount the dependencies in order and check the final injection explicitly.
 */
import type { Context } from '@deepseek-ai/cordis'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjections from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'

interface RealMount {
  /** Context under which agent scopes are created. */
  readonly factoryCtx: Context
}

export async function mountReal(ctx: Context): Promise<RealMount> {
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjections)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  let factoryCtx: Context | undefined
  await ctx.inject(['tools'], (scope) => { factoryCtx = scope })
  if (!factoryCtx) throw new Error('dsh tools service did not activate')
  return { factoryCtx }
}
