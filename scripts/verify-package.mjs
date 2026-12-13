#!/usr/bin/env node
/**
 * Package-content and consumer verification (CI gate `verify:package`):
 *  1. explicit build, then npm pack into a scratch dir;
 *  2. assert the tarball carries ONLY the publish allowlist (package.json,
 *     README.md, LICENSE, cordis.patch.yml, icon.svg, lib/**) while still
 *     requiring the expected entries — any entry outside the allowlist fails;
 *     the packed package.json name/version/icon must equal the source manifest;
 *     the packed bytes must also satisfy the app-boot package-icon contract
 *     (manifest icon, one well-formed <svg> root with xmlns, the four plug
 *     paths, 256 KiB cap) and the lock's top-level version must match;
 *  3. extract the tarball, typecheck a small consumer against BOTH entry points
 *     (`@dsh-chamber/mcp` host types and `@dsh-chamber/mcp/client`) with peer
 *     types resolved from the repo tree, then import the EXTRACTED host entry
 *     (`node_modules/@dsh-chamber/mcp/lib/index.js`) and assert its exports;
 *  4. assert the shipped browser half requires ONLY the React platform
 *     modules (the client-bundle purity invariant — every `@deepseek-ai/*`
 *     import must be type-only and erased);
 *  5. drive the built browser half through the loader wrapper in jsdom and
 *     assert its MCP tool-row registrations, states and interaction
 *     (`scripts/verify-client-artifact.mjs`);
 *  6. determinism spot check: a second build must produce identical
 *     lib/index.js and lib/client.js.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { iconProblems } from './icon-check.mjs'
import { assertDshGeneration } from './lib/dsh-generation.mjs'
import { inheritsTestRam } from './lib/test-ram.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const pkgName = pkg.name
// Version identity (AGENTS.md): package.json == package-lock \`packages[""]\`.
// No other gate compares the lock's root version, so a hand bump that forgot
// \`npm install --package-lock-only\` would ship a mismatched pair silently.
const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'))
const lockRoot = lock.packages?.['']
if (lockRoot?.version !== pkg.version || lockRoot?.name !== pkg.name) {
  throw new Error(
    'package.json ' + pkg.name + '@' + pkg.version + ' != package-lock root '
    + String(lockRoot?.name) + '@' + String(lockRoot?.version) + ' — regenerate the lockfile',
  )
}
// The lock's TOP-LEVEL version is a second copy of the same field; nothing else
// reads it, so a hand bump that only edits packages[""] would still pass every
// gate while shipping a lock that claims another version.
if (lock.version !== pkg.version) {
  throw new Error(
    'package.json ' + pkg.version + ' != package-lock top-level version ' + String(lock.version),
  )
}
// The lock's root block must describe the SAME surface as the manifest. Name and
// version were the only comparison, so widening a peer range (or adding
// peerDependenciesMeta) without regenerating the lock stayed invisible — the
// lock then records a contract the published tarball does not have.
const surface = ['engines', 'dependencies', 'devDependencies', 'peerDependencies', 'peerDependenciesMeta']
// Key order is not part of the contract: npm rewrites the lock's root block in
// alphabetical order on every install, so a correct lock written by hand (or by
// a different npm build) would fail an order-sensitive comparison while
// declaring exactly the same surface.
const canonical = (value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, nested]) => [key, canonical(nested)]),
  )
}
const drifted = surface.filter((field) => (
  JSON.stringify(canonical(lockRoot?.[field] ?? null)) !== JSON.stringify(canonical(pkg[field] ?? null))
))
if (drifted.length > 0) {
  throw new Error(
    'package-lock root ' + drifted.join(' / ') + ' drifted from package.json — regenerate the lockfile',
  )
}
// A compatible peer graph can still contain two dsh generations. Compare
// every direct pin, runtime peer and nested installation with the MCP client.
const generation = pkg.devDependencies['@deepseek-ai/dsh-mcp-client']
const isDsh = (name) => name.startsWith('@deepseek-ai/dsh-')
for (const [name, pin] of Object.entries(pkg.devDependencies)) {
  if (isDsh(name) && pin !== generation) throw new Error(`${name} is pinned to ${pin}, expected ${generation}`)
}
for (const [name, range] of Object.entries(pkg.peerDependencies)) {
  if (isDsh(name) && (range !== '^' + generation || pkg.devDependencies[name] !== generation)) {
    throw new Error(`${name} peer ${range} does not match the verified dsh line ${generation}`)
  }
}
assertDshGeneration(lock.packages, generation)
console.log('dsh generation OK (' + generation + ')')

// Every non-link entry must pin the bytes it installs. A lock regenerated next
// to node_modules/.package-lock.json copies that hidden lock's missing
// resolved+integrity straight through (npm fills the entry from the tree's
// package.json), which would install unverified content from whatever registry
// is configured — so this rejects an absent integrity too, not just an
// unpinned resolved URL.
const unpinned = Object.entries(lock.packages ?? {}).filter(([key, entry]) => (
  key !== '' && entry.link !== true && (!entry.integrity || !entry.resolved)
))
if (unpinned.length > 0) {
  throw new Error(
    String(unpinned.length) + ' package-lock entries lack resolved or integrity (e.g. '
    + unpinned[0][0] + ') — refresh the lockfile with `npm install --package-lock-only`',
  )
}
const scratch = join(root, '.smoke', 'verify')
const staging = inheritsTestRam() ? mkdtempSync(join(tmpdir(), 'verify-')) : scratch
const consumerDir = join(staging, 'consumer')
const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc')
// npm must never write to the (possibly read-only) user HOME: redirect its
// cache/logs into the scratch dir.
const npmEnv = { ...process.env, npm_config_cache: join(staging, 'npm-cache') }
const run = (cmd, args, cwd = root, env = process.env) => execFileSync(cmd, args, { cwd, stdio: 'inherit', env })

rmSync(scratch, { recursive: true, force: true })
mkdirSync(join(scratch, 'dist'), { recursive: true })
mkdirSync(join(consumerDir, 'node_modules'), { recursive: true })
// Preserve NodeNext's upward peer lookup from the isolated consumer.
if (staging !== scratch) symlinkSync(join(root, 'node_modules'), join(staging, 'node_modules'), 'junction')

// Build explicitly, then pack those bytes without triggering the same build
// again in prepack. A separate clean rebuild below checks determinism.
run('npm', ['run', 'build'], root, npmEnv)
run('npm', ['pack', '--ignore-scripts', '--pack-destination', join(scratch, 'dist'), '--loglevel=error'], root, npmEnv)
const tgzName = readdirSync(join(scratch, 'dist')).filter((f) => f.endsWith('.tgz')).sort().at(-1)
if (!tgzName) throw new Error('pack produced no tarball')
console.log(`packed: ${tgzName}`)

// 2. contents allowlist: a tarball entry is publishable ONLY when it appears on
// the explicit publish surface below (a denylist misses any new stray path).
const listing = execFileSync('tar', ['-tzf', join(scratch, 'dist', tgzName)], { encoding: 'utf8' })
  .split('\n').filter(Boolean).map((l) => l.replace(/^package\//, ''))
const allowedEntries = new Set(['package.json', 'README.md', 'LICENSE', 'cordis.patch.yml', 'icon.svg'])
const outsideAllowlist = listing.filter((entry) => !allowedEntries.has(entry) && !entry.startsWith('lib/'))
if (outsideAllowlist.length > 0) {
  throw new Error(`tarball contains entries outside the publish allowlist: ${outsideAllowlist.join(', ')}`)
}
for (const required of ['lib/index.js', 'lib/client.js', 'cordis.patch.yml', 'LICENSE', 'README.md', 'package.json', 'icon.svg']) {
  if (!listing.includes(required)) throw new Error(`tarball missing required entry: ${required}`)
}
if (!listing.some((l) => l.startsWith('lib/types/'))) throw new Error('tarball missing lib/types declarations')
// Every compiled module/declaration must map to a CURRENT src file: tsc only
// adds files, so without this a removed source keeps shipping its last build
// (which is exactly how a deleted module stayed in the tarball). The client
// bundle has no 1:1 source and is checked separately.
const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
  entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)])
const sources = new Set(walk(join(root, 'src')).map((file) =>
  file.slice(join(root, 'src').length + 1).replace(/\.tsx?$/, '')))
const orphans = listing.flatMap((entry) => {
  if (entry === 'lib/client.js' || !entry.startsWith('lib/')) return []
  const relative = entry.slice('lib/'.length)
  const key = relative.startsWith('types/')
    ? relative.slice('types/'.length).replace(/\.d\.ts$/, '')
    : relative.replace(/\.js$/, '')
  return sources.has(key) ? [] : [entry]
})
if (orphans.length > 0) throw new Error(`tarball carries artifacts with no current source: ${orphans.join(', ')}`)
console.log(`tarball contents OK (${listing.length} entries)`)

// 3. consumer typecheck against the extracted package
const extractDir = join(consumerDir, 'node_modules', pkgName)
mkdirSync(extractDir, { recursive: true })
// npm tarballs root everything under `package/`; strip it so the consumer
// resolves the module from the directory named after the package.
run('tar', ['-xzf', join(scratch, 'dist', tgzName), '-C', extractDir, '--strip-components=1'], root)
// 2a. the packed manifest must describe the same package identity/icon as the
// source manifest (a mutated/foreign package.json is a packaging defect).
const packedPkg = JSON.parse(readFileSync(join(extractDir, 'package.json'), 'utf8'))
for (const field of ['name', 'version', 'icon']) {
  if (packedPkg[field] !== pkg[field]) {
    throw new Error(
      `packed package.json ${field} (${String(packedPkg[field])}) != source package.json ${field} (${String(pkg[field])})`,
    )
  }
}
console.log(`packed package.json matches source (${pkgName}@${pkg.version}, icon ${String(pkg.icon)})`)
// 2b. package icon: app-boot's iconOf() reads package.json.icon (a relative
// path inside the package), converts the bytes to a data URL and the Plugins
// page renders it as an <img>. A parse failure there is a SILENT fallback to
// the default artwork, so every constraint is asserted here on the packed
// bytes instead of being discovered in the browser.
if (pkg.icon !== 'icon.svg') {
  throw new Error(`package.json icon must be icon.svg, found ${String(pkg.icon)}`)
}
const iconFile = join(extractDir, 'icon.svg')
if (!existsSync(iconFile)) throw new Error('tarball missing icon.svg')
const iconBytes = readFileSync(iconFile)
if (iconBytes.length > 256 * 1024) throw new Error(`icon.svg exceeds 256 KiB (${iconBytes.length} bytes)`)
const iconText = iconBytes.toString('utf8').trimStart()
// The contract (comments stripped BEFORE every match, strict well-formedness,
// root-first, plug-mark element/path set) lives in scripts/icon-check.mjs so it
// is mutation-tested without npm pack.
const iconIssues = iconProblems(iconText)
if (iconIssues.length > 0) {
  throw new Error('icon.svg failed the app-boot icon contract:\n  - ' + iconIssues.join('\n  - '))
}
console.log(`package icon OK (${iconBytes.length} bytes)`)
const consumer = join(consumerDir, 'consumer.ts')
writeFileSync(consumer, `// Consumer-surface typecheck against the packed artifact.
import type {} from '${pkgName}'
import type {} from '${pkgName}/client'
import type { McpScopeSectionProps, McpScopeFace, McpStoreSnapshot, SaveOutcome, AddDraft } from '${pkgName}/client'
import type { McpScopeDoc, ServerDef } from '${pkgName}'

// Compile-time shape probes (never executed).
declare const face: McpScopeFace
declare const doc: McpScopeDoc
declare const server: ServerDef
declare const snapshot: McpStoreSnapshot
declare const props: McpScopeSectionProps
declare const outcome: SaveOutcome
export type Probe = [typeof face, typeof doc, typeof server, typeof snapshot, typeof props, typeof outcome, AddDraft]
`)
const consumerTsc = join(consumerDir, 'tsconfig.json')
writeFileSync(consumerTsc, JSON.stringify({
  compilerOptions: {
    target: 'ES2023', module: 'NodeNext', moduleResolution: 'NodeNext',
    strict: true, skipLibCheck: true, noEmit: true,
    types: ['node'],
  },
  include: ['consumer.ts'],
}, null, 2))
run(process.execPath, [tsc, '-p', consumerTsc], consumerDir)
console.log('consumer typecheck OK (host + ./client entry types)')

// Execute the EXTRACTED host entry (the installed package's lib/index.js)
// rather than the repo build: dependencies resolve upward through the repo or
// test-ram node_modules, so an import failure, an unresolved runtime dependency
// or a missing export is asserted on the bytes that will actually ship.
const probe = await import(pathToFileURL(join(extractDir, 'lib', 'index.js')).href)
for (const key of ['name', 'inject', 'Config', 'apply']) {
  if (!(key in probe)) throw new Error(`extracted lib/index.js is missing the ${key} export`)
}
console.log('extracted package host entry imports OK (exports: ' + Object.keys(probe).join(', ') + ')')

// Client-bundle purity (repo invariant): the shipped browser half packed in the
// tarball is served from the loader's frozen platform table, so the ONLY specifiers it may
// require are the React modules. Every `@deepseek-ai/*` import in the client
// sources must be type-only and erased by the bundle step; a runtime import
// that slipped through would resolve nowhere in the browser.
const clientBundle = readFileSync(join(extractDir, 'lib', 'client.js'), 'utf8')
const allowed = new Set(['react', 'react/jsx-runtime'])
const required = new Set(Array.from(clientBundle.matchAll(/require\("([^"]+)"\)/g), (match) => match[1]))
const impure = [...required].filter((name) => !allowed.has(name))
if (impure.length > 0) {
  throw new Error(`client bundle requires non-platform module(s): ${impure.join(', ')}`)
}
if (!required.has('react')) {
  throw new Error('client bundle does not require react — not a real plugin bundle?')
}
console.log(`client bundle purity OK (requires: ${[...required].sort().join(', ')})`)

// 5. shipped browser half, driven for real: the built bundle is evaluated
// through the loader wrapper against a fake client context, and its MCP tool
// row registrations/rendering/interaction are asserted.
run(process.execPath, [join(root, 'scripts', 'verify-client-artifact.mjs')], root)

// 6. determinism: rebuild once more and compare the WHOLE built tree (a missing
// or extra emitted file is a defect too — hashing only the two entry bundles
// would miss it).
// `walk` (declared with the contents check above) returns absolute paths.
const listLib = () => walk(join(root, 'lib')).map((file) => file.slice(root.length + 1)).sort()
const hash = (f) => createHash('sha256').update(readFileSync(f)).digest('hex')
const snapshot = () => new Map(listLib().map((file) => [file, hash(join(root, file))]))
const before = snapshot()
run(process.execPath, [join(root, 'scripts', 'build.mjs')], root)
const after = snapshot()
for (const [file, digest] of before) {
  if (!after.has(file)) throw new Error(`build is not deterministic (${file} disappeared on rebuild)`)
  if (after.get(file) !== digest) throw new Error(`build is not deterministic (${file} changed on rebuild)`)
}
for (const file of after.keys()) {
  if (!before.has(file)) throw new Error(`build is not deterministic (${file} appeared on rebuild)`)
}
console.log('determinism OK (' + String(after.size) + ' files)')

console.log('verify:package PASS')
