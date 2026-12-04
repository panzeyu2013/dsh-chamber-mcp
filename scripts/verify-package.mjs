#!/usr/bin/env node
/**
 * Package-content and consumer verification (CI gate `verify:package`):
 *  1. explicit build, then npm pack into a scratch dir;
 *  2. assert the tarball carries exactly the publish surface (no src/tests/
 *     .smoke/node_modules leakage; lib + cordis.patch.yml + LICENSE + README);
 *     the packed bytes must also satisfy the app-boot package-icon contract
 *     (manifest icon, one well-formed <svg> root with xmlns, the four plug
 *     paths, 256 KiB cap) and the lock's top-level version must match;
 *  3. extract the tarball and typecheck a small consumer against BOTH
 *     entry points (`dsh-chamber-mcp` host types and `dsh-chamber-mcp/client`)
 *     with peer types resolved from the repo tree;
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
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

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
const surface = ['dependencies', 'devDependencies', 'peerDependencies', 'peerDependenciesMeta']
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
// Every non-link entry must pin the bytes it installs. A lock regenerated next
// to node_modules/.package-lock.json copies that hidden lock's missing
// resolved+integrity straight through (npm fills the entry from the tree's
// package.json), which would install unverified content from whatever registry
// is configured — so this rejects an absent integrity too, not just an
// unpinned resolved URL.
const unpinned = Object.entries(lock.packages ?? {}).filter(([key, entry]) => (
  key !== '' && entry.link !== true && entry.integrity === undefined
))
if (unpinned.length > 0) {
  throw new Error(
    String(unpinned.length) + ' package-lock entries have no integrity (e.g. '
    + unpinned[0][0] + ') — refresh the lockfile with `npm install --package-lock-only`',
  )
}
const scratch = join(root, '.smoke', 'verify')
const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc')
// npm must never write to the (possibly read-only) user HOME: redirect its
// cache/logs into the scratch dir.
const npmEnv = { ...process.env, npm_config_cache: join(scratch, 'npm-cache') }
const run = (cmd, args, cwd = root, env = process.env) => execFileSync(cmd, args, { cwd, stdio: 'inherit', env })

rmSync(scratch, { recursive: true, force: true })
mkdirSync(join(scratch, 'dist'), { recursive: true })
mkdirSync(join(scratch, 'consumer', 'node_modules'), { recursive: true })

// 1. build, then pack. `npm pack` normally runs the `prepack` hook, but a pack
// that runs without it (npm configuration, or the packed file list being
// gathered before the hook) ships whatever `lib/` happens to hold — and the
// determinism check at the end would then compare that STALE build against a
// fresh one and report a false "not deterministic". Building here keeps the
// whole gate self-sufficient and makes the packed artifact provably current.
run(process.execPath, [join(root, 'scripts', 'build.mjs')], root)
run('npm', ['pack', '--pack-destination', join(scratch, 'dist'), '--loglevel=error'], root, npmEnv)
const tgzName = readdirSync(join(scratch, 'dist')).filter((f) => f.endsWith('.tgz')).sort().at(-1)
if (!tgzName) throw new Error('pack produced no tarball')
console.log(`packed: ${tgzName}`)

// 2. contents whitelist
const listing = execFileSync('tar', ['-tzf', join(scratch, 'dist', tgzName)], { encoding: 'utf8' })
  .split('\n').filter(Boolean).map((l) => l.replace(/^package\//, ''))
const banned = listing.filter((l) => /^(src|tests|\.smoke|node_modules|scripts|docs|\.github)\//.test(l))
if (banned.length > 0) throw new Error(`tarball leaks non-publish paths: ${banned.join(', ')}`)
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
const extractDir = join(scratch, 'consumer', 'node_modules', pkgName)
mkdirSync(extractDir, { recursive: true })
// npm tarballs root everything under `package/`; strip it so the consumer
// resolves the module from the directory named after the package.
run('tar', ['-xzf', join(scratch, 'dist', tgzName), '-C', extractDir, '--strip-components=1'], root)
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
if (!/^<svg[\s>]/.test(iconText)) throw new Error('icon.svg must begin with the <svg> root element')
const svgOpen = (iconText.match(/<svg\b/g) ?? []).length
const svgClose = (iconText.match(/<\/svg>/g) ?? []).length
if (svgOpen !== 1 || svgClose !== 1 || !/^<svg\b[^>]*>[\s\S]*<\/svg>\s*$/.test(iconText)) {
  throw new Error('icon.svg must be one well-formed <svg> root with no trailing content')
}
if (!/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/.test(iconText)) {
  throw new Error('icon.svg is missing the SVG xmlns attribute — an <img> load would fail and fall back to the default artwork')
}
if (!/viewBox="0 0 24 24"/.test(iconText)) throw new Error('icon.svg viewBox must stay on the shared 24-unit canvas')
const iconPaths = [...iconText.matchAll(/<path d="([^"]+)"/g)].map((m) => m[1])
const plugPaths = ['M12 22v-5', 'M9 8V2', 'M15 8V2', 'M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z']
if (iconPaths.join('|') !== plugPaths.join('|')) {
  throw new Error('icon.svg paths drifted from the plugin plug mark in src/client/tool-card/icon.tsx')
}
if (/<script|<style|<image|<foreignObject/i.test(iconText)) {
  throw new Error('icon.svg must stay self-contained (no script/style/image/foreignObject)')
}
console.log(`package icon OK (${iconBytes.length} bytes, ${iconPaths.length} paths)`)
const consumerDir = join(scratch, 'consumer')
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
// NodeNext resolution: the consumer sits under .smoke/, so @deepseek-ai peer
// types resolve from the repo's own node_modules on the upward walk.
const consumerTsc = join(scratch, 'consumer', 'tsconfig.json')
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

// Execute the BUILT host entry against repo node_modules (runtime analog of
// chamber's installed-binary smoke): import failure or a missing export here
// is a packaging defect the typecheck cannot see.
const probe = await import(pathToFileURL(join(root, 'lib', 'index.js')).href)
for (const key of ['name', 'inject', 'Config', 'apply']) {
  if (!(key in probe)) throw new Error(`built lib/index.js is missing the ${key} export`)
}
console.log('built lib/index.js imports OK (exports: ' + Object.keys(probe).join(', ') + ')')

// Client-bundle purity (repo invariant): the shipped browser half is served
// from the loader's frozen platform table, so the ONLY specifiers it may
// require are the React modules. Every `@deepseek-ai/*` import in the client
// sources must be type-only and erased by the bundle step; a runtime import
// that slipped through would resolve nowhere in the browser.
const clientBundle = readFileSync(join(root, 'lib', 'client.js'), 'utf8')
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
