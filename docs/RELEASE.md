# Release & CI guide — @dsh-chamber/mcp

## CI (push / tags / PR)

`.github/workflows/ci.yml` runs the SAME validation chain on every push to
`main`/`master`, every `v*` tag push, and every PR using **Node 24.22.3** from `.nvmrc`. A
tag runs CI and release.yml in parallel, so the release job repeats the full gate. The
first step verifies workflow action pins and release structure
(`node scripts/verify-workflow-action-pins.mjs`, the script the
`verify:workflows` alias wraps); installs are frozen `npm ci` with a
lockfile-not-rewritten assert. The workflow is also dispatchable so the
self-hosted live-smoke lane is reachable.

CI runs `npm run check -- --profile` after installation. The release workflow
uses the same plan via `npm run check`. The runner checks workflow pins, then
shares its job limit across the following independent checks.

- `npm run typecheck` checks source and test projects.
- `npm run test:coverage` runs the Vitest unit and integration suites with real
  local stdio and loopback fixtures. The V8 thresholds are 94% for lines and
  statements, 87% for branches and 93% for functions. A complete run requires
  at least one passing test in every discovered spec or test file.
- `npm run verify:package` runs `npm run build` (host ESM, browser bundle and
  declarations), packs those bytes and performs the following checks.
   - the tarball contains only the publish allowlist (`package.json`,
     `README.md`, `LICENSE`, `cordis.patch.yml`, `icon.svg`, `lib/**`), still
     requires the expected entries (`lib/index.js`, `lib/client.js`,
     `lib/types/**`, etc.), checks every `lib` output maps to a `src` input,
     and compares the packed manifest's name/version/icon with the source
     manifest;
   - a consumer typecheck passes against the **packed** artifact for both
     entry points (`@dsh-chamber/mcp` and `@dsh-chamber/mcp/client`);
   - the **extracted** host entry (`node_modules/@dsh-chamber/mcp/lib/index.js`)
     imports and exports `name`/`inject`/`Config`/`apply`;
   - the extracted `lib/client.js` requires only `react` / `react/jsx-runtime`
     (client-bundle purity), and — driven through the loader wrapper in jsdom
     (`scripts/verify-client-artifact.mjs`) — registers one keyed
     `tool.call.toolview` view per discovered MCP tool, renders the running and
     settled rows with their distinct state treatment, and expands on a click;
   - the build is deterministic (second build byte-identical).

CI uploads the tarball, coverage summary and timing profile separately.

### Local runs

`npm run check -- --list` shows the plan without allocating storage. Use
`--jobs N` to override `DSH_TEST_JOBS` (default up to 14 available CPUs).
The first failure stops new work from starting. `--continue` schedules the
remaining checks and retains the failure. For quick feedback use
`npm test -- tests/client`, `npm test -- --shard=1/2` or `npm run test:watch`.
Filtered runs skip the whole-suite file check. Use the unfiltered full
gate for release evidence.

The supervisor gives every run its own temporary directory, Node compile
cache, Vitest cache and staging area. Linux requires a writable tmpfs
at `/dev/shm` or `DSH_TEST_RAM_DIR`. macOS attaches an APFS RAM disk with
`nobrowse` (256 MiB by default, 512 MiB for the generation install, configurable
with `DSH_TEST_RAM_MIB`). For restricted hosts or small mounts set
`DSH_TEST_RAM=0` to use system temp. The generation check reuses the npm
download cache and installs a fresh dependency tree outside the checkout.
The supervisor stops remaining child processes and reclaims temporary files
on completion, failure or a handled interrupt.

Durable outputs are `lib/`, `.smoke/verify/dist/*.tgz`,
`.coverage/coverage-summary.json` and optional timing reports in
`.scratch/check-profiles/`. A timing report includes job and per-file durations,
case counts and job exit codes. The smoke driver also retains its own package
and transcripts under `.smoke/`.

The manual **live smoke job** uses a self-hosted runner tagged `dsh-smoke`.
Set the repository variable `DSH_SMOKE_ANCHORS` to a comma-separated list of
absolute CLI paths. CI reads the exact version from the
`@deepseek-ai/dsh-mcp-client` devDependency and rejects missing paths, empty
lists and version mismatches. The current pin is **dsh 0.4.0-alpha.1**.

Dependency updates are **manual**: Dependabot is disabled by maintainer choice
(there is no `.github/dependabot.yml`), so action pins and the pinned
`@deepseek-ai/*` generation are bumped by hand and guarded by
`npm run verify:workflows` + `npm run check`.

