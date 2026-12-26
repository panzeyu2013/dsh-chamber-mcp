// A loopback DeepSeek Messages endpoint. Keep only model-facing tool names
// and a known workspace label. Never log headers, prompts or request bodies.
import { createServer } from 'node:http'
import { once } from 'node:events'
import { appendFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

export async function startMock(port, logPath) {
  const turns = []
  // Match the most recent marker when the conversation includes earlier turns.
  const prompts = Object.fromEntries(['granted', 'revoked', 'unassigned', 'off', 'on'].map(key => [key, 'Reply pong ' + randomUUID()]))
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/messages') {
      res.writeHead(404).end()
      return
    }
    try {
      let body = ''
      req.setEncoding('utf8')
      for await (const chunk of req) body += chunk
      const { model, messages, tools = [] } = JSON.parse(body)
      const workspace = messages.toReversed().filter(message => message.role === 'user')
        .map(message => Object.keys(prompts).find(key => JSON.stringify(message.content).includes(prompts[key])))
        .find(Boolean)
      // Title generation also sees the prompt but has no tools.
      const names = tools.map((tool) => tool.name)
      const record = { workspace, model, tools: names }
      appendFileSync(logPath, JSON.stringify(record) + '\n')
      if (workspace && names.length > 0) turns.push(record)

      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      const send = (type, data = {}) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
      send('message_start', { message: {
        id: randomUUID(), type: 'message', role: 'assistant', model, content: [],
        usage: { input_tokens: 1, output_tokens: 0 },
      } })
      send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
      send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'pong' } })
      send('content_block_stop', { index: 0 })
      send('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } })
      send('message_stop')
      res.end()
    } catch {
      if (!res.headersSent) res.writeHead(400)
      res.end()
    }
  })
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    prompts,
    close() {
      server.close()
      server.closeAllConnections()
    },
    async waitForTurn(workspace) {
      const deadline = Date.now() + 30_000
      while (Date.now() < deadline) {
        const turn = turns.find((entry) => entry.workspace === workspace)
        if (turn) return turn.tools
        await delay(100)
      }
      throw new Error(`No model request with tools for the ${workspace} workspace within 30 seconds`)
    },
  }
}
