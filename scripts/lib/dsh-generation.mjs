// Both the committed lock and a fresh generation install must agree all the
// way down the tree. A compatible peer range can still admit a second line.
export function assertDshGeneration(packages, expected) {
  if (!packages?.['node_modules/@deepseek-ai/dsh-mcp-client']) {
    throw new Error('No locked dsh MCP client installation')
  }
  for (const [key, entry] of Object.entries(packages)) {
    if (key.split('node_modules/').at(-1).startsWith('@deepseek-ai/dsh-') && entry.version !== expected) {
      throw new Error(`${key} resolves to ${entry.version}, expected ${expected}`)
    }
  }
}