## Pre-tag checklist (run all of it on the release commit)

```sh
# 0. version identity — all three must print the same <version>, and the grep
#    must match a DATED "## [<version>] - YYYY-MM-DD" heading. A prerelease
#    version (0.2.6-alpha.N) works the same; release.yml marks any version
#    containing '-' as a GitHub prerelease.
node -p "require('./package.json').version"
node -p "require('./package-lock.json').packages[''].version"
grep -n "^## \[$(node -p "require('./package.json').version")\] - " CHANGELOG.md

# 1. full gate (same chain as CI; installs are frozen npm ci, never bare install)
npm ci --no-audit --no-fund && npm run check

# 1a. lockfile policy. An ORDINARY dependency-surface change refreshes IN
#     PLACE. Never delete the lock and regenerate it beside node_modules: the
#     hidden lock (node_modules/.package-lock.json) becomes the virtual-tree
#     base and npm copies its missing resolved/integrity into the tracked
#     lock, which verify:package rejects and npm ci would install unpinned.
npm install --package-lock-only --no-audit --no-fund
#
#     A GENERATION MOVE (devDeps re-pinned across a dsh line, e.g. the
#     0.2.2-rc.3 -> 0.2.3-alpha.2 move) cannot use that path: the old lock's
#     packages peer on the previous framework pins, so the in-place refresh
#     exits ERESOLVE. Resolve in a CLEAN tree instead — no node_modules — and
#     pass the canonical registry explicitly (a user npm mirror in ~/.npmrc
#     would otherwise bake mirror URLs into the tracked lock; verify:package
#     only checks that resolved/integrity are PRESENT):
#       mkdir -p .scratch/lock && cp package.json .scratch/lock/
#       cd .scratch/lock
#       npm install --registry=https://registry.npmjs.org --no-audit --no-fund
#       cp package-lock.json ../../package-lock.json
#       cd ../..
#     Then prove it: npm ci (installs exactly the lock, rewrites nothing),
#     npm run check, and npm run verify:package. Never reach for
#     --force / --legacy-peer-deps.

# 1b. per-generation type guard — ONE line. The dev pin IS the generation
#     under test, so no --pin is needed: the scratch manifest re-pins every
#     @deepseek-ai/dsh-* dependency to <generation> and keeps the tree's own
#     framework pins. Any other generation means auditing a new line (see
#     §Auditing a new upstream line, trap 6) and then needs that line's three
#     framework pins; the install stays exact.
node scripts/verify-generation.mjs 0.4.0-alpha.1   # must end with PASS

# 2. release mechanics
node scripts/release-notes.mjs "$(node -p "require('./package.json').version")"   # notes compose
node scripts/verify-workflow-action-pins.mjs                                      # pins + release structure

# 3. Run once on the exact CLI for the declared line.
version=$(node -p "require('./package.json').devDependencies['@deepseek-ai/dsh-mcp-client']")
anchor="$PWD/.scratch/dsh@$version"
npm install --prefix "$anchor" "@deepseek-ai/dsh@$version"
export DSH_ANCHOR_CLI="$anchor/node_modules/@deepseek-ai/dsh/lib/bin.js"
npm run test:smoke

# 3a. REAL-BROWSER pass — REQUIRED before a STABLE tag. A prerelease may ship
#     with it outstanding, and must say so in its release notes. In a real
#     browser on the smoke machine, record under .scratch/:
#       - Settings → MCP servers renders from the Factory settings section;
#       - the same section is reused from the shell's Plugins page;
#       - the settings.section.icon seat renders the plug mark in the sidebar;
#       - Settings -> Plugins renders the package icon on the @dsh-chamber/mcp
#         list entry (22 px) and bundle-detail header (36 px) in light AND dark themes, with no
#         [data-package-meta-error] diagnostic (the plugin-row variant draws the
#         same component at 30 px);
#       - an OAuth round-trip (Authorize opens the popup, the callback completes,
#         the detail flips to authorized, Sign out clears the grant);
#       - coexistence with an official-plane manager server (no visual/name
#         collision beyond the documented failed{conflict} row);
#       - Codex / Claude Code scan-import: both sources preview (project groups,
#         blocked/source-disabled tags), local-command risk confirmation shows
#         the complete command, forced second scan, result page, and one
#         revision-fenced write enabling only the selected workspace. Check save-only
#         import and independent switches for workspaces sharing a directory.
#       - Host MCP tab (introduced in 0.2.7): Settings → MCP with an EMPTY plugin
#         document shows the read-only
#         `Host MCP` tab, its official-plane rows have no action controls, and the
#         tab appears/recovers while the plugin document has zero servers;
#         optionally exercise `?wait=25` through the chamber gateway (the proxy
#         idle timeout is the residual risk recorded in acceptance.md).
#     Historical 0.2.7 run (2026-11-29: scripted Chromium 131 over CDP against a
#     scratch 0.2.3-alpha.2 instance running the packed 0.2.7; the raw log was
#     later overwritten by the 0.2.8/0.3.0 run).
#     The pass (or an explicit maintainer waiver) remains required before every
#     stable tag.

# 3b. commit, push main, and wait for the CI run on main to finish GREEN.
#     The Release workflow runs `npm run check` only, and the tag-triggered
#     CI runs in PARALLEL with the Release, so a CI failure could not stop
#     publication afterwards. .tmp/ is untracked AND gitignored (the local
#     upgrade plan + R1/R2 review artifacts), so `git add -A` never sweeps
#     scratch into the release commit.
#     `--branch` requires a recent gh; on older gh (e.g. 2.4.0), use
#     `gh run list --workflow <file> --limit 5` and pick the run whose
#     headBranch/headSha matches the pushed branch/commit.
git add -A && git commit -m "release: v<version>"
git push origin main
gh run list --workflow ci.yml --branch main --limit 1
gh run watch <ci-run-id> --exit-status

# 3c. validate the Release workflow itself with ONE dry run on main (chamber
#     rule: workflow/script/action-pin changes need a dry run before the
#     formal tag). dry_run skips release mutation; require success and record
#     the run id under .scratch/.
gh workflow run release.yml --ref main -f version=<version> -f dry_run=true
gh run list --workflow release.yml --branch main --limit 1
gh run watch <dry-run-id> --exit-status

# 3d. maintenance release from a release/x.y.z branch (a patch on the last
#     released tag, not a new main line). A branch push does NOT trigger CI, so
#     dispatch it on the branch and dry-run the Release there too. Never open a
#     release/* -> main PR: its merge base is the old tag, so GitHub renders the
#     whole pending main line as a revert.
gh workflow run ci.yml --ref release/<version>
gh run list --workflow ci.yml --branch release/<version> --limit 1
gh run watch <ci-run-id> --exit-status
gh workflow run release.yml --ref release/<version> -f version=<version> -f dry_run=true
gh run list --workflow release.yml --branch release/<version> --limit 1
gh run watch <dry-run-id> --exit-status

# 4. what the remote actually has (never quote a released version from memory)
git ls-remote --tags origin
```

