// dsh-chamber-mcp smoke driver: boot a SCRATCH dsh instance from the anchor CLI
// DSH_ANCHOR_CLI names — which must satisfy the plugin's declared
// `@deepseek-ai/dsh-*` PEER RANGE (the peers are the support contract; the
// default path is the chamber gateway's anchor, read at run time with
// cliVersion() rather than assumed) — and drive its HTTP RPC surface. boot()
// fails fast, naming the range it evaluated, for a CLI the peers do not cover.
// Wire generation used below:
// slash typert endpoints (/api/settings/describe etc.), payloads {args:{...}}
// inside the client-request envelope, launch-token cookie auth.
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import semver from 'semver'
import { inheritsTestRam } from '../lib/test-ram.mjs'

export const ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..')
export const SMOKE = join(ROOT, '.smoke')
export const WORK = inheritsTestRam() ? mkdtempSync(join(tmpdir(), 'smoke-')) : SMOKE
export const FIXTURE_TOOLS = ['mcp__fixture__echo', 'mcp__fixture__env_report']

/**
 * The generation range every `@deepseek-ai/dsh-*` peer declares. The driver
 * gates on the DECLARED range rather than a hand-kept list of generations, so
 * it can never refuse a CLI the runtime itself accepts (or wave through one the
 * runtime refuses). CI additionally requires the exact dev pin.
 *
 * @throws when the dsh peers stop sharing one range — the gate would then be
 *   ambiguous, and the manifest should be fixed rather than guessed around.
 */
export const PEER_RANGE = (() => {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  const ranges = [...new Set(Object.entries(manifest.peerDependencies ?? {})
    .filter(([name]) => String(name).startsWith('@deepseek-ai/dsh-'))
    .map(([, range]) => String(range)))]
  if (ranges.length !== 1) {
    throw new Error(`@deepseek-ai/dsh-* peers must share one generation range, found: ${ranges.join(' | ')}`)
  }
  return ranges[0]
})()

export const ANCHOR_CLI =
  process.env.DSH_ANCHOR_CLI ??
  '/root/.dsh-chamber/gateway/dsh-anchor/node_modules/@deepseek-ai/dsh/lib/bin.js'
// Spawn the anchor dsh and MCP fixture children with the interpreter the
// driver itself runs under (override with DSH_SMOKE_NODE for pinning).
export const NODE = process.env.DSH_SMOKE_NODE ?? process.execPath

export function log(...parts) { console.log(new Date().toISOString().slice(11, 19), ...parts) }

/**
 * Version of the `dsh` package a CLI file belongs to (`<pkg>/lib/bin.js`).
 * Recorded in every transcript so a run names the generation it exercised —
 * the anchor is whatever the gateway currently ships, not a pinned assumption.
 *
 * @param cliPath - path to the CLI entry (`lib/bin.js`).
 * @returns the version, or `unknown` when the layout differs.
 */
export function cliVersion(cliPath) {
  try {
    return JSON.parse(readFileSync(join(cliPath, '..', '..', 'package.json'), 'utf8')).version
  } catch {
    return 'unknown'
  }
}

let packed
/**
 * Pack the WORKING TREE once per driver process. Never trust a pre-existing
 * path on disk: the file name carries only name+version, so a tarball
 * left by an earlier revision is indistinguishable by name — and the install
 * step would then exercise that OLD package while the run reports green (the
 * failure mode the scratch-home wipe alone did not close).
 *
 * @returns absolute path of the freshly packed tarball.
 */
export function packPluginTgz() {
  if (packed) return packed
  const meta = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  mkdirSync(SMOKE, { recursive: true })
  execFileSync('npm', ['pack', '--pack-destination', SMOKE], {
    cwd: ROOT,
    stdio: 'inherit',
    // npm must never write to the (possibly read-only) user HOME.
    env: { ...process.env, npm_config_cache: join(WORK, 'npm-cache') },
  })
  // npm flattens @scope/name to scope-name in the tarball filename.
  const stem = meta.name.replace(/^@/u, '').replace('/', '-')
  packed = join(SMOKE, `${stem}-${meta.version}.tgz`)
  return packed
}

/**
 * Mask launch-token values in anything the driver echoes or writes.
 *
 * `dsh web` prints its startup URL carrying a FRESH process token on every
 * boot, and this driver forwards child output verbatim. Unmasked, every smoke
 * run commits a live GUI credential (it authenticates the instance's whole
 * Host API and WebSocket surface) into the evidence transcripts. The raw chunk
 * still reaches the URL parser below — only the transcript is masked.
 *
 * @param text - child output about to be echoed or written to an evidence log.
 * @returns the same text with every `token=<value>` replaced by `token=[redacted]`.
 */
