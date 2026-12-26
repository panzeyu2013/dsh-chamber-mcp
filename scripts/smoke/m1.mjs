// Verify workspace isolation at the actual model boundary, through a scratch dsh web profile.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { FIXTURE_TOOLS, Instance, SMOKE, WORK, ROOT, NODE, installPlugin, log, packPluginTgz } from './instance.mjs'
import { startMock } from './mock-llm.mjs'

const TGZ = packPluginTgz()
const PORT = Number(process.env.DSH_SMOKE_PORT_M1 ?? 32132)
const MOCK_PORT = Number(process.env.DSH_SMOKE_PORT_MOCK ?? 0)
const HOME = join(WORK, 'm1-home')
const ON_DIR = join(WORK, 'm1-on')
const OFF_DIR = join(WORK, 'm1-off')
const REQ_LOG = join(SMOKE, 'logs', 'llm-requests.jsonl')
const OUT = join(SMOKE, 'logs', 'M1-raw.log')

// Scratch means scratch: wipe the home and the two workspace dirs first, or a
// stale install from an earlier run silently becomes the thing under test (see
// the same note in m0.mjs).
for (const dir of [HOME, ON_DIR, OFF_DIR]) rmSync(dir, { recursive: true, force: true })
for (const dir of [HOME, ON_DIR, OFF_DIR]) mkdirSync(dir, { recursive: true })
rmSync(REQ_LOG, { force: true })

const inst = new Instance({ home: HOME, port: PORT, label: 'm1' })
const evidence = []
const say = (m) => { evidence.push(m); log(m) }

const mock = await startMock(MOCK_PORT, REQ_LOG)
const follows = []
try {
  await inst.boot()
  await inst.stop()
  installPlugin(HOME, TGZ, say)
  await inst.boot(60_000, { DEEPSEEK_BASE_URL: mock.url, DEEPSEEK_API_KEY: 'sk-mock-123' })

  // credentials: provider key + server env token
  await inst.rpc('credentials/set', { ref: 'DEEPSEEK_API_KEY', value: 'sk-mock-123' })
  await inst.rpc('credentials/set', { ref: 'MCP_SCOPE_TEST_TOKEN', value: 'smoke-secret-123' })

  // workspaces
  const on = await inst.rpc('workspace/create', { request: { path: ON_DIR } })
  const off = await inst.rpc('workspace/create', { request: { path: OFF_DIR } })
  const onId = on.workspace?.workspaceId, offId = off.workspace?.workspaceId
  if (!onId || !offId || onId === offId) throw new Error('Expected two distinct workspaces')
  say(`on-workspace=${onId} off-workspace=${offId}`)

  // A shared main directory must never grant access to a sibling workspace.
  const moved = await inst.rpc('workspace/updateEnvironment', { request: {
    environmentId: off.workspace.defaultEnvironmentId, resources: [{ kind: 'dir', path: ON_DIR }],
  } })
  if (moved.environment?.resources[0]?.path !== on.workspace.path) throw new Error('Workspaces must share a directory')
  say('same directory, distinct workspace IDs')

  // define the fixture server (stdio) with env key
  const servers = [{
    serverName: 'fixture', transport: 'stdio',
    command: NODE,
    args: [join(ROOT, 'scripts', 'smoke', 'fixture', 'echo-server.mjs')],
    envKeys: ['MCP_SCOPE_TEST_TOKEN'],
  }]
  say('servers: ' + JSON.stringify(servers.map((s) => s.serverName)))
  await inst.rpc('settings/mutate', {
    ns: 'mcp-scope',
    ops: [
      { op: 'set', path: ['servers'], value: servers },
      // Presence IS the enable (MCP is off by default): the on-workspace gets
      // the record, the off-workspace keeps none.
      { op: 'set', path: ['overrides', onId, 'fixture'], value: true },
      { op: 'unset', path: ['overrides', offId, 'fixture'] },
    ],
  })
  await inst.waitForFixtureTools()

  // sessions
  const sOn = await inst.rpc('session/create', { request: { workspaceId: onId } })
  const sOff = await inst.rpc('session/create', { request: { workspaceId: offId } })
  const unassigned = await inst.rpc('session/create', { request: { cwd: ON_DIR } })
  say(`session-on=${sOn.sessionId} session-off=${sOff.sessionId}`)

  // A session is active once its follow stream delivers the initial snapshot.
  function openFollow(sessionId, tag) {
    const socket = new WebSocket(`ws://127.0.0.1:${PORT}/api/remote.mux`, {
      headers: { Cookie: inst.cookies },
    })
    follows.push(socket)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`No session snapshot for ${tag}`)), 15_000)
      socket.onopen = () => socket.send(JSON.stringify({
        type: 'open', streamId: tag, endpoint: 'session/follow',
        payload: { args: { request: { address: { kind: 'session', sessionId }, maxMessages: 50 } } },
      }))
      socket.onerror = socket.onclose = () => {
        clearTimeout(timer)
        reject(new Error(`Session follow failed for ${tag}`))
      }
      socket.onmessage = (ev) => {
        let frame
        try { frame = JSON.parse(String(ev.data)) } catch { return }
        if (frame.type !== 'item' || frame.value?.type !== 'snapshot') return
        socket.onmessage = null
        clearTimeout(timer)
        say(`follow ${tag}: snapshot delivered`)
        resolve()
      }
    })
  }
  await Promise.all([openFollow(sOn.sessionId, 'on'), openFollow(sOff.sessionId, 'off'), openFollow(unassigned.sessionId, 'unassigned')])

  async function capture(sessionId, workspace) {
    await inst.rpc('session/prompt', {
      request: { requestId: randomUUID(), sessionId, mode: 'steer', content: [{ type: 'text', text: mock.prompts[workspace] }] },
    })
    const names = await mock.waitForTurn(workspace)
    say(`${workspace}-workspace tools: [${names.join(', ')}]`)
    return names
  }
  const enabled = await capture(sOn.sessionId, 'on')
  const disabled = await capture(sOff.sessionId, 'off')
  const outside = await capture(unassigned.sessionId, 'unassigned')
  const ok = FIXTURE_TOOLS.every((name) => enabled.includes(name)) &&
    ![...disabled, ...outside].some((name) => name.startsWith('mcp__fixture__'))
  if (!ok) throw new Error('Expected both fixture tools exclusively in the enabled workspace')

  // Verify live revocation and enablement on the very same two sessions.
  await inst.rpc('settings/mutate', { ns: 'mcp-scope', ops: [
    { op: 'unset', path: ['overrides', onId, 'fixture'] },
    { op: 'set', path: ['overrides', offId, 'fixture'], value: true },
  ] })
  const revoked = await capture(sOn.sessionId, 'revoked')
  const granted = await capture(sOff.sessionId, 'granted')
  if (revoked.some(name => name.startsWith('mcp__fixture__')) ||
      !FIXTURE_TOOLS.every(name => granted.includes(name))) throw new Error('Live workspace switch failed')
  say('R3-live-capture: PASS')
} finally {
  for (const ws of follows) ws.close()
  await inst.stop()
  mock.close()
  writeFileSync(OUT, evidence.join('\n') + '\n')
}
log(`evidence written to ${OUT}`)
