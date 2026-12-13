// M0 smoke for dsh-chamber-mcp against a scratch instance booted from the
// DSH_ANCHOR_CLI anchor, which must be a CLI of the single declared line, dsh
// 0.3.0-alpha.1 (the run transcript records the version it actually used; boot()
// fails fast otherwise).
// Phases: setup (workspaces/creds/baseline), install (dsh plugin add tgz + restart),
// plugin (namespace R/W + revision conflict), gate (server add → spawn → sessions in
// two workspaces with ws-b off → toggle ws-b on and off).
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Instance, SMOKE, WORK, ROOT, NODE, installPlugin, log, packPluginTgz } from './instance.mjs'

const PORT = Number(process.env.DSH_SMOKE_PORT_M0 ?? 32131)
const HOME = join(WORK, 'm0-home')
const PKG_META = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const PKG_NAME = PKG_META.name
// Freshly packed from the working tree on every run (see packPluginTgz).
const TGZ = packPluginTgz()

const FIXTURE = join(ROOT, 'scripts', 'smoke', 'fixture', 'echo-server.mjs')
const WS_A = join(WORK, 'm0-ws-a')
const WS_B = join(WORK, 'm0-ws-b')
const OUT = join(SMOKE, 'logs', 'M0-raw.log')

const inst = new Instance({ home: HOME, port: PORT, label: 'm0' })
const evidence = []
const say = (m) => { evidence.push(m); log(m) }
const step = (m) => say(`\n=== ${m}`)

// A scratch instance must actually be scratch: a $DSH_HOME left by an earlier
// run still has the plugin installed (often from a since-deleted tarball), so
// the install phase fails on the stale profile dependency while the rest of the
// run carries on against the OLD package — evidence that looks green and proves
// nothing. Wipe the home and the workspace dirs before booting.
for (const dir of [HOME, WS_A, WS_B]) rmSync(dir, { recursive: true, force: true })
for (const dir of [HOME, WS_A, WS_B]) mkdirSync(dir, { recursive: true })