export function maskSecrets(text) {
  return String(text).replace(/([?&\s]|^)token=[A-Za-z0-9._~-]+/gim, '$1token=[redacted]')
}

/**
 * Environment handed to the installer (`dsh plugin --profile web add`). It is
 * deliberately CONTROLLED rather than inherited: the profile owns its package
 * manager and store, while the invoking process (usually `npm run test:smoke`)
 * carries npm's own config channel — and the first install into a freshly wiped
 * scratch home failed while inheriting it. PATH, the DSH home contract and any
 * proxy/CA settings are forwarded; everything else is the profile's business.
 * Every run since has passed through the documented entry point.
 *
 * @returns the child environment.
 */
function installerEnv(home) {
  const proxy = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        /^(https?|no)_proxy$/i.test(key) ||
        ['TMPDIR', 'TMP', 'TEMP', 'NODE_COMPILE_CACHE'].includes(key) ||
        key === 'NODE_EXTRA_CA_CERTS' ||
        // A scratch home inside a checkout whose package.json declares
        // `packageManager` makes corepack's strict mode refuse pnpm; RELEASE.md
        // documents `COREPACK_ENABLE_STRICT=0` as the workaround, so the driver
        // has to forward it instead of filtering it out.
        key === 'COREPACK_ENABLE_STRICT',
    ),
  )
  return {
    ...proxy,
    PATH: dirname(NODE) + ':' + (process.env.PATH ?? ''),
    DSH_HOME: home,
    HOME: join(WORK, 'homedir'),
    DSH_TELEMETRY_DISABLED: '1',
  }
}

/** Exercise the profile installer and verify its result independently of CLI output. */
export function installPlugin(home, tgz, say) {
  const { name, version } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  say(`anchor CLI: ${ANCHOR_CLI} (dsh@${cliVersion(ANCHOR_CLI)})`)
  say(`tarball: ${tgz}`)
  const add = spawnSync(NODE, [ANCHOR_CLI, 'plugin', '--profile', 'web', 'add', `file:${tgz}`], {
    env: installerEnv(home), encoding: 'utf8', timeout: 180_000,
  })
  if (add.error) throw add.error
  if (add.status !== 0) {
    throw new Error(`dsh plugin add failed (${add.status}): ${maskSecrets(add.stderr || add.stdout).slice(-1200)}`)
  }
  const profile = join(home, 'profiles', 'web')
  const bundles = JSON.parse(readFileSync(join(profile, 'package.json'), 'utf8')).dsh.profile.bundles
  if (!bundles.includes(name)) throw new Error(`profile does not include ${name} after add`)
  const installed = JSON.parse(readFileSync(join(profile, 'node_modules', name, 'package.json'), 'utf8'))
  if (installed.version !== version) throw new Error(`installed ${name}@${installed.version} != working tree ${version}`)
  say(`installed: ${name}@${installed.version} from ${tgz.split('/').pop()}`)
}

export class Instance {
  constructor({ home, port, label = 'smoke' }) {
    this.home = home
    this.port = port
    this.label = label
    this.child = null
    this.base = `http://127.0.0.1:${port}`
    this.logPath = join(SMOKE, 'logs', `${label}.log`)
    this.jarPath = join(WORK, `${label}-cookies.txt`)
    mkdirSync(join(SMOKE, 'logs'), { recursive: true })
    mkdirSync(this.home, { recursive: true })
  }

