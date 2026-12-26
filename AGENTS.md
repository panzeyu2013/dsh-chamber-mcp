# AGENTS.md — repository map & invariants

`@dsh-chamber/mcp` (repository `dsh-chamber-mcp`) is a standalone third-party
dsh plugin: MCP servers are managed from the dsh Settings UI and injected into
the tool scopes of the workspaces that explicitly enable them. **MCP is OFF by
default** — a new server, a new workspace and a fresh session register no tools
until the pair is turned on. Loader entry id (Settings form and legacy
`settings.yaml` import): `mcp-scope`.

Releases are GitHub Releases carrying the packed tgz + `.sha256` (npm publishing
is disabled). **Tagging, pushing and publishing are maintainer actions**: do
none of them unless explicitly asked in that turn; preparing a release (docs,
changelog, gate) is fine. Runbook: `docs/RELEASE.md`.

Upstream generation: the `@deepseek-ai/dsh-*` devDependencies pin **one
generation** — the compile-time surface and the CI guard — while the peer range
declares the ONE line that was verified; here both are **dsh `0.4.0-alpha.1`**
(cordis `4.2.2-alpha.4`, `cordis-plugin-loader` `1.2.2-alpha.4`, schemastery
`~3.20.2-alpha.4`). The multi-line window is closed: **0.2.5 is frozen as the
last release of the old line** and the tree carries no compatibility shims for
older generations. Do not mix generations in the dev tree, and do not pin the
umbrella's own version when its internals resolve past it. The live smoke boots
through an anchor CLI of the declared line — `DSH_ANCHOR_CLI` at run time, and
the CI smoke job requires `DSH_SMOKE_ANCHORS` (it hard-fails when unset).

## Where things live

- `src/` — **host half** (`docs/design.md` §5(g) is its landed
  architecture): `index.ts` entry; `manager.ts` (lifecycle/actions/status
  projection + the per-server scheduler lanes with coalesced reconcile intents), `server-fiber.ts` (one seat
  child fiber per definition: isolated service labels + capture façades + ONE
  private `McpClientHost`), `facade.ts` (capture-only
  `tools`/`systemPrompt`/`mcpResources`/`credentials` façades, fail-closed
  catalog visibility), `host-config.ts` (document row → upstream
  `ConfigInput`; the credential-template value space/parser lives in
  `src/shared/defaults.ts`, and this module owns the row's persisted OAuth
  credential key with its legacy derive-by-name fallback),
  `upstream.ts` (lazy official-host acquisition), `oauth-authorization.ts`
  (OAuth owner/registry), `fleet.ts` (read-only official-plane projection for
  the Host MCP tab), `status.ts` (pure status classifier/projection +
  wire mapping), `log.ts` (the one host logger surface + sanitizer),
  `agents.ts` + `delegation.ts` (the ONLY per-agent fan-out and the subagent
  narrowing), `routes.ts`, `schema.ts`, `workspace.ts`, `import-host.ts`
  (read-only user-config scanner + singleton HMAC importer:
  injectable I/O/environment/name/workspace ports; never writes documents or
  connects/starts servers); shared pure contract
  `src/shared/{model,defaults,wire,import-rules,oauth}.ts`
  (edit `model.ts`/`defaults.ts`/`wire.ts`/`import-rules.ts` only with their
  tests; `wire.ts`/`oauth.ts` must keep ZERO runtime imports for the browser
  bundle; `oauth.ts` may import TYPES from `wire.ts`; `import-rules.ts` is the
  browser-safe predicate/validation layer shared by host scan, controller
  `importServers` and runtime `scanImports`, with no Node/third-party runtime
  imports, while scan-only canonical normalization lives in host+controller and
  paste import stays on its independent rules).
  **Browser half** `src/client/`: the settings section, browser-local JSON
  and TOML paste import (`import.ts` and `import-sources.ts`, independent of
  the host scan rules), the new host-file import flow/dialog
  (`import-flow.ts`, `views/import-dialog.tsx`, `controller.importServers`,
  `runtime.scanImports`), its official
  `settings.section.icon` seat, the Host MCP tab (`views/host-list.tsx`, a
  read-only official-plane ledger), `tool-card/` (MCP tool identity + keyed
  `tool.call.toolview` rows), `credential-key.ts` (stable OAuth record keys) and
  `injection*.ts` (the derived
  registered-tools notice). The retired connection layer
  (`server/transport/server-context/tools.ts`) and `client/nav-icon.ts` must
  not come back: the mounted official instance owns transport and definitions.