// ── phase: setup ────────────────────────────────────────────────────────────
async function run() {
  step('boot scratch instance')
  await inst.boot()
  inst.cookies && say(`cookie minted (${inst.cookies.length > 0 ? 'yes' : 'no'})`)

  step('workspace.create ws-a/ws-b')
  const a = await inst.rpc('workspace/create', { request: { path: WS_A } })
  const b = await inst.rpc('workspace/create', { request: { path: WS_B } })
  const WA = a.workspace?.workspaceId ?? a.workspaceId, WB = b.workspace?.workspaceId ?? b.workspaceId
  say(`ws-a ${JSON.stringify(WA)} created=${a.created}`)
  say(`ws-b ${JSON.stringify(WB)} created=${b.created}`)

  step('baseline: plugin-inventory before install')
  const inv0 = await inst.rpc('pluginInventory/list', {})
  const hasMine0 = inv0.entries.some((e) => e.moduleName === PKG_NAME)
  say(`${PKG_NAME} row present before install: ${hasMine0}`)

  step('baseline: settings describe (ns count)')
  const s0 = await inst.rpc('settings/describe')
  say(`namespaces: ${s0.namespaces.map((n) => n.ns).join(', ')}`)
  say(`mcp-scope present before install: ${s0.namespaces.some((n) => n.ns === 'mcp-scope')}`)

  step('stop for install')
  await inst.stop()

  // ── phase: install (user-install command, real) ──────────────────────────────
  step('dsh plugin --profile web add file:<tgz>')
  installPlugin(HOME, TGZ, say)

  step('reboot after install')
  await inst.boot()

  step('plugin-inventory after install')
  const inv1 = await inst.rpc('pluginInventory/list', {})
  const row = inv1.entries.find((e) => e.moduleName === PKG_NAME)
  say(`inventory: ${row?.moduleName}`)
  // The package icon rides the same inventory row: app-boot turns package.json
  // icon into a data URL. A missing/torn icon is a silent default-artwork
  // fallback in the Plugins page, so the live smoke fails on it instead.
  const packageIcon = row?.meta?.icon
  if (typeof packageIcon !== 'string' || !packageIcon.startsWith('data:image/svg+xml;base64,')) {
    throw new Error(`plugin inventory row carries no SVG icon data URL: ${String(packageIcon)}`)
  }
  say(`package icon: ${packageIcon.slice(0, 56)}… (${packageIcon.length} chars)`)

  step('settings describe: mcp-scope namespace')
  const s1 = await inst.rpc('settings/describe')
  const ns = s1.namespaces.find((n) => n.ns === 'mcp-scope')
  say(`mcp-scope ns: revision=${ns?.revision} value=${JSON.stringify(ns?.value)}`)
  say(`schema kind: ${JSON.stringify(ns?.schema)?.slice(0, 140)}...`)

  // ── phase: credentials + server add ─────────────────────────────────────────
  step('credentials.set MCP_SCOPE_TEST_TOKEN')
  await inst.rpc('credentials/set', { ref: 'MCP_SCOPE_TEST_TOKEN', value: 'smoke-secret-123' })
  const cred = await inst.rpc('credentials/describe', { refs: ['MCP_SCOPE_TEST_TOKEN'] })
  if (JSON.stringify(cred).includes('smoke-secret-123')) throw new Error('credential value exposed by describe')
  say('value never rides the wire: true')

  step('settings.mutate: add stdio server (fixture)')
  const serverDef = {
    serverName: 'fixture',
    transport: 'stdio',
    command: NODE,
    args: [FIXTURE],
    envKeys: ['MCP_SCOPE_TEST_TOKEN'],
  }
  await inst.rpc('settings/mutate', {
    ns: 'mcp-scope', ops: [{ op: 'set', path: ['servers'], value: [serverDef] }],
    expectedRevision: ns.revision,
  })
  const s2 = await inst.rpc('settings/describe')
  const ns2 = s2.namespaces.find((n) => n.ns === 'mcp-scope')
  say(`after mutate: revision=${ns2.revision} servers=${JSON.stringify(ns2.value.servers)}`)

  step('stale-revision write refused')
  let conflict = null
  try {
    await inst.rpc('settings/mutate', { ns: 'mcp-scope', ops: [{ op: 'set', path: ['servers'], value: [] }], expectedRevision: ns.revision })
  } catch (e) { conflict = String(e) }
  if (!conflict?.includes('conflict')) throw new Error('expected a stale revision conflict')
  say('settings-conflict observed: true')

  step('wait for supervisor connect + sync (route evidence)')
  const listed = await inst.waitForFixtureTools()
  say(`listed ${listed.length} tools: ${listed.join(', ')}`)

  step('restart: the configured server must come back WITHOUT a settings write')
  // The loader applies an entry's Config by creating its fiber and emits
  // loader/volatile-update only for an in-place commit, so this leg pins the
  // activation pass: without the initial reconcile the server would stay
  // unstarted until a later settings write, and this re-assert catches it.
  await inst.stop()
  await inst.boot()
  const relisted = await inst.waitForFixtureTools()
  say(`after restart: listed ${relisted.length} tools: ${relisted.join(', ')}`)

  // ── phase: workspace gate ────────────────────────────────────────────────────
  step('enable fixture for ws-a only (MCP is off by default)')
  await inst.rpc('settings/mutate', {
    ns: 'mcp-scope',
    ops: [
      { op: 'set', path: ['overrides', WA, 'fixture'], value: true },
      { op: 'unset', path: ['overrides', WB, 'fixture'] },
    ],
  })
  const scopeDoc = async () =>
    (await inst.rpc('settings/describe')).namespaces.find((n) => n.ns === 'mcp-scope')?.value
  const enabledA = await scopeDoc()
  if (enabledA?.overrides?.[WA]?.fixture !== true || enabledA?.overrides?.[WB]?.fixture === true) {
    throw new Error('workspace gate enable did not select ws-a only')
  }
  say('ws-a override on, ws-b override off')

  step('create session in ws-a (workspace gate on; M1 asserts model-facing tools)')
  const sa = await inst.rpc('session/create', { request: { workspaceId: WA } })
  if (!sa.sessionId) throw new Error('session/create returned no ws-a session id')
  say(`session-a ${sa.sessionId}`)

  step('create session in ws-b (workspace gate off; M1 asserts no fixture tools)')
  const sb = await inst.rpc('session/create', { request: { workspaceId: WB } })
  if (!sb.sessionId) throw new Error('session/create returned no ws-b session id')
  say(`session-b ${sb.sessionId}`)

  step('flip ws-b ON (override asserted; model-facing push covered by M1)')
  await inst.rpc('settings/mutate', { ns: 'mcp-scope', ops: [{ op: 'set', path: ['overrides', WB, 'fixture'], value: true }] })
  if ((await scopeDoc())?.overrides?.[WB]?.fixture !== true) throw new Error('ws-b override was not set')

  step('flip ws-b OFF again (override asserted; revocation covered by M1)')
  await inst.rpc('settings/mutate', { ns: 'mcp-scope', ops: [{ op: 'unset', path: ['overrides', WB, 'fixture'] }] })
  if ((await scopeDoc())?.overrides?.[WB]?.fixture === true) throw new Error('ws-b override was not cleared')
  say('ws-b override on/off observed')
}

try {
  await run()
} finally {
  await inst.stop()
}
mkdirSync(join(SMOKE, 'logs'), { recursive: true })
writeFileSync(OUT, evidence.join('\n') + '\n')
log(`evidence written to ${OUT}`)