Only then create the ANNOTATED tag on the gate-tested main commit and push it
— the tag is what makes the release real, and a tag must never point at a
commit whose gate was not run. Every release tag since `v0.1.1` is an
annotated object:

```sh
git tag -a v<version> -m "@dsh-chamber/mcp v<version>"
git push origin v<version>   # triggers .github/workflows/release.yml
```

If the tag-triggered run fails, fix forward with `gh run rerun <id>` (or
delete and re-push the tag). Do NOT retry through a non-dry
`workflow_dispatch`: that path is not a release path — release creation is
tag-push-only (`if: github.event_name == 'push'`, with
`tag_name: ${{ github.ref_name }}`), so a dispatch can run the gate and the
dry-run checks but never mutates a Release.

## Releasing a tgz GitHub Release (tag-driven)

Preconditions (first release only):

- A public GitHub repository (the Release + asset need `push` rights; no
  secrets are required in the current tgz-only mode).
- **npm publishing is temporarily disabled**; releases ship the packed
  `dsh-chamber-mcp-<version>.tgz` as the GitHub Release asset, installable via
  `dsh plugin --profile web add <asset-url>`. The package is `@dsh-chamber/mcp`,
  but `npm pack` flattens the scope into the tarball filename, so the asset and
  its `.sha256` sidecar keep the `dsh-chamber-mcp-` prefix. Re-enable npm
  publish later by uncommenting the step in `.github/workflows/release.yml`
  (requires
  `NPM_TOKEN`, `id-token: write` for provenance, and the `@dsh-chamber` npm
  scope plus package name owned/available).

### Changelog-first flow

Keep a Changelog — notes accumulate under `## [Unreleased]` and the release
composes its body from the dated section (see `CHANGELOG.md`):