- `tests/` — vitest, host + client (jsdom render flows); shared harnesses and
  fixtures live in `tests/support/` (the 0.4.0 real-service mount recipe
  `mount-real.ts`; `agent-kit`/`manager-kit`/`fake-seat`/`fixture-kit`;
  `http-fixture.ts`; `runtime-fixtures.ts`/`settings-scope.ts`; the section
  harnesses; per-test `setup.ts` and `wait.ts` helpers), the spawnable stdio server in
  `tests/fixture/mcp-fixture-server.mjs` and the fake OAuth authorization
  server in `tests/fixture/oauth-auth-server.mjs`. The production seam gate is
  `tests/host/upstream-mount-gate.spec.ts`. The runner and filesystem
  lifecycle tests live under `tests/scripts/`. New import coverage adds
  `tests/host/import-{route,gate}.spec.ts` (`route` includes the scanner,
  apply/env-reader and route suites), client import/controller/runtime/dialog
  suites,
  `tests/acceptance/import-rules.spec.ts` and
  `tests/acceptance/import.acceptance.spec.tsx`.
- `scripts/` — `run-checks.mjs` coordinates local and CI checks.
  `lib/test-ram.mjs` owns per-run scratch and caches (Linux tmpfs, macOS
  APFS RAM disk, explicit system temp via `DSH_TEST_RAM=0`). Keep fixture
  executables in the checkout so a noexec tmpfs works. Use `npm run check
  -- --list` for the plan and `--profile` for phase/file timings.
  `build.mjs` builds both entries. `verify-package.mjs` (pack, contents, consumer
  types, host entry, bundle purity, client artifact, determinism);
  `verify-generation.mjs` (scratch-tree typecheck against the declared line —
  `node scripts/verify-generation.mjs 0.4.0-alpha.1`, no `--pin` while it is the
  dev pin); `release-notes.mjs`; `release-guard.mjs` (fail-closed Release rerun
  guard); `verify-workflow-action-pins.mjs`; `smoke/`
  (live M0/M1 drivers, transcripts under `.smoke/`).
- `docs/` — `design.md` (architecture incl. the landed architecture A §5(g),
  behaviour-change ledger, upstream contracts, deviations),
  `acceptance.md` (scope, cuts, shipped-line known limitations, gate evidence),
  `RELEASE.md` (runbook), `README.md` index. Design, decisions and process
  only — no audit, review or status write-ups.

## Invariants (do not break)

- Resolve workspace membership by `workspaceRegistry.resolveBySession`. Only an
  unaccounted subagent may follow its parent session. Never infer membership
  from directory paths, which can be shared across workspaces.
- Registrations are effects returning disposers; MCP tools register per agent
  scope, NEVER globally; keys follow the official `mcp__` contract; override
  presence is OWN-property (`Object.hasOwn`, so prototype-member server names
  keep working).
- The Host MCP tab is READ-ONLY: it projects `mcpManager.list()` onto fixed
  wire fields and never calls probe/restart/authorize/sign-out, never writes the
  official settings namespace, and never registers a global tool.