  /** Boot dsh web headless against a scratch DSH_HOME. Resolves once the URL line appears. */
  async boot(timeoutMs = 60_000, extraEnv = {}) {
    // Peer range of the plugin under test: a CLI outside it is refused by the
    // runtime's own compatibility preflight at install and activation time, and
    // an older one cannot activate the entry at all (0.1.7 moved settings into
    // each entry's own Config), so fail with the range instead of a confusing
    // entry-activation error. `includePrerelease` mirrors the runtime's own
    // evaluation: the release candidates inside the range are supported ones.
    const anchorVersion = cliVersion(ANCHOR_CLI)
    if (!semver.satisfies(anchorVersion, PEER_RANGE, { includePrerelease: true })) {
      throw new Error(
        `anchor CLI is dsh@${anchorVersion} (${ANCHOR_CLI}); @dsh-chamber/mcp declares its @deepseek-ai/dsh-* peers as "${PEER_RANGE}" — ` +
        'point DSH_ANCHOR_CLI at a CLI inside that range (see docs/RELEASE.md §Pre-tag checklist)',
      )
    }
    const env = {
      ...process.env,
      // The anchor CLI runs under THIS driver's interpreter by default (NODE),
      // so the PATH entry is that interpreter's directory — a hard-coded nvm
      // path pinned the smoke to one machine and to an unsupported major.
      PATH: (process.env.DSH_SMOKE_NODE_BIN_DIR ?? dirname(process.execPath)) + ':' + (process.env.PATH ?? ''),
      DSH_HOME: this.home,
      HOME: join(WORK, 'homedir'),
      XDG_CONFIG_HOME: join(WORK, 'config'),
      XDG_DATA_HOME: join(WORK, 'data'),
      XDG_CACHE_HOME: join(WORK, 'cache'),
      DSH_TELEMETRY_DISABLED: '1',
      npm_config_cache: join(WORK, 'npm-cache'),
      ...extraEnv,
    }
    this.child = spawn(NODE, [ANCHOR_CLI, 'web', '--no-open', '--port', String(this.port)], {
      env, stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    this.child.stdout.on('data', (d) => { stdout += d; process.stdout.write(`[${this.label}:out] ${maskSecrets(d)}`) })
    this.child.stderr.on('data', (d) => process.stdout.write(`[${this.label}:err] ${maskSecrets(d)}`))
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (this.child.exitCode !== null) throw new Error(`instance ${this.label} exited early (${this.child.exitCode})`)
      const m = stdout.match(/dsh web: (http:\/\/\S+)/)
      if (m) {
        const url = new URL(m[1])
        const token = url.searchParams.get('token')
        // The web server mints the authority-bound cookie on GET /?token=… (303). Bootstrap it.
        const res = await fetch(url.href, { redirect: 'manual' }).catch(() => null)
        const setCookies = res?.headers.getSetCookie?.() ?? []
        if (setCookies.length === 0 && token) log(`note: no cookie minted (status ${res?.status})`)
        this.cookies = setCookies.map((c) => c.split(';')[0]).join('; ')
        log(`instance ${this.label} up at ${url.origin}`)
        return
      }
      await new Promise((r) => setTimeout(r, 250))
    }
    throw new Error(`instance ${this.label} did not come up in ${timeoutMs}ms`)
  }

  /** RPC call over the slash-typert wire. */
  async rpc(namespaceMethod, args = {}) {
    const [ns, method] = namespaceMethod.split('/')
    const url = `${this.base}/api/${ns}/${method}`
    const headers = { 'Content-Type': 'application/json' }
    if (this.cookies) headers.Cookie = this.cookies
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ type: 'client-request', rpcId: `r${Math.random().toString(36).slice(2)}`, method: `${ns}/${method}`, payload: { args } }),
    })
    const body = await res.json()
    const out = body?.result
    if (out?.ok === false) {
      const err = out.error
      throw new Error(`rpc ${ns}/${method} failed: ${err.code}: ${err.message}`)
    }
    if (out?.ok !== true) throw new Error(`rpc ${ns}/${method} unexpected envelope: ${JSON.stringify(body).slice(0, 300)}`)
    return out.value
  }

  /** Wait for both fixture tools, including after a restart without a settings edit. */
  async waitForFixtureTools() {
    const url = new URL('/api/mcp-scope.tools?server=fixture', this.base)
    const signal = AbortSignal.timeout(15_000)
    while (!signal.aborted) {
      const res = await fetch(url, { signal, headers: { Cookie: this.cookies } })
      const body = await res.json()
      const names = body.ok ? body.value.tools.map((tool) => tool.publicName) : []
      if (FIXTURE_TOOLS.every((name) => names.includes(name))) return names
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    throw new Error('Fixture tools did not sync within 15 seconds')
  }

  async stop() {
    if (!this.child) return
    const child = this.child
    if (child.exitCode == null && child.signalCode == null) {
      await new Promise((resolve) => {
        const timer = setTimeout(() => child.kill('SIGKILL'), 3000)
        child.once('exit', () => {
          clearTimeout(timer)
          resolve()
        })
        child.kill('SIGTERM')
      })
    }
    this.child = null
  }
}