```sh
# 1. move the notes you accumulated under "## [Unreleased]" into a dated
#    section, e.g. "## [<version>] - <YYYY-MM-DD>", grouped by
#    Added / Changed / Deprecated / Removed / Fixed / Security
# 2. bump package.json#version to the same <version>
# 3. update the version-bearing prose (see "Docs to update with the release")
# 4. run the Pre-tag checklist above in full
# 5. commit, push main, wait for CI green, validate the Release workflow with
#    one dry run, then tag + push (the checklist's steps 3b/3c)
git add -A && git commit -m "release: v<version>"
git push origin main
# wait for the CI run on main to finish green, then:
gh workflow run release.yml --ref main -f version=<version> -f dry_run=true
# wait for that dry-run run to finish green, then:
git tag -a v<version> -m "@dsh-chamber/mcp v<version>"
git push origin v<version>  # triggers .github/workflows/release.yml
```

### Docs to update with the release

`CHANGELOG.md` is the only doc the RELEASE BODY is composed from: the workflow
reads its dated `## [<version>] - YYYY-MM-DD` section and fails without one.
`[Unreleased]` is never part of the body — `release-notes.mjs` warns while it
still holds entries, but composes only the dated section. `README.md` and
`docs/README.en.md` carry the version, install URL and migration prose; update
both for every release. `docs/acceptance.md` carries the dated gate snapshot
(spec/test counts, coverage, release evidence); the release commit must refresh
that snapshot for the version being released when the numbers changed (never
rewrite the historical gate-evidence paragraphs of an already-released version)
— there is no version-agnostic guarantee. Re-run the pre-tag checklist after
editing the changelog.

The workflow then:

1. re-runs the full gate and verifies `package.json#version === requested`;
2. composes the release notes from the changelog section of the released
   version (`node scripts/release-notes.mjs "$PKG_VERSION"` — fails the run
   if the section is missing, empty, undated, or has an invalid calendar date,
   so a release can never ship without notes);
3. refuses to re-publish over an existing *published* release (only stale
   drafts are deleted first — softprops would otherwise silently update the
   old release and discard the fresh body);
4. writes a `.sha256` sidecar next to the tgz and — on a **tag push only**
   (the step is gated `!inputs.dry_run && github.event_name == 'push'`, with
   `tag_name: ${{ github.ref_name }}`, so a manual dispatch never mutates a
   Release) — creates the **GitHub Release** with the notes as the body and
   `dsh-chamber-mcp-<version>.tgz` + `….tgz.sha256`
   attached (plus the workflow artifact upload). It marks the release as a
   **prerelease** whenever the version contains a hyphen
   (`prerelease: ${{ contains(env.PKG_VERSION, '-') }}`), so the `0.2.6-alpha.N` series
   publishes as GitHub prereleases and only the stable `0.2.6` becomes the
   normal Release. npm publishing is currently commented out — see the
   workflow header for the re-enable recipe.

Publication is serialized (`concurrency.group: release-publish`) and also
runs from `workflow_dispatch` with a **dry_run** mode: any change to
workflows/scripts/action pins must be validated by one dry run before the
formal tag (chamber rule). The dry run exists in addition to the main-push CI
run, not instead of it: CI runs the same `npm run check` chain in parallel, the
Release run is self-contained.