- Host import is read-only. `GET /api/mcp-scope.imports` scans the fixed
  user-level locations in README.md for Codex, Claude Code, Kimi Code, ZCode,
  Antigravity, Cursor, VS Code and OpenCode (JSON fallback only if JSONC is
  absent). Never scan repo configs. Read only name, transport/type, local
  executor/environment_id, command/args/cwd/url/serverUrl, source disable
  markers and Claude project scope markers. Shared JSON field adapters live
  in `src/shared/import-adapters.ts`. Import connection fields only,
  never env/headers/tokens/OAuth/tool policies,
  never writes settings or credentials, never connects/starts a server, never
  returns raw parser/OS/file text beyond the bounded allowlisted import
  view/definition, and never logs raw commands/URLs/file text. It uses one host
  importer/HMAC key created in the plugin `apply` closure; the browser forces a
  second scan and matches id+digest before writing. Import writes only its own
  `mcp-scope` document through the existing client controller pipeline: new
  rows plus `overrides` only for selected fresh workspace ids (default all,
  including 0-session workspaces). Remove orphan overrides for those server names.
  Save-only sets `disabled[name]`, other modes clear it. Use one
  revision-fenced mutate that preserves other rows/overrides/disabled. Future
  workspaces stay OFF and sessions outside every workspace stay invisible
  (limitation, no wildcard). Names are exact-only (existing rows + full
  `managedPlaneNames` + `manager.runtimeStatus()` tracked/orphan names +
  `manager.cleanupLatchNames()` process-wide latch names) and never overwrite
  existing rows; the existing paste import keeps its
  independent rules and `enabled:false → disabled` semantics.
- Architecture A: one seat child fiber per configured server definition; the
  mounted official instance's registrations are CAPTURED by the isolated
  façades and never reach a real global layer; `src/agents.ts` is the ONLY
  per-agent fan-out. `ToolsFacade.get` stays fail-closed (a catalog name is
  visible only for a live agent the applier publishes that server to). Do not
  reintroduce a plugin-owned connection layer or global registration.
- Same-name guard: a `serverName` reserved by the official manager plane is a
  fixed `failed{conflict}` (read-only `ctx.get('mcpManager')?.list()` pre-check
  plus the mount-race code fallback), never shadowing and never a second
  process. The official host reserves `serverName` per application root.
- Wire contract: `src/shared/wire.ts` (and the browser-safe `src/shared/oauth.ts`)
  is the frozen, ZERO-import host↔browser boundary. Only fixed enums/codes,
  token-free views and bounded sanitized tool descriptions/probe `serverInfo`
  text cross it —
  never upstream diagnostic text, credential values, tokens or attempt
  `lastError`. Additive evolution only: a new
  phase/code is an explicit union member so both halves stay exhaustive. Runtime
  action ids are client-mintable except the RESERVED `host-` prefix (a
  client-supplied `host-` id is a fixed 400); `stale` is the additive 409 action
  code for a retried/queued/joined action whose bound definition changed — retry
  with a NEW id, and a mutating second execution is outside the at-most-once
  window (the client never auto-retries).
  The additive fourth route (`GET /api/mcp-scope.imports`) uses the same
  fixed-code/no-raw-text rule with one explicitly bounded exception:
  `workspaceIds`, the allowlisted `ImportDefinitionView` (trimmed command/URL,
  already-validated args, raw Claude project cwd, or http(s) URL with no
  query/userinfo/fragment) and sanitized bounded display `path`/name/project may
  cross the wire for the browser controller to write; blocked items never carry
  a definition, and item ids are bounded hashes.
- OAuth (O2): the browser flow runs only through a seat's PRIVATE isolated
  `McpClientHost` (`host.authorization`); grants are read/refreshed/redacted by
  the mounted instance and are never read by the plugin (sign-out is the only
  write: `deleteRecord`). Sign-out ordering is retire → disposeOwner → unmount
  → delete → remount. The quarantine bypass is the OWNER-BUDGET channel only: it
  opens only for a non-absent latch whose EVERY merged cause is `owner-budget`,
  it is re-checked when the lane job starts and again immediately before
  `deleteRecord`, and the unmount reuses the seat's cached stop even after
  `rec.instance` was cleared — so a retry cannot delete the grant while an
  instance close is unconfirmed. Any instance/upstream-unconfirmed, absent-row or
  mixed latch answers the fixed cleanup 409 and keeps the grant.
- Lifecycle budgets: seat (mount/seat/owner) budgets are snapshotted when the
  seat is created and the instance teardown budget at mount; teardown never
  re-reads the live document. One process-wide cleanup store (fingerprint +
  cause + quiescence) is the only latch, with two classes: a budget-cause latch
  (a seat/owner/teardown budget breach whose abandoned seams may still run) is
  released only when the definition changed AND every abandoned seam confirmed
  quiescence; an upstream-unconfirmed close (`closeConfirmed:false` /
  `cleanupError`) and an absent-row latch are terminal for the process — only a
  Host PROCESS restart recovers them. The store is module state: a plugin fiber
  reload keeps it, while a full module re-import loses every latch (an
  acceptance known limitation, not a recovery path). Fingerprint source and
  reconcile-retry mechanics: `docs/design.md` §5(h) (Scheduler).
- Client bundle purity: the built `lib/client.js` may require ONLY
  react/react/jsx-runtime; every `@deepseek-ai/*` import is type-only.
  `verify:package` asserts this on the packed build.
- Runtime dependency gate: `smol-toml` is a production dependency (the host
  tsc build emits it un-bundled; the browser bundle also bundles it). Host
  runtime value imports (including dynamic imports) must stay within
  `dependencies ∪ peerDependencies`; any new external value import needs a
  matching manifest/lock update and static gate test.
- Transcript lane: one MCP row per EXACT wire name through the keyed
  `tool.call.toolview` slot (no wildcard exists), at shadowing rank 1, discovered
  client-side from the staged session's event window — `request/header` tools,
  `tool/call` names, and the inner names of `tool/ptc-dispatch-start` /
  `tool/ptc-dispatch` (under a `ptc` preset the header only says `run_code`) —
  under a 256-entry cap. Always degradable: an unregistered, over-cap or
  unresolvable name renders the shipped generic row, and nothing here may throw
  into a session or settings publish path. Two deliberate rules: the on-demand
  loader row is titled "Load tools" (never its raw name), and the row paints
  `interrupted`/`ABORTED`/`ABORTED_BEFORE_DISPATCH` all as the amber `stopped`
  state even though the shipped generic row paints the durable abort codes
  error-red — a user-cancelled MCP call is not a server failure.
- No custom session events. The host half never appends a private event type:
  only the envelope's `ignorable?: true` marker admits an unknown type, and a
  private REQUIRED event makes `validateStoredEvents` refuse the WHOLE log —
  including for the harness that wrote it. Upstream does expose a writer
  (`appendPluginRecord`: present on the 0.2.2 line and the current
  0.4.0-alpha.1 line; absent from 0.2.0-rc.1), but this plugin deliberately
  keeps the notice derived rather than persisted: it needs no log entry, plugin
  records are best-effort across format migrations (the owner validates restored
  data), and a write path would owe a feature-detect/format-migration story even
  on the single declared line. The
  registered-tools notice is derived client-side from the harness's own events
  (`src/client/injection.ts`); anything needing session visibility rides known
  event types read back in the browser half.
- Locale discipline: every user-visible string lives in `src/client/locales.ts`
  (en/zh parity is compile-enforced + tested).
- Secrets never ride the settings document or any API response; the isolated
  credentials façade is the single CR/LF/NUL authority (re-resolved on every
  connect attempt), and OAuth grants stay in the credentials domain under the
  row's `mcp-client/` key (persisted for new rows; legacy rows derive it
  from the name), never on the wire or in the settings document.
  The settings document may contain `${credential:REF}` templates, never
  values.
- Version identity: `package.json` == lock `packages[""]` == dated CHANGELOG
  section == release tag; no release without a changelog entry; never quote a
  released version from memory — read the tags.

## Before tagging

`npm run check`, `node scripts/release-notes.mjs <version>`,
`node scripts/verify-workflow-action-pins.mjs`, and
`node scripts/verify-generation.mjs 0.4.0-alpha.1` (no `--pin`), then the live
smoke (`npm run test:smoke`) **once per declared support line** — there is
exactly one, dsh `0.4.0-alpha.1` — with `DSH_ANCHOR_CLI` pointing at that line's
CLI (the CI smoke job requires `DSH_SMOKE_ANCHORS`). Details: `docs/RELEASE.md`.
Run the checklist on the clean release commit; a stable tag also requires the
real-browser pass (or an explicit maintainer waiver), a green CI run on `main`,
and one release-workflow dry run before the annotated tag. Details:
`docs/RELEASE.md` §3a–3c and §Pre-tag checklist.