Local pre-tag tarballs are evidence, not a byte-identity claim: `npm pack`
copies working-tree file modes (a 0600 working-tree file yields a different
tarball than CI's 0644 checkout), so never quote a local pack digest in
release notes. The Release's `.sha256` sidecar is the authoritative digest
for the published bytes; verify the downloaded asset against it.

Compatibility notes for consumers:

- The dsh loader resolves the row module from the profile dir (pnpm) or the
  dsh installation; install a GitHub Release asset with
  `dsh plugin --profile web add <tgz-url>`. On this line the
  plugin mounts an official `McpClientHost` instance per configured server, so
  `@deepseek-ai/dsh-mcp-client` must be present in the rotation (it is a
  REQUIRED peer now) and browser authorization additionally needs
  `authorization` + `webServer` mounted in the composition.
- Peers (`@deepseek-ai/dsh-*`, cordis) are resolved from the dsh install's
  fallback farm; `@deepseek-ai/schemastery` and `smol-toml` are the runtime
  dependencies declared in `dependencies` and installed by pnpm. REQUIRED peers
  on this line: `@deepseek-ai/dsh-mcp-client`
  (optional on the old line), `@deepseek-ai/dsh-scope` (a shipped value import
  with the capture façades), `@deepseek-ai/dsh-client-ui-slots` and
  `@deepseek-ai/dsh-api-workspace-controller` (the browser half's slot /
  workspace-controller types + service), plus the framework/agent/credentials/
  session/settings/tools/workspace peers. `@deepseek-ai/dsh-mcp-resources` and
  `-system-prompt` are the ONLY optional peers. The
  `@deepseek-ai/dsh-attachment`, `-subprocess` and `-timeout` peers are
  REMOVED — attachment is not a peer at all, and attachment/subprocess/timeout
  now exist only as devDependencies.
  `@modelcontextprotocol/server` and `zod` are devDependencies (test fixtures
  only), and `@modelcontextprotocol/client` is not declared by the plugin at
  all: the mounted official instance brings its own SDK copy, so none of it is
  part of a consumer install.
- **Support window.** The source targets dsh **0.4.0-alpha.1**, with peers
  `^0.4.0-alpha.1` and Cordis `~4.2.2-alpha.4`. Use Cordis `4.2.2-alpha.4`,
  `cordis-plugin-loader` `1.2.2-alpha.4` and schemastery `~3.20.2-alpha.4`.
  Match upstream's Node engine `^24.22.3 || >=26.13.1`. The runtime preflight
  refuses out-of-range hosts. Keep one generation across direct and transitive
  dsh packages. `verify:package` checks the manifest and lockfile, and
  `node scripts/verify-generation.mjs 0.4.0-alpha.1` checks a fresh resolution.
- **What the generation publishes.** The mounted instance contributes a
  literal `mcp:<server>` system-prompt section (the server's `initialize`
  instructions, `interpolate:false`) and an `mcpResources` provider; the
  applier replays both into the scope of each agent whose workspace enables the
  server (once per epoch, retracted on gate close/teardown). Enablement is the
  only gate — a tool-less server still publishes its context.
- **Live verification.** Install and boot with the same `DSH_ANCHOR_CLI` as
  in the checklist and verify the version in both transcripts. The driver's
  fallback path is the local Chamber gateway, which can be on a different line.
  Both drivers run `dsh plugin add`, which delegates to pnpm. On a
  checkout whose `package.json` declares `packageManager`, corepack's strict
  mode can refuse the install: use a scratch `pnpm` shim (or export
  `COREPACK_ENABLE_STRICT=0`). pnpm also reads its USER config through
  `XDG_CONFIG_HOME`, and a user `rc` that pins `store-dir` at a read-only path
  (a sandboxed runner, for example) makes every install die with
  `[ERR_SQLITE_ERROR] unable to open database file` while the driver only
  reports `pnpm add … failed`; clear `XDG_CONFIG_HOME` and `XDG_DATA_HOME` for
  the run. M0, the plugin-lifecycle driver, is unaffected either way.
- **Reach the official MCP client host through the memoized DYNAMIC import.**
  The host half resolves `@deepseek-ai/dsh-mcp-client` lazily in
  `src/upstream.ts` (one import for the whole plugin, shared by every seat):
  the plugin still activates and serves the settings document on a
  headless/partial composition, each server degrades to a fixed `failed{load}`
  code when the peer is missing, and a REJECTED load is never cached, so
  installing the peer and reloading the Host recovers without a plugin
  restart. Historical measurement stays relevant (2026-09-16, 0.1.5 chamber
  anchor): a static
  `import { createMcpToolDefinition } from '@deepseek-ai/dsh-mcp-client'`
  installed silently and then the whole plugin tree failed to load (`does not
  provide an export named 'createMcpToolDefinition'`) and the dsh instance
  exited 1. The general rule remains: reach any optional or generation-specific
  surface through a dynamic import or a service lookup, never a static named
  import. The OLD adapter wrapper is gone: definition building is the mounted
  instance's, and the plugin only captures what it registers.
- Auditing a new upstream line (the 0.1.5 migration, CHANGELOG 0.0.2): diff
  `src/` of the peer packages between the two release tags (`dsh-v<old>`..
  `dsh-v<new>` in the harness checkout), bump the devDependency pins, typecheck
  + test against the new set, then boot the real new CLI per §Smoke — capturing
  the per-workspace tool list AND the browser half's registration trace — and
  only then widen the peer range. Traps these line audits found:
  1. **Pin the RESOLVED generation, not the umbrella's own version.** A
     `dsh@X` install resolves its internal caret ranges past `X` (0.1.5-rc.1 →
     0.1.5-rc.2 for 230 of 231 packages), and upstream's own rc.1 peers pull
     rc.2 artifacts, so pinning the literal umbrella version leaves the dev
     tree self-inconsistent and forces `--legacy-peer-deps`. Pin every
     `@deepseek-ai/*` devDep to the generation the target install actually
     resolves to; the flag then falls away.
  2. **A pinned package can silently leave the release train.** 0.1.2-era
     `dsh-client-runtime`, `dsh-client-schema-form` and `dsh-client-web-react`
     never shipped past `0.1.1-rc.2`/`0.1.0-rc.7`. Check `npm view <pkg>
     dist-tags` before assuming a package still tracks the umbrella.
  3. **Client service and type ownership moves between packages.** `ctx.slots`
     is declared by `dsh-client-ui-renderer` in 0.1.5, not by the client
     runtime. Grep the installed tree for each injected service name and each
     slot key instead of assuming the old owner still provides them.
  4. **`dsh.client.inject` must name the client packages whose services the
     browser half calls** (that is the upstream convention, e.g.
     `dsh-client-locale`). It is load-bearing for boot-graph factory arrival
     and entry composition, not decoration.
  5. **A compatible typed surface is NOT a compatible install.** The runtime
     has evaluated every `@deepseek-ai/dsh-*` peer of a profile bundle
     against its own version since the 0.1.7 line
     (`evaluatePluginCompatibility`, prerelease-inclusive; the function is
     byte-identical in 0.1.7-rc.2 and 0.2.0-rc.1) and REFUSES an out-of-range
     bundle: `dsh plugin add` exits 1 with `installation rejected …
     incompatible …`, and the boot-time profile preflight denies the row.
     What a new upstream line changes is only the runtime version the declared
     range is compared against. Measured on 2026-09-28 with
     `dsh@0.2.0-rc.1` and the then-current `0.2.1` peers
     (`^0.1.7-rc.2`): typecheck and the full 535-test suite were clean
     against the 0.2.0 dependency set — the refusal came from the declared
     range alone. Widen or bump the peers as part of the new-line audit, and
     run the smoke on the new anchor as the proof.
   6. **Verify the service chain.** Once the new generation is the dev pin,
      run the scratch check without `--pin`. Mount the official services in
      dependency order in `tests/support/mount-real.ts` and ensure the final
      tools injection activates. Cordis can resolve `fiber.await()` while a
      missing dependency still leaves the fiber pending.

## Smoke — what the self-hosted job runs

`npm run test:smoke` packs the working tree once. M1 and M0 each install the
same new tarball in a fresh home with the selected CLI and verify the profile
bundle and installed version. Use a writable checkout, pnpm on PATH and
registry access. Set `DSH_ANCHOR_CLI` to the exact CLI from the pre-tag checklist.

- M1 waits for the synced fixture and three session snapshots, then sends
  distinct prompts to a loopback DeepSeek Messages endpoint. Both fixture
  tools must appear in the enabled workspace and no fixture tool may appear
  in the other workspace or the unassigned session sharing that directory.
  Reversing the switches must reverse visibility in the same two sessions.
  A missing model request, timeout or mismatch fails the job.
  The capture retains only the workspace label, model and tool names.
- M0 verifies the inventory icon, revision conflict, credential redaction,
  tool synchronization before and after a host restart, and workspace edits.

Read the local transcripts in `.smoke/logs/{M0,M1}-raw.log` and M1's
`.smoke/logs/llm-requests.jsonl`. Keep these files out of version control.

## Rollback

- GitHub Release: edit/delete the Release (or delete just the asset). A fix
  release needs its own version identity: bump `package.json` +
  `package-lock.json` (`packages[""]`) and add a dated
  `## [<next-version>]` CHANGELOG section (e.g. `0.2.7` for a bad
  `0.2.6`), commit, re-gate, then annotate-tag and push that version.
  Never reuse the released version under a suffix tag: the identity gate
  requires package.json == lock root == dated CHANGELOG heading == tag. To
  withdraw a bad release commit without a version bump, `git revert` the
  release commit and push the revert — do not force-move a published tag
  (delete/re-push is only the failed-run recovery above); deleting a tag moves
  the Release back to `draft` state for reuse.
- Users reinstall by pointing `dsh plugin --profile web add` at the new
  asset URL (profile bundles reconcile by installed state).
- The plugin is per-instance state: uninstall guidance lives in README.
- (When npm publishing is re-enabled: `npm unpublish` within 72 h or a fixed
  patch release, and users simply `dsh plugin --profile web add @dsh-chamber/mcp`
  again — pnpm update picks the fix.)
