# @dsh-chamber/mcp — design

Architecture, contracts and deliberate deviations for the plugin. Compile and
verification target: the pinned `@deepseek-ai/*` devDependency generation, dsh
**0.4.0-alpha.1** (the compile-time API surface and the CI guard); the peer
range declares the ONE line the plugin supports and is verified against, and
the live smoke installs and boots through an anchor CLI of that line
(`DSH_ANCHOR_CLI`, read at run time; the CI smoke job requires
`DSH_SMOKE_ANCHORS`). Current release state: the GitHub Releases page; scope,
cuts and known limitations: `docs/acceptance.md`; release process:
`docs/RELEASE.md`. **Architecture A is LANDED at `0.2.6`; 0.2.7 adds the read-only official-plane
ledger, long-poll refresh and probe diagnostics.** The plugin's own connection
layer is retired into a mounted official
`@deepseek-ai/dsh-mcp-client` instance per configured server, with capture-only
façades and an applier-owned per-agent fan-out. §5(g) is the authoritative
description of that architecture, its behaviour-change ledger and the deferred
register; the limits the line carries are registered in §5(g), with the
user-facing copy collected in `docs/acceptance.md`.

## 1. Deliverable (package layout)

Single npm package **`@dsh-chamber/mcp`** — dual-face + bundle (one loader row):

```
package.json           main lib/index.js; exports: "." | "./client" | "./cordis.patch.yml" | "./package.json"
                       "dsh": { "bundle": { "patch": "./cordis.patch.yml" },
                                 "client": { "inject": [...], "platform": "web" } }
cordis.patch.yml       - insert: - id: mcp-scope, name: '@dsh-chamber/mcp'
icon.svg               package artwork: manifest "icon" -> app-boot iconOf() ->
                       data-URL <img> in the Plugins page (relative path inside
                       the package, SVG/PNG/JPEG/WebP, <= 256 KiB; see §9.5)
src/index.ts           HOST half entry: plugin shape + manager/routes/reconcile wiring
src/{manager,server-fiber,facade,host-config,upstream,oauth-authorization}.ts
                       HOST half runtime (see §5 files): bridge manager, per-
                       definition seat fibers + private upstream hosts, capture
                       façades, document adapter and OAuth registry
src/{agents,delegation,workspace,routes,schema}.ts  per-agent applier, delegation
                       narrowing, session ownership, runtime routes, Config
src/import-host.ts     HOST-ONLY read-only multi-source user-config importer:
                       eight user-level sources, allowlisted fields, blocked/digest
                       rules, singleton HMAC importer, injectable ports
src/client/…           BROWSER half: settings section UI, its official sidebar-icon
                       seat and the MCP transcript lane (src/client/tool-card/),
                       compiled to lib/client.js
src/shared/…           pure types + constants shared by both halves — `model.ts`,
                       `defaults.ts`, `wire.ts` (frozen host↔browser contract),
                       `import-rules.ts` (browser-safe import predicates shared by
                       host scan, controller and runtime), `oauth.ts`; the client
                       imports these at RUNTIME (plain values and helpers, no Node
                       built-ins) and never a host-only module
lib/index.js           host ESM (tsc emit)          lib/types/**  declarations
lib/client.js          browser bundle (esbuild CJS + __ModuleLoader__.load wrapper)
```

`smol-toml` is a production dependency: the host tsc build emits it un-bundled
(the browser bundle also bundles it), so the host runtime and browser parser
share one declared dependency.

Install (documented): `dsh plugin --profile web add <release-asset URL | local .tgz>`
(the bare npm name works only once npm publishing is re-enabled) → bundle appended
to `dsh.profile.bundles`, row inserted by patch, restart instance. Chamber: zero
code/seed involvement; the section is served through the ordinary `settings.section`
slot (scripted Chromium passes are recorded in `docs/acceptance.md` §Gate
evidence).
Uninstall: `dsh plugin --profile web remove @dsh-chamber/mcp` + restart stops the
servers and drops the section; leftovers (the `mcp-scope` row in the profile
patch and orphaned credential refs) are removed by hand.

## 2. Identity & plugin entry (host)

- `export const name = 'mcp-scope'` (record scope, logs), `inject = ['credentials','tools','workspaceRegistry','agents']`, `Config` = the `mcp-scope` document (`servers`/`overrides`/`disabled`, every field `.volatile()`; `src/schema.ts`), `async apply(ctx, config)`.
- Settings ride that Config: the loader serves the entry's form by profile entry id (`mcp-scope` in `cordis.patch.yml`) and commits volatile writes in place. `src/index.ts` reads the refs per operation and reconciles on `loader/volatile-update`; `settings.configure({ auto: false }, ctx.fiber)` suppresses the schema-derived auto page (Settings is an optional child, so a composition without it still runs the bridge).
- Single-instance guard: a module-level `WeakSet<Context>` keyed on `ctx[Context.root]` (`Context` is a VALUE import; dsh 0.2.3-alpha.2 removed the `ctx.root` property and the three reads are direct — no compatibility shim, because only one generation is supported; the key mirrors the official mcp-client serverName reservation) — duplicate plugin load fails loudly.
- `apply` returns fast: it reserves the instance, creates the bridge manager (`src/manager.ts`), probes the optional peers for boot diagnostics only, registers the runtime routes, runs ONE initial `reconcile()` (a boot/reload/HMR restart with servers already configured emits no `loader/volatile-update`), and subscribes to that event. Per-server seats mount asynchronously — activation is never gated on a connect.
- Boot diagnostics are non-fatal: a missing `@deepseek-ai/dsh-mcp-client` warns once and each server degrades to a fixed `failed{load}`; a configured OAuth row in a composition without the browser-authorization services warns once (`authorize` then answers `oauth-unavailable`).
- Same-name guard against the official plane: `managedPlaneNames(ctx)` reads `ctx.get('mcpManager')?.list()` structurally (no devDependency on `dsh-mcp-manager`; an absent/broken service degrades to no pre-check), and the manager treats a reserved name as `failed{conflict}` before mounting (plus a mount-race error-code fallback).

## 3. The Config document (settings domain)

```ts
// resolved: schema defaults ← composition base {} ← user layer (profile patch "mcp-scope")
servers: ServerDef[]        // serverName is the stable identity
disabled: { [serverName]: true }                       // presence = globally OFF (0.0.3)
overrides: { [workspaceId]: { [serverName]: true } }   // presence = explicitly ON
```
Document shape notes (same semantics, recorded in `docs/acceptance.md`):
(a) `overrides[w]` is a dict-of-dicts so a toggle is one atomic path op
`set/unset ['overrides', w, s]`; (b) the editor writes the upstream credential
forms — `env`/`headers` maps whose values are `${credential:REF}` templates —
while the legacy `envKeys`/`{ name, ref }` containers are READ-COMPAT only
(`src/host-config.ts` rewrites them at mount; the editor never emits them).
Semantics: **enabled(w,s) = the override row has an OWN property `s`
(`Object.hasOwn`)** — prototype-member server names must keep working. The default
is OFF: a new server, a new workspace and a fresh session register no MCP tools
until the user enables the pair, so opening a session never silently exposes a
configured server to its agent.

```ts
// shared knob surface: every field is optional and ABSENT means "upstream
// default" — a writer never materializes a default.
//   toolCallTimeoutMs (legacy timeoutMs alias, read-compat only),
//   startupTimeoutMs, closeTimeoutMs, toolLoading: 'eager' | 'on-demand',
//   reconnect (upstream policy object; schema/import pass-through only — not
//   exposed by the editor), maxInstructionBytes / catalogDescriptionMaxLength /
//   failOnStartupError (schema-carried for hand-edited documents; the editor
//   import strips + warns — not a pass-through)
ServerDef =
  | { serverName: string; transport: 'stdio'; command: string; args?: string[];
      cwd?: string; env?: Record<string, string>;   // values are ${credential:REF} templates
      envKeys?: string[];                           // legacy read-compat rows -> env templates
      …knobs }
  | { serverName: string; transport: 'streamable-http'; url: string;
      headers?: Record<string, string> | { name: string; ref: string }[];  // template map, or legacy rows
      oauth?: { credentialKey?: string; clientId?: string; scope?: string;
                requestTimeoutMs?: number; authorizationTimeoutMs?: number };
      …knobs }
// serverName: /^[A-Za-z0-9_-]{1,32}$/ (official contract); refs [A-Za-z_][A-Za-z0-9_]*
// credential template token: ${credential:REF}; values stay write-only in the credentials domain
// OAuth: streamable-http only, refused beside an Authorization header; the record key is
// persisted per row and must match PLUGIN_CREDENTIAL_KEY_PATTERN
// (mcp-client/mcp-scope-<lowercase alnum/hyphen>; new rows mint one, legacy rows
// fall back to sha256(serverName)[:16]) and is never shown
```
The schema cannot express cross-field uniqueness: duplicate serverName across
`servers`, duplicate env keys or duplicate header names within one server are
rejected by the EDITOR before a write (`validateDoc`), not by the schema — and
the schema deliberately carries no transform, because a transform would not
rehydrate in the browser's `ConfigForm` default decode. OAuth credential keys
are deliberately NOT document-unique: `validateDoc` checks only the ROW-LEVEL
grammar/shape, so a document that still names a foreign `mcp-client/<other>` key
or two rows sharing a key stays editable (save/migrate/remove/toggle). The HOST
is the fail-closed authority: mount/probe/reconcile project `failed{config}`,
the OAuth actions answer `config`, and a mounted row that starts sharing a
record is revoked.

Cross-field rules (`src/shared/model.ts` `validateDoc`): unique `serverName`
(`[A-Za-z0-9_-]{1,32}`, never `__proto__` / `constructor` / `prototype` and never
a reserved override key), a required `command` (stdio) or `url` (http), no
duplicate env keys or header names, credential refs matching
`[A-Za-z_][A-Za-z0-9_]*` (the `overrides` values of exactly `true` are enforced by
the schema, `src/schema.ts`, not by `validateDoc`), valid reconnect/knob bounds,
and the OAuth ROW-LEVEL rules (http only; never beside an `Authorization`
header; an explicit key matching the general `mcp-client/<id>` grammar). The
plugin NAMESPACE (`mcp-client/mcp-scope-*`) and cross-row uniqueness are host
rules, not `validateDoc` rules.
The **template trap** is rejected at save time: once a row carries a credential
token the mounted host turns `${credential:…}` expansion on, so any OTHER
brace-delimited dollar expression in command/args/cwd/url is a configuration
error — `validateDoc` reports it before the write and `host.validate` refuses it
at mount (the mounted host's own schema is the mount-time authority).

**Read-only MCP import (additive).** The host scanner (§4, §5(d))
reads only the eight user-level sources described there and never reads or writes
env/headers/tokens/OAuth/tool-policy fields; its allowlist and blocked rules are
separate from the paste editor's tolerant parser (§6). Imported rows are written
by the browser controller through the same settings write pipeline as Add/Edit,
never by the host importer.

**Hand-editing contract (0.1.7).** The document IS the profile-patch row
`{ id: mcp-scope, name: '@dsh-chamber/mcp', config: … }` in
`profiles/<profile>/cordis.patch.yml`. There is no watcher: the row is read and
validated when the Loader creates the entry (boot, profile reload, HMR), and UI
writes are the LIVE path — they commit volatile fields into the running fiber in
place and the plugin reconciles only the affected servers, without a restart. A
hand-edit that breaks the SCHEMA keeps its entry from activating at boot: the
instance log names the error and the settings section reports unavailable (there
is no in-place repair form). An edit the shape admits but the cross-field rules
forbid (duplicate serverNames/env keys/header names) is canonicalized by
`readDocument`/the editor's `validateDoc` gate rather than making the manager
throw. A foreign or duplicate OAuth credential key is different: it is not a
document error, so the row stays editable, but the host refuses to serve it
(mount/probe/reconcile `failed{config}`, OAuth actions `config`). UI writes are
leaf-level YAML diffs, so comments, anchors and formatting survive on untouched
nodes. **Rename migration (0.3.1).** Rows written by older releases carry
`name: dsh-chamber-mcp`. Unless that row's `name` is changed to the quoted
`'@dsh-chamber/mcp'` — or the `name` key is deleted while keeping `id` and
`config` — the loader compares the patch row's `name` with the inserted entry's
module name and skips the whole row as a `name mismatch` before any config is
read (the default `dsh web` output does not surface that diagnostic). The old
`servers`/`overrides` data stays in the file but does not take effect (the
settings section shows an empty document); there is no automatic migration.
Fix the row before saving through Settings, and do not rely on a UI save to
recover the skipped data.

## 4. Host behavior

- **One seat per definition; the official instance owns the connection.** The
  manager gives every configured server a *seat*: one child fiber
  (`src/server-fiber.ts`) that isolates the five service labels
  (`tools`/`systemPrompt`/`mcpResources`/`credentials`/`mcpClientHost`),
  installs four capture-only façades (`src/facade.ts`) and constructs ONE
  private `McpClientHost`. The mounted `@deepseek-ai/dsh-mcp-client` instance
  then owns the transport (stdio spawn with scrubbed env, or Streamable HTTP),
  `${credential:…}` template resolution through the isolated credentials
  façade, reconnect/backoff, generation swap, instruction `replacement`/
  `retirement` semantics and the resource provider. The plugin never opens a
  transport, builds a tool definition or registers a tool globally.
- **Capture → applier split.** The instance registers its server-global tools,
  prompt sections and resource provider through the façade services of its own
  seat context; the façade turns them into one `CaptureSnapshot`
  (`{tools, sections, resources, truncated, version}`) and never fans out. The
  manager coalesces a whole generation swap into ONE microtask and pushes
  `{epoch, capture}` to the applier (`src/agents.ts`) — the only per-agent
  fan-out owner: tool registrations into `agent.ctx.tools`, section/resource
  replay once per epoch, idempotence `(epoch, capture.version)` with a
  monotonic floor. Enablement (workspace membership + enable record + global
  off-switch) is the ONLY gate, never tool count.
- **On-demand tool loading.** With `toolLoading: 'on-demand'` the mounted
  instance lists only the loader tool (`mcp__<serverName>__load_tools`) and
  renders the per-server catalog into the prompt. A loaded definition reaches
  an agent scope only through the tools façade, whose admission path is
  fail-closed: `get()` resolves a catalog name only for a live agent the
  applier publishes that server to, and `admit()` re-applies the workspace gate
  and the delegation narrowing and returns a revocable disposer. Loaded
  records survive a gate close (names stay, registrations revoke) and a
  same-epoch reconnect; a changed generation forgets them (upstream owns the
  loader lifecycle).
- **OAuth (O2; §5(g)).** An enabled http+OAuth row provisions its seat and a resolved
  config at reconcile time; a globally disabled row provisions them lazily when
  `authorize` runs (only the instance mount is gated), so `authorize`/`sign-out`
  work before the server is ever enabled without paying the seat cost up front.
  The authorization owner is `host.authorization(config, changed)` on the
  seat's private host: the flow's callback listener, PKCE/DCR and grant-commit
  effects live on the seat fiber, while the mounted instance keeps the grant
  read/refresh/CAS/redaction and retries itself on
  `credentials/record-updated`. The plugin keeps no grant listener.
- **Status + actions.** Four JSON routes on the Connection carrier
  (`/api/mcp-scope.status|action|tools|imports`, §(d)) project the upstream
  `McpConnectionStatus` onto the frozen wire vocabulary: nine phases, fixed
  error codes, the token-free authorization attempt view, tool-list mode
  `definitions|catalog`, and seven actions. Upstream diagnostic text and
  credential material never cross the wire.
- **Read-only import scan.** `GET /api/mcp-scope.imports` (same carrier and
  read-only semantics) scans eight user-level sources (see README.md). Codex uses
  `${CODEX_HOME:-~/.codex}/config.toml` (blank env var = unset; relative paths
  resolved from the host cwd) and Claude Code uses
  `${CLAUDE_CONFIG_DIR:-~}/.claude.json` (user scope + each
  `projects.<dir>.mcpServers` + `disabledMcpServers`). Kimi Code, ZCode, Antigravity, Cursor, VS Code and OpenCode use the shared JSON adapters. It never reads repo
  `.mcp.json`/`.codex/config.toml`, no other source; environment comes from
  the launcher's process layer when present (only service absence/throw falls
  back to `process.env`; never `.env`). Missing files are `missing`; I/O
  errors are `unreadable/access`; parse errors are `unreadable/syntax` (parser
  text discarded because it can quote the file); >4 MiB files are
  `unreadable/limit`. It returns fixed source kinds/order (`IMPORT_SOURCE_KINDS`),
  sanitized bounded `path`, and per-item `id` (36-char `imp_` + 128-bit hash),
  HMAC-SHA256 `digest` (one importer/key per plugin `apply` lifetime), bounded
  display `name`/`project`, `disabled`, optional `blocked`, and optional
  allowlisted final-write `definition` (stdio command/args/cwd or http(s) URL).
  It reads only name/type/transport/executor/environment_id/command/args/cwd/url/serverUrl plus source
  disable markers (`enabled`, `enable`, `disabled`, Claude `disabledMcpServers`) and Claude
  project scope markers (`projects.<dir>`) and never imports
  env/headers/tokens/OAuth/tool policies; no warnings/draft codes. It never
  writes documents/credentials, never calls manager actions or starts a server.
  Route errors are fixed `bad-request` 400, `too-many` 413, `unavailable` 503,
  `internal` 500 (never 404; the browser's scan call maps an old-host/
  envelope-less 404 to fixed `unavailable` without poisoning the status/action/
  tools base). Route options inject only the singleton `importHost` created in
  the plugin apply closure; that importer holds read-only `getDoc`, full
  `managedPlaneNames`, `reservedRuntimeNames` (manager `runtimeStatus().servers`
  plus process-wide `cleanupLatchNames()`), `workspaceRegistry` and host I/O.
  Registry/getDoc/reserved-name failures are `unavailable`, official-manager
  name reads fail open and are backed by the mount conflict guard. See §5(d)
  for the frozen DTO, blocked table, caps and security rules.
- **Credentials.** The seat's credentials façade wraps the REAL provider
  (captured by constructor injection, never `this.ctx.get('credentials')` which
  would recurse) and re-resolves on every attempt, rejecting CR/LF/NUL values
  (SEC-02). A missing ref surfaces as `waiting-credentials`; the mounted
  instance retries on `credentials/record-updated` (the OAuth grant commit).
- **Registration is per-agent-scope, never global** (the injection gate): every live
  agent is tracked. The registry's `resolveBySession(agent.id)` decides ownership.
  Workspaces may share a directory or change environments independently. Only
  an unassigned subagent can follow `header.parentSession` to an owner. A missing
  link, cycle or registry error denies access. A child's scope does NOT chain through its
  parent's agent scope (the harness joins it to the parent's PRESET mount,
  `dsh-agent-presets` `composeFrom` → `bindScopeParent(agentKey, standing.key)`), so
  injecting into the child itself is what makes the workspace's MCP capability reach
  it; the delegation's own narrowing is mirrored per name (`src/delegation.ts`, see
  the policy paragraph below). Workspace membership is re-derived on every
  push, reconciliation and `agent/pre-step`. The first step can follow creation
  before a deferred workspace update runs. Workspace writes emit `domain/changed`
  before in-memory records refresh, so the manager coalesces them into one
  reconciliation on the next event loop turn. Removing membership revokes tools.
  - `agent/created` applies each enabled server to `agent.ctx.tools` with a
    disposer per registration. Sessions without an owner receive no tools.
  - Settings commit / server re-sync / credential change → a capture re-publish:
    the applier revokes stale defs and registers the current generation for
    enabled servers only.
  - `agent/disposed` → entry dropped (ctx-scoped effects die with the agent ctx).
  - Bookkeeping map keyed by Agent; all listeners/disposers effect-wrapped (HMR-safe).
  - Boot scan adopts `agents.list()` (every live agent — a running child during
    an HMR reload included; `list()` is the only registry projection the
    supported line exposes — the 0.2.2-rc.3 line removed `roots()` before it).

**Delegation policy (0.1.1).** Two upstream facts decide this shape, both re-read from
the installed harness: (1) a delegation child is composed by `dsh-subagent`
`applyChildComposition` → `agentPresets.composeFrom(childCtx, parent.ctx)`, which binds
the child's scope to its parent's PRESET **mount** — a per-preset standing scope, not
the parent's agent scope — so a registration made through a parent's `agent.ctx` is
invisible to its children ("a child that joins no preset sees an empty tool registry");
(2) `dsh-tools` `view(scope)` filters only INHERITED names through each layer's
`admits()` and deliberately keeps own-scope registrations visible ("scoped
registrations remain visible"), which is what a `ptc` preset relies on to expose MCP
tools through `run_code`. Registering into the child's own scope therefore works but
would bypass the narrowing its delegator declared — which is why the applier mirrors
that narrowing itself: the child's durable, model-hidden `subagent/descriptor` event
(only a `continuable` child carries `toolFilter: {allow?, deny?}`) is folded from the
child's OWN event window (the fork-inherited prefix is skipped) into an admission
predicate, and a server whose names are all filtered out publishes neither tools nor
context. Malformed or newer descriptors fail open with a warning (the workspace's own
enablement stays the gate). Mounting into the preset layer instead is not available to
a host-layer plugin and would leak servers across workspaces that never enabled them.

**Two limits recorded here rather than discovered later.** (1) The mirror covers
`continuable` children only: upstream persists `toolFilter` for them alone and
appends a one-shot child's descriptor — which never carries one — at its first
`agent/pre-step`, i.e. AFTER our adoption, so a deployment that configures
`toolFilter` on a one-shot delegation gets the workspace's servers unmirrored (one
info line at adoption; the shipped presets configure no filter). (2) The read uses
`session.snapshotEvents()` (deprecated in the pinned generation, as is its
semantic equivalent `ownEvents()`, which is defined as exactly
`snapshotEvents(inheritedEventCount)`) plus the `inheritedEventCount` boundary.
The module feature-detects both and fails open with a warning when either is
missing, so a future removal degrades the mirror to "unnarrowed" instead of
breaking a child's creation.
- **Tool semantics are the OFFICIAL upstream instance's** (pinned contract): the
  definition — canonical `{content, structuredContent?}` output schema, text
  projection, `taskRequired` refusal, `isError` → throw and durable image
  admission — is built inside the mounted `dsh-mcp-client` instance from the
  official `createMcpToolDefinition` adapter; the plugin captures the built
  definition and never renames or re-projects it. The public name
  `mcp__<serverName>__<rawName>` (≤64 chars `[A-Za-z0-9_-]`, 12-hex sha256
  suffix on lossy normalization) and the raw MCP inputSchema passthrough are
  therefore upstream-owned; the plugin keeps the shared `mcp__` constants only
  for client-side wire-name recognition and on-demand attribution.
- **Listing and capture bounds.** The mounted instance aggregates the 2.0
  client's `tools/list` pages itself (`listMaxPages`, 64 by default) and swaps
  generations on `tools/list_changed`; its own per-server deadlines gate the
  fetch. One server's eager generation is captured up to
  `DEFAULT_MAX_SYNC_TOOLS` (2000): hitting the cap trims the remainder and sets
  `truncated` (the seam canary is exempt for a truncated generation) instead of
  refusing the sync, and on-demand servers are not forced through the cap.
- **Global enable (0.0.3)**: reconcile never mounts a `disabled` server and
  unmounts+revokes one that is disabled while tracked; the applier reads the
  live `isServerDisabled` predicate per push/reconcile, so the model-visible
  tool set follows the switch. (An enabled http+OAuth row keeps its seat/host while disabled; a
  disabled one is provisioned lazily on authorize — no instance and no tools.)
- **Cleanup guard.** Every teardown merges the official `McpCloseResult`
  (`closeConfirmed`/`cleanupError`). ONE process-wide cleanup store is the only
  latch: an unconfirmed teardown projects `failed{cleanup}`, blocks remounting
  and keeps a removed row as a `configured:false` orphan row until confirmed.
  Recovery classes and the release rule: §5(h) (I5).
- **Context footprint**: registered definitions are ordinary request tool
  schemas, so the host's context meter prices them under "Tool definitions".
  For an enabled server the applier also replays the captured literal
  `mcp:<serverName>` prompt section (that server's `initialize` instructions,
  attributed and capped by upstream at `maxInstructionBytes`, default 32 KiB,
  `interpolate:false`) and the captured `mcpResources` provider into each
  agent scope. See README.en.md §"What one session receives".

## 5. Host half — upstream contracts, mounting and deviations

### Files created

| File | Role |
|---|---|
| `src/index.ts` | plugin entry (value exports are `name`/`inject`/`Config`/`apply` plus the documented `managedPlaneNames` helper, and type-only re-exports of the public model surface); single-instance and managed-plane guards; manager/routes/reconcile wiring |
| `src/manager.ts` | bridge orchestrator: document→lifecycle reconcile, seat/instance ownership, capture coalescing + publication, status projection, conflict/cleanup guards, the seven actions and the OAuth lifecycle port |
| `src/server-fiber.ts` | per-definition seat: ONE child fiber per configured server that isolates the five service labels, installs the capture façades, constructs the private `McpClientHost`, and owns mount/probe/authorization/teardown sequencing |
| `src/facade.ts` | capture-only `tools`/`systemPrompt`/`mcpResources`/`credentials` façades + `CaptureStore`/`CaptureSnapshot`; fail-closed catalog visibility; `replayCapturedContext` (the applier's only context path) |
| `src/host-config.ts` | the ONE document-row → upstream `ConfigInput` adapter: credential-template parse/emit, the row's persisted (or legacy-derived) OAuth credential key with its plugin-namespace check, legacy read-compat translation, the single `host.validate` resolution shared by mount/probe/authorization |
| `src/upstream.ts` | lazy, memoized `@deepseek-ai/dsh-mcp-client` acquisition (structural `McpClientHostLike`; a failed load is never cached), definition fingerprinting, config/mount/dispose helpers |
| `src/oauth-authorization.ts` | host-side OAuth (O2): credential-key helpers, token-free wire mapping, the owner wrapper over `host.authorization`, and the registry behind the three OAuth actions (sign-out ordering) |
| `src/status.ts` | pure status projection: the wire error-code classifier, probe-failure classifier and connection-status to `RuntimePhase` projector (no I/O; imported directly by the manager/routes — no re-export shims) |
| `src/fleet.ts` | read-only official-plane projection: structural `ctx.get('mcpManager')?.list()` → `HostFleetView` (cap 200, fixed fields, no upstream text); never mounts/probes/registers |
| `src/log.ts` | the one host logger surface (`HostLogger`) and control-character sanitizer used by the manager, seat, applier, OAuth registry and entry |
| `src/agents.ts` | the ONLY per-agent fan-out owner: tool registrations, per-epoch section/resource replay, loaded-tool bookkeeping/admission, delegation narrowing, revoke-on-gate-flip |
| `src/delegation.ts` | subagent `toolFilter` descriptor narrowing (folded from the child's OWN event window) |
| `src/workspace.ts` | session membership and delegation ancestry |
| `src/import-host.ts` | host-only read-only multi-source scanner + singleton HMAC importer: eight user-level sources, agent-agnostic ports (fs/env/home/workspace/name reads), blocked/digest rules, no writes/connections; shared browser-safe predicates come from `src/shared/import-rules.ts` |
| `src/schema.ts` | the entry's `Config` (schemastery, every field `.volatile()`; upstream-named knobs, the OAuth block, legacy read-compat fields) + `readDocument` |
| `src/routes.ts` | four runtime routes on the Connection carrier: `status` / `action` / `tools` / read-only import `imports` (fixed host codes only; §(d)) |
| `src/shared/{model,defaults,wire,import-rules,oauth}.ts` | pure shared model: canonical document + `validateDoc`, the ONE defaults table / field vocabulary / normalizer, the frozen host↔browser wire contract (zero imports), the browser-safe import predicate/validation layer (zero Node/third-party runtime imports; host scan + controller + runtime consumers, paste excluded), and the browser-safe OAuth vocabulary |
| `tests/support/{mount-real,agent-kit,fake-seat,manager-kit,fixture-kit,http-fixture,import-fixture,route-kit,runtime-fixtures,settings-scope,setup,wait}.ts`, `tests/support/{section-harness.tsx,section-kit,section-fixtures}.ts` | shared test harnesses: the 0.3.0 real-service mount recipe, the real-agent applier kit, a deterministic fake seat for manager matrices, the manager kit, host fixtures, the in-process real Streamable HTTP fixture, shared client runtime fixtures, the in-memory settings-scope double (`FakeScope`), per-test setup and polling/wait helpers, and the section harnesses |
| `tests/fixture/{mcp-fixture-server.mjs,oauth-auth-server.mjs}` | spawnable real MCP stdio fixture (add/greet/fail/image/crash/admin.reset/dyn_add/env_probe; instructions, one resource and one URI TEMPLATE; the unused oversized/no-resources experiment switches were removed) and the in-process fake OAuth authorization server |
| `tests/tools.spec.ts`, `tests/host/*.spec.ts`, `tests/delegation.spec.ts` | host, capture, scope and delegation suites |

`npm run check` type-checks the host, browser and tests, runs Vitest with
coverage floors, builds and verifies the packed artifact, consumer types,
browser dependencies and determinism. The fresh dependency resolution and
live CLI checks are described in [the runbook](RELEASE.md).


### (a) API signatures and runtime assumptions

1. **Cordis fiber/inject semantics are load-bearing** (measured on cordis 4.0.2; the pinned **4.2.2-alpha.4** keeps this recipe green):
   a plugin function body does NOT run until every `inject` entry resolves
   (`ctx.plugin` stays pending), and service property reads are resolved per
   context through the context's *fiber parent chain*: a read of
   `someCtx.someService` throws `cannot get property "X" without inject`
   unless some fiber in `someCtx`'s parent chain (a plugin applied on an
   ancestor context) *declared `X` in its `inject`* — the activator snapshots
   the resolved implementation into that fiber's `store`. Consequences:
   - `agent.ctx.tools.register()` works in production only because agent
     scope ctxs are created by `createScope(loopCtx, agent)` where the
     agent-loop fiber injected `tools`. The citation originally given for this
     (`dsh-agent-loop` static
     `inject = ['agents','sessions','llm','tools','systemPrompt']`) is **not
     reproducible at HEAD** — `@deepseek-ai/dsh-agent-loop` is not in the pinned
     dependency set — so the surviving, reproducible evidence is the
     real-registry, real-`dsh-scope` chain in `tests/host/agents.spec.ts`.
   - Tests must reproduce that chain (see recipe below).
   - `ctx.on` from inside a plugin fiber DOES reach root `ctx.emit` (listeners
     live in the shared events hook map keyed by ctx; untagged listeners are
     admitted for scoped carriers too). Earlier confusion was caused by a
     plugin body that never ran (missing injects), not by event routing.
2. **ToolRuntime mount.** The tools service consumes `systemPrompt`, which
   requires `sessionProjections`. On this line, the latter needs `sessionData`.
   Use the real service order below and verify the tools injection runs.
   `ctx.isolate('tools')` gives each seat a private label so its official
   instance registers with the capture façade.
3. **`SettingsForms` replaced the namespace seam (0.1.7).** There is no
   `installSection`/`settingsScope` any more: a Loader entry's own exported
   `Config` IS its settings form. Fields marked `.volatile()` are committed by
   the loader into the RUNNING fiber's references in place (it emits
   `loader/volatile-update` on the owning fiber; `Fiber.update` restarts the
   plugin only for non-volatile paths), so the host half reads the resolved
   references per operation and reconciles on that event. The browser half
   binds `ctx.configForms.get('mcp-scope')`. `dsh-config-editor` persists a
   form write to the profile's `cordis.patch.yml`, and the legacy
   `settings.yaml` is imported once into the same-id entry.
4. **dsh-tools layering**: `register()` calls
   `this.layers.effect(this.ctx, …)` — the layer is derived from the context
   the service was REACHED THROUGH (`agent.ctx.tools.register` ⇒ agent scope
   layer) and the disposer is owned by that context's fiber (dies with the
   agent scope ctx). `get(name, scopeKey?)` takes the scope key object
   (identity-compared) — the live Agent is its own key; omitted = global view.
5. **Dev-tree consistency**: every `@deepseek-ai/*` devDependency is pinned to
   the one resolved generation — `0.4.0-alpha.1` at HEAD, with cordis
   `4.2.2-alpha.4` (the peer range is `~4.2.2-alpha.4`),
   `@deepseek-ai/cordis-plugin-loader` `1.2.2-alpha.4` (the
   `loader/volatile-update` Events merge) and schemastery
   `~3.20.2-alpha.4` — so a plain `npm install`/`npm ci` resolves the tree with
   no peer relaxation and no union range (the 0.2.2-line
   `^3.18.4 || ~3.18.6-alpha.2` union existed only to bridge the old lines and
   is gone with the single-line window). Pinning the umbrella's own version
   instead of the generation its internals resolve to is what previously made
   the tree self-inconsistent; `resolveSpec` matches the runtime. Historical:
   the `dsh-settings-file` devDependency was dropped when 0.1.7 moved the
   settings into the profile patch.
6. **MCP server SDK (fixtures only)**: the repo's test fixtures are built on
   `@modelcontextprotocol/server` 2.0. `registerTool` input schemas must be zod
   schemas or raw zod shapes — plain JSON-Schema objects throw
   (`inputSchema must be a Zod schema or raw shape`). Runtime
   `registerTool`/dynamic registration auto-sends
   `notifications/tools/list_changed` when connected (`sendToolListChanged` is
   not gated on client capabilities in this build).
7. **Events payload types** arrive through type-only module imports (declaration
   merging; there are no exported event-name constants): `@deepseek-ai/dsh-agent`
   (`agent/created`, `agent/disposed`), `@deepseek-ai/dsh-credentials`
   (`credentials/reference-updated(ref)`, `credentials/record-updated(key)`),
   `@deepseek-ai/cordis-plugin-loader` (`loader/volatile-update`),
   `@deepseek-ai/dsh-storage-domain` (`domain/changed`) and
   `@deepseek-ai/dsh-client-connection` (`connection/reset`, browser half).
8. **The official host contract the seam consumes** (structural
   `McpClientHostLike` in `src/upstream.ts`, so a fake host is testable and a
   renamed verb fails the mount loudly): one `new McpClientHost(ctx)` per seat;
   `validate(input, path)` is the ONE config resolution step (mount/probe/
   authorization reuse its result); `mount(config)` returns
   `McpServerInstance = { ready: Promise<McpConnectionStatusHandle>; dispose(): Promise<McpCloseResult> }`
   whose handle exposes `current()` / `onChange()` / `closure()` and whose
   dispose result is `{ closeConfirmed, cleanupError? }`; `probe(config,
   options)` mounts nothing; `authorization(httpConfigWithOAuth, changed)`
   returns the official `McpOAuthAuthorization` owner. The upstream
   `McpConnectionStatus` union is the input of the wire projection (§(d)).
9. **Browser-authorization services (OAuth).** A deployment that offers OAuth
   must mount `authorization` and `webServer`: the official owner registers its
   callback on the `webserver/request` waterfall at
   `webServer.getOrigin() + '/mcp/oauth/callback/<sha256(credentialKey)>'`, owns
   PKCE S256 and DCR, and requires HTTPS or loopback HTTP. Both services are
   looked up with the non-throwing `ctx.get(name)`; an absent service degrades
   `authorize` to the fixed `oauth-unavailable` code.

### (b) Test-mounting recipes (reproduce)

Every host suite builds on shared harnesses instead of hand-rolled mounts.

- **Real-service mount** (`tests/support/mount-real.ts`). Mount
  `PersistedSessionDataService` → `SessionProjections` → `SystemPrompt` →
  `ToolRuntime` → `NativeToolRegistry`, then inject `tools` into the factory.
  Cordis can resolve `fiber.await()` for a pending fiber. The injection check
  catches missing services before an agent scope is created.

```ts
import { mountReal } from '../support/mount-real.js'

const ctx = new Context()
const { factoryCtx } = await mountReal(ctx)
// the AGENT OBJECT IS THE SCOPE KEY:
const scope = createScope(factoryCtx, agent as never)   // agent.ctx = scope.ctx
// assertions on the agent-scoped view:
ctx.tools.get('mcp__files__read_file', agentA) // visible; agentB/outsiders undefined
ctx.tools.get('mcp__files__read_file')         // ALWAYS undefined (global never touched)
```

- **Applier harness** (`tests/support/agent-kit.ts`): REAL ToolRuntime + real
  `dsh-scope` agent contexts over a stubbed workspace registry backed by real
  temp directories; shared by `tests/host/agents.spec.ts` (gating core) and
  `tests/host/applier-admission.spec.ts` (on-demand admission).
- **Seat seam** (`tests/host/upstream-mount-gate.spec.ts`): production modules
  end to end — real manager → real seat (façades + private official host) →
  mounted official instance → real applier → real agent contexts, with only the
  fixture MCP server doubled. Rows: global layer empty, enabled/disabled agent
  visibility, revocation + re-enable, post-mount agents, `toolCount` canary,
  truncated-generation exemption, per-agent prompt section + resource replay,
  capture-only negative, official naming contract, remount without stale
  capture, disposal. The stdio fixture is
  `tests/fixture/mcp-fixture-server.mjs` (spawned with `process.execPath`).
- **Manager matrix** (`tests/support/manager-kit.ts` + `fake-seat.ts`): the
  production manager with a deterministic fake seat, a recording applier and
  stub services (`tests/host/upstream-lifecycle.spec.ts`,
  `tests/host/status-mapping.spec.ts`, `tests/host/index.spec.ts`); the fake
  seat models activation settle/status/cleanup so the mount/publish/status/guard
  matrix is fast and race-free.
- **Facade paths** (`tests/host/facade.spec.ts`,
  `tests/host/facade-integration.spec.ts`): capture state, prompt/resource
  replay, credentials CR/LF/NUL, plus the real official instance over the
  in-process real Streamable HTTP fixture (`tests/support/http-fixture.ts`).
- **OAuth** (`tests/host/oauth-authorization.spec.ts`,
  `tests/host/oauth-acceptance.spec.ts`): credential keys, wire mapping, owner,
  registry and manager integration; the route matrix is in
  `tests/host/routes.spec.ts`; the acceptance suite drives the REAL official
  browser flow against `tests/fixture/oauth-auth-server.mjs` (the in-process
  fake authorization server) through the seat's private host.
- **Config/settings** (`tests/host/settings.spec.ts`, `index.spec.ts`):
  `Config` resolves from the legacy `mcp-scope:` section shape, volatile fields
  are live references, malformed input is refused, the entry id is pinned, and
  the entry-wiring cases (volatile-update reconcile, auto-page suppression,
  route mount) hold. The full profile-patch → volatile-commit → reconcile path
  is exercised by the M0 smoke on a real 0.4.0-alpha.1 anchor.

Typecheck note: `tsc -p tsconfig.json` compiles the whole `src/` tree — the
browser half under `src/client/` must stay error-free for the shared gate, and
it is.

### (c) Landed design, deviations and why

This list describes the `0.2.6` tree. Everything the pre-landing plan
listed as a target has landed; §5(g) owns the architecture summary, the
behaviour-change ledger and the deferred register.

1. **`src/schema.ts` owns the Config** (not in the original file list): the
   schema had to be importable by tests while `src/index.ts` keeps its exports
   exactly `name`/`inject`/`Config`/`apply` (namespace-plugin contract). The
   file exports `Config` (the entry's settings form: the three document fields,
   each `.volatile()`, plus the upstream-named knob fields, the OAuth block and
   the legacy read-compat containers), `readDocument` (the manager-facing read
   delegating to the shared `canonicalDoc`) and the `ConfigField` accessor.
   There is deliberately no second, non-volatile schema: the entry's Config IS
   the document, and a parallel node would only invite drift.
2. **The mounted instance registers server-global; the applier fans out per
   agent.** The official instance's `syncTools`/`registerServerContext` write
   into the services of its own seat context, and those services are the capture
   façades — so no definition ever reaches a real registry directly. The manager
   publishes the captured generation, and `src/agents.ts` is the ONLY code that
   calls `agent.ctx.tools.register`. Generation discipline (fetch-then-commit,
   serialized sync chain, failed fetches keep the previous generation) belongs
   to the upstream instance.
3. **Rich content takes the official path inside the instance.** Every
   definition is built by the upstream `createMcpToolDefinition` adapter and
   captured as built: canonical `{content, structuredContent?}` validation,
   `taskRequired` refusal, `isError` → throw, durable image admission and the
   naming contract (`mcp__<serverName>__<rawName>`, ≤64 chars, 12-hex sha
   suffix on lossy normalization) are upstream-owned now. The plugin keeps only
   the shared `mcp__` constants for client-side wire-name recognition and
   on-demand attribution; it installs no projection hook. An image block
   becomes a durable attachment when the composition provides an `attachments`
   store AND the current model route declares image input; every other case
   projects the diagnostic `[image unavailable: <mime>; <reason>; raw image
   data remains available to programmatic callers]` while the canonical value
   keeps the raw blocks — base64 never reaches model history.
4. **Same-name conflict is detected, not left to mount order.** The plugin
   reads the official manager plane structurally
   (`ctx.get('mcpManager')?.list()`) and refuses a reserved `serverName` with
   the fixed `failed{conflict}` before mounting; a mount-race rejection carrying
   the upstream "already in use by another mcp-client instance" text maps to
   the same code (the upstream host reserves `serverName` per application root
   and would otherwise throw). There is no shadowing and no second process.
5. **Document-driven connection policy.** Reconnect defaults are upstream's
   (`enabled`, 500→30 000 ms, 10 attempts); the document can carry an explicit
   `reconnect` object (import pass-through — the editor does not expose it
   yet), and the timeout/`toolLoading` knobs are document fields with upstream
   defaults (absent stays absent). `failOnStartupError` is forced `false` on
   mount: a failing first connect must not fail the seat fiber, so each server
   degrades to a fixed wire code instead.
6. **Enablement is read LIVE per push/reconcile** (never cached in the
   applier): workspace membership and the enable/off-switch maps are re-read
   per event. An ownership change refreshes all servers for that agent, even
   during a single-server push. Reconciliation is a diffed pass and
   the applier's idempotence is `(epoch, capture.version)` with a monotonic
   floor, where the manager-owned epoch bumps on every mount, so a restarted
   instance's first publish is never absorbed by the previous instance's last.
7. **Log prefixes.** Connection-layer lines are the upstream instance's
   `mcp-client(<server>):`; the plugin's own lifecycle/diagnostic lines use
   `mcp-scope(…)` (and `mcp-scope(<server>):` in seats), so smoke logs can
   assert both.
8. **Semantic choices validated by tests**: after `agent/disposed` only
   bookkeeping is dropped (scope-layer entries are owned by the agent ctx's
   fiber — verified by disposing the scope ctx); disposers are only invoked
   while the agent is still live (`agents.get(id) === agent`); capture
   notifications are contained and never throw into an upstream registration
   path.
9. **One verified generation.** The dev tree pins dsh `0.4.0-alpha.1`,
   Cordis `4.2.2-alpha.4`, `cordis-plugin-loader` `1.2.2-alpha.4` and
   schemastery `~3.20.2-alpha.4`. The dsh peer range is `^0.4.0-alpha.1`.
   `verify:package` compares all dsh peers, direct pins and lockfile entries
   against the MCP client pin. CI checks the same exact CLI version for smoke.

   - The [upstream MCP packages](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.4.0-alpha.1/packages/mcp)
     kept their runtime contract across this upgrade. The official instance
     owns transport, SDK, OAuth and tool definitions. The plugin replays
     definitions as supplied, including the new `host` execution context.
     `src/upstream.ts` memoizes a successful import. A missing client peer
     degrades to `failed{load}` and remains retryable.
   - Web still mounts a host-wide `mcpManager`. Its experimental Connectors
     import targets that namespace. The browser supports a local review step
     for those client formats (§6), preserving workspace isolation and the
     read-only Host tab.
   - M0 verifies installation, settings and tool sync across a restart.
     M1 waits for session snapshots over the remote mux and checks five
     model turns on the loopback `/v1/messages` endpoint. The enabled
     workspace must advertise both fixture tools. The disabled one must
     advertise neither. An unassigned session in the same directory
     must also advertise neither. The last two turns
     reverse the switches in the original sessions. Missing requests fail the run.

   `@deepseek-ai/dsh-mcp-resources` remains an optional peer: its absence only
   removes the shared resource tools (the capture/replay path degrades to no
   provider). The 2.0 client's hand-rolled `tools/list` pagination,
   repeated-cursor guards and legacy `toolResult` normalization are gone with
   that client; `listMaxPages` (default 64) is the non-converging-cursor
   defence, owned by the mounted instance.
10. **Two bounds kept.** `DEFAULT_MAX_SYNC_TOOLS` (2000) caps one server's
    captured eager generation because `listMaxPages` bounds PAGES and not
    items: 64 pages × 1000 tools would otherwise drive unbounded per-agent
    registration fan-out (SEC-05). Hitting the cap trims-and-flags instead of
    refusing the sync, and the on-demand mode is not forced through it. It is
    this plugin's own control, not SDK duplication.
11. **Cleanup guard replaces the plugin's old close discipline.** Upstream owns
    transport close semantics now (including the 2.0 client's `mode: 'auto'`
    era negotiation, which spawns a disposable sibling process per stdio
    connect and reaps it before the caller's transport starts — visible in the
    smoke transcripts). The plugin's own guard is the `McpCloseResult` merge
    (`failed{cleanup}`, `configured:false` orphan row, remount blocked; recovery:
    §5(h) I5) (D6).
12. **Two optional consumers, captured then replayed per agent.** The mounted
    instance contributes a literal `mcp:<serverName>` system-prompt section at
    the centrally allocated `MCP_SERVERS` order, and an `mcpResources`
    provider so the service-owned `list_mcp_resources` /
    `list_mcp_resource_templates` / `read_mcp_resource` tools can reach that
    server. The applier replays both into each ENABLED agent's own
    `systemPrompt`/`mcpResources` scope, once per epoch; a composition without
    those services degrades to a no-op. The section carries the server's
    `initialize` instructions (attributed, `interpolate:false`, capped by
    upstream at `maxInstructionBytes`, default 32 KiB) and is retracted on
    epoch change/gate close/teardown/give-up — revoking the tools while leaving
    the prose up would keep telling the model to call `mcp__<server>__*` names
    that no longer exist. The provider's declared-capability gate and error
    path are upstream's (an undeclared `resources` capability answers an empty
    page and never asks the client).

### Remaining risks

- The full plugin `apply` (Config + manager inside one real composition with
  the actual dsh-base service stack) is not exercised by the unit suites alone —
  its pieces are (settings spec resolves the Config schema and the live-field
  contract; `upstream-mount-gate` drives production modules end to end over the
  stdio fixture; the agents/applier specs drive the real gate). The M0/M1 smoke
  (a real 0.4.0-alpha.1 anchor instance) remains the true end-to-end gate, and
  M0 exercises the settings write → volatile commit → reconcile → connect path
  through the real settings RPC.
- `dsh-system-prompt` is a devDependency because the host suites mount the
  real service; the old cross-line matrix once added `dsh-atomic-write` /
  `dsh-home-paths` and required `--legacy-peer-deps`. The tree now pins the
  whole `@deepseek-ai/dsh-*` set to `0.4.0-alpha.1` and the flag is gone.
  `dsh-settings-file` was dropped with the 0.1.7 move.
- `tests/fixture/{mcp-fixture-server,oauth-auth-server}.mjs` child processes
  rely on repo `node_modules` resolution (spawned with `process.execPath` from
  the repo cwd); moving either fixture would break the mount/seam and OAuth
  acceptance specs.
- OAuth's real browser flow cannot be scripted in jsdom: the acceptance suite
  drives the official flow against an in-process fake authorization server, and
  the actual popup/browser callback is covered by the recorded scripted Chromium
  harness (see `docs/acceptance.md` §Gate evidence), not by jsdom.

### (d) 0.0.3 — runtime status, manual control, timeouts (wire v2 at 0.2.6)

- **Carrier choice.** The status/actions ride `ctx.connection.fetch.register`
  (`/api/mcp-scope.status|action|tools|imports`), the same seam the official
  `/api/present.host` (`dsh-client-ui-deliverables`) and `/api/session.export`
  (`dsh-session-log-export`) routes use, registered through a nested
  `ctx.inject(['connection'], …)` so a headless host never mounts them. A custom
  Remote namespace was rejected: the client assembly's namespaces are a
  compile-time selection this plugin cannot extend, and a custom RPC channel has
  no in-tree usage. Riding `/api` also means the chamber gateway's reverse
  proxy, Host/Origin fence and browser auth apply unchanged.
- **Frozen wire vocabulary** (`src/shared/wire.ts`, zero imports; the browser
  re-exports it): four routes (status/action/tools + the additive read-only
  imports route); `v: 1`; nine phases (`connected`,
  `connecting`, `reconnecting`, `waiting-credentials`,
  `waiting-authorization`, `failed`, `stopped`, `disabled`, `unknown`);
  fourteen fixed `error.code` values (`gave-up`, `reconnect-disabled`,
  `generation-stuck`, `forbidden`, `timeout`, `spawn-failed`, `protocol`,
  `connection-failed`, `load`, `cleanup`, `conflict`, `config`, `seam`,
  `invalid-credential`); the token-free authorization attempt view (seven
  attempt phases, five `authReason` values); tool-list mode
  `definitions|catalog`. The host projects the upstream `McpConnectionStatus`
  onto this union and degrades an unknown future variant to a fixed
  `failed{load}` (never a healthy phase); a whitelist drops any upstream
  reason or attempt phase it does not know.
- **Snapshot shape.** Per server: `name`, `phase`, `configured`,
  `toolCount`, `attempts`, `maxAttempts`, `nextRetryAt?`, `connectedAt?`,
  `syncedAt?` (host-sourced: set when a capture generation is published),
  `authReason?`, `authorization?` and `error?: { code }`. `?server=NAME`
  projects exactly the same entry shape; a name outside
  `SERVER_NAME_PATTERN` keeps the shared `400 bad-request` envelope, an
  unknown name answers `ok:true` with an empty list, and an omitted/empty
  parameter keeps the untouched full view (so one card refreshes itself without
  re-reading the table). A removed row whose teardown is unconfirmed stays as a
  `configured:false` orphan row.
  The action-lifecycle additions are optional: `lastAction` on every row,
  `actions` (cap 8) on `?server=` views, and `chain` on the full view.
- **Error text never crosses the wire.** Routes carry ONLY a fixed
  host-generated `code` (plus a fixed message for business failures); the
  raw/sanitized transport text stays in the host log. The earlier
  `***`-redaction approach was removed: remote bodies (which the SDK embeds in
  errors) can echo a credential in an encoding the substring pass cannot catch,
  and "no secret in any response" is only enforceable by never sending the text.
- **Additive read-only import contract (`GET /api/mcp-scope.imports`).** The
  fourth route is read-only and mounts on the same carrier (no carrier → not
  mounted; no-store; fixed envelope; never throws). Query/path/body inputs are
  rejected with `bad-request` 400; no client-controlled paths or env names are
  accepted. Success payload is
  `{ ok:true, value:{ v:1, workspaceIds, sources } }` in `IMPORT_SOURCE_KINDS` order.
  The host returns Codex, Claude Code, Kimi Code, ZCode, Antigravity, Cursor,
  VS Code and OpenCode. The browser also accepts the original two-source
  response during a staggered plugin update. `workspaceIds` is the complete deduplicated
  `workspaceRegistry.list()` snapshot (including 0-session workspaces); a
  registry/getDoc/reservedRuntimeNames read failure is `unavailable` 503, while
  a legitimate empty array is `[]`. Response shape/size caps are `too-many`
  413; internal structural failures `internal` 500; route statuses are asserted
  in `import-route.spec.ts` (the four-route registration is also covered in
  `routes.spec.ts`) and never 404 (so the browser's scan call can degrade an
  old-host 404 to fixed `unavailable` without killing the cached base for the
  other three routes).
  **DTO/limits.** `ImportSourceView` is `missing`, `unreadable` with
  `access|syntax|limit`, or `read` with `servers: ImportItemView[]`.
  `ImportItemView` = `{ id, digest, name, project?, disabled, blocked?, definition? }`;
  blocked items carry no definition; `name`/`project` are sanitized code-point-
  safe display strings (≤128/≤512 UTF-8 bytes, ellipsis counted) and `id` is a
  fixed 36-char bounded hash (raw source name/project/id values never ride the
  wire; the bounded allowlisted definition/workspaceIds exception is described
  above); `digest` is HMAC-SHA256 over canonical `[id, definition, disabled,
  blocked]` with a random 32 B key held by the single importer created in
  `apply` (stable across scans and route re-registration of that injected
  importer; a rebuilt importer invalidates old picks).
  `ImportDefinitionView` is stdio `{ transport:'stdio', command, args?, cwd? }` or
  `{ transport:'streamable-http', url }` with final normalized values (trimmed
  non-empty command/url; Codex cwd trimmed, Claude project-local cwd = project
  verbatim; empty cwd/args omitted). Frozen caps: file 4 MiB; name 32 ASCII;
  path/project 512 B; command/cwd/url/arg 4096 B; args 128; definition canonical
  16 KiB; item canonical 20 KiB; detail 128 B; 128 items/source, 256 total;
  response 8 MiB; workspaceIds 1024 × 256 B; scan budget 15 000 ms. Over-limit
  definitions are blocked `limit`, never truncated; source path is display-only
  bounded/truncated. `ImportErrorCode` is `bad-request|unavailable|too-many|internal`;
  `ImportSkipCode` is `gone|changed|blocked|name-taken|invalid|duplicate`;
  `ImportBlockKind` is `already-imported|app-entry|template|directory|credential|transport|environment|entry|name-invalid|reserved|name-taken|limit`;
  `detail` is a closed bounded vocabulary (fixed field names including
  command/url/args/arg/cwd/type/environment_id/enabled/project/definition/item,
  safe environment id ≤64 B, or bounded holder display) and never contains raw
  commands/URLs/file text/env/header/secret/parser/OS text (canary-tested).
  **Blocked priority (first match):** source read states; `entry` structural/
  field-type/command+url; `transport`; `entry` missing-field/args/URL/project;
  `app-entry`; `environment`; `template`; `credential`; `name-invalid`/
  `reserved`/`name-taken`; `directory`; `limit`. Rules are upstream-rc1 based
  with deliberate stricter choices (Codex explicit type compatibility,
  command+url rejection, URL query/userinfo/fragment/control/inline-credential
  rejection, `${...}` templates, args whitespace/empty, exact-only names,
  complex-combination priority deviations) recorded in §8 and acceptance.
  **No write/connection on scan.** The host reads files only; the browser
  `ScanResult` never exposes raw host text (`ok:true,value` or `ok:false,code`).
  The result/controller contract is `ImportServerInput = { id, name, definition }`
  with `ImportResultView` discriminated on `imported|skipped` (skipped requires
  `ImportSkipCode`; imported carries no code) and `ImportSaveOutcome` (atomic
  `ok:true { results, enabledWorkspaces }` or top-level `ok:false reason` with
  optional `uncertain`); there is no per-item failed state.
- **Seven actions** (POST `/api/mcp-scope.action`). Six are serialized on the
  target server's scheduler lane (settings changes are coalesced intents on that lane):
  `connect` (clears the manual-stop latch),
  `disconnect` (latches by definition fingerprint and revokes first),
  `restart`,
  `authorize`, `cancel-authorization` and `sign-out` (sign-out ordering is
  retire → disposeOwner → unmount → `deleteRecord` → mount; an unconfirmed
  cleanup keeps the grant and reports `failed{cleanup}`. The sign-out bypass
  opens only for a non-absent latch whose EVERY merged cause is `owner-budget`;
  it is re-checked at lane start and immediately before `deleteRecord`, and the
  unmount reuses the seat's cached stop even after `rec.instance` was cleared,
  so a retry never deletes a grant over an unconfirmed instance close). `test`
  runs off the
  lanes as a read-only probe (a connected generation is reported without a
  second connection; otherwise a throwaway seat-host probe); its fixed codes
  include `oauth-required`. Every action has a per-kind reply budget measured
  from handler entry (30 s default, `test` 40 s, `authorize` 35 s; hard ceiling
  40 s, below the chamber gateway's 45 s non-long-RPC window): a reply timeout
  answers `504 {code:'timeout'}` while the action itself may still run. Business failures map
  to 400/404/409/500 (`oauth-not-configured`/`oauth-unavailable`/`oauth-busy`,
  `stale` and config/load: 409; `oauth-failed`: 500; the internal
  `oauth-cleanup` error maps to the wire `cleanup` 409 — the 500 entry is legacy
  only and is not produced by the current mapping).
- **Manual stop.** `manualStopped` is keyed by the definition fingerprint: a
  reconcile with an unchanged definition leaves the server off, while a changed
  definition or `connect()` clears the latch. Disconnect unmounts with the
  tools revoked immediately.
- **Capture/cleanup guards.** A stuck generation maps to `failed`
  (`generation-stuck`); an unconfirmed teardown maps to `failed{cleanup}` and
  blocks remounting (`mergeCleanup`; recovery: §5(h) I5);
  `toolList` answers `not-connected` unless the live generation is connected
  and the response carries `total` next to `truncated`; on-demand servers
  answer `mode:'catalog'` with an empty `tools` list and the offered count.
- **Prototype-safe sparse maps.** `pruneDisabled`/`renameDisabledKey` build
  their results with `Object.fromEntries`, so a literal `__proto__` key stays
  an own entry instead of mutating the prototype.
- **Test coverage.** `tests/host/routes.spec.ts` (four-route envelope, status
  codes, action union, no-store/no-token rules, 409 mapping),
  `tests/host/status-mapping.spec.ts` (every `McpConnectionStatus` row, filter
  byte-identity, catalog mode, unclosed-generation guard, and the official-plane
  fleet projection: unavailable/degraded reads, structural read, entry
  validation, cap and wire canary),
  `tests/host/upstream-lifecycle.spec.ts` (manual-stop latch, mount/unmount,
  cleanup guard rows), `tests/host/oauth-authorization.spec.ts` (credential
  keys, wire mapping, owner/registry and manager integration),
  `tests/host/import-route.spec.ts` (scan rules/blocked
  table/canary, route status/DTO/importer lifecycle, real-manager
  reconcile→seat/applier capture publication, import helper/env-reader
  coverage) / `import-gate.spec.ts` (runtime dependency gate),
  `tests/client/{import,controller,runtime}.spec.ts` /
  `import-dialog.spec.tsx`, and `tests/acceptance/import.acceptance.spec.tsx` /
  `tests/acceptance/import-rules.spec.ts` (black-box route/controller/dialog
  suites plus real applier/ToolRuntime checks for live-session/all-workspace/
  future-workspace/removed-root and manager-action/credential zero-write
  assertions, shared rules and paste regression; the dialog uses the in-memory
  `FakeScope` from `tests/support/settings-scope.ts`, the real-applier test
  applies controller overrides directly, and real manager reconcile is covered
  in import-route).

### (e) Deployment base path (browser half)

The four runtime routes are same-origin in a plain `dsh web` document, and the
store used root-relative paths on that assumption. The chamber desktop breaks
it: the shell serves the UI document from its own origin while the dsh server
listens on another port and is reachable only through the per-instance proxy
prefix (`/api/i/<instanceId>`). A root-relative request therefore hit the
shell's static layer, which answered `404 {"error":"not_found"}`, and every card
degraded to an unknown state.

Measured on the running chamber build (2026-09-15): the document injects NO base
global (only `__DSH_BOOT__` / `__DSH_CONNECTION_RECOVERY__`) and the UI runs in
the shell's own top-level document at `/` — there is no iframe. The prefix is
therefore derived from the SERVING DOCUMENT: its pathname when it is itself
served under the proxy, otherwise the newest same-origin resource URL in the
performance timeline (this plugin's own bundle is fetched from
`/api/i/<id>/plugins/…`). `window.__DSH_BASE_PATH__` is still honoured first
when a deployment publishes it.

**Re-measured on 2026-09-16, and the document-derived signals are not enough in
the chamber** (the release-0.1.0 build shipped with this panel blind again: every
card `状态未知`, the header's Refresh doing nothing). In that shell the assets are
root-relative too — `/plugins/…` with `<base href="/">`, not
`/api/i/<id>/plugins/…` — so neither the pathname nor the resource timeline
names the instance, and the root-relative request is answered by the static layer
with `404 {"error":"not_found"}` again. Two further signals close it:

1. **The shell's own service.** The chamber's entry plugin `provide`s
   `chamberBasePath` (`/api/i/<instanceId>`) to the client plugins it mounts, so
   the store reads it through a `shellBasePath` accessor (absent in a plain
   `dsh web` context has no such service at all), read through cordis's
   non-throwing accessor: a bare PROPERTY read of a service no fiber provided — and
   that this fiber never declared in `inject` — THROWS
   (`cannot get property "X" without inject`, the semantics `src/client/index.ts`
   itself documents at §10), so it would have aborted the first refresh before a
   single request and left a plain `dsh web` deployment worse off than before the
   fix. `ctx.get(name)` returns the value or `undefined` and is what the shell's
   own plugins use; the value must also look like `/api/i/<token>` (a dotted id
   would be normalized by the browser into a different path). The live shell answer
   is put ahead of every sniffed value AND of any recovered prefix.
2. **One guarded recovery.** When NO candidate answered with this plugin's wire
   envelope, the store asks the shell's same-origin connections projection
   (`GET /api/connections`) which instance is on screen, validates the id as a
   plain token, and retries once with `/api/i/<id>`. It is bounded: at most two
   probes per store, and ONLY the caller that starts a probe spends budget (a
   concurrent caller joins the probe in flight). An explicit refresh re-arms the
   budget, and `connection/reset` drops the dead-base cache, the recovered prefix
   and the budget too, because a new connection generation means the previous
   answers prove nothing. It runs only
   after a route-missing 404 (so no request is ever delivered twice), concurrent
   callers join one probe, and a cross-origin or origin-less document is never
   probed. A plain `dsh web` deployment that serves the routes answers on its
   first candidate (one root-relative request); one that does not degrades through
   the same bounded probe, once per store unless a refresh re-arms it.

The store resolves that prefix per call and tries it in order: with a LIVE shell
answer, ONLY that base and the root origin (the shell names the instance on
screen, and any other prefix could be a different one); otherwise the FRESHLY
sniffed document base, then a recovered prefix, then the remembered base, then
the root origin; and once the shell has named an instance it stays PINNED for
that connection generation, so a shell that stops answering narrows the panel to
that instance plus root rather than letting a stale or sniffed prefix serve
another one (a live page can switch instance,
and a base that still answers would silently serve the OLD instance — a recovered
prefix is dropped the moment the shell reports a different one, and when it stops
answering route-missing it is dropped so the next attempt may re-discover). Only an **origin-level 404 that carries no
plugin wire envelope** falls through to the next candidate — a transport error,
an auth refusal or a business failure would repeat identically, and a POST must
never be delivered twice. The base that answered is remembered and re-validated
on every call, so a stale guess self-heals. A value is accepted only when it is
a rooted same-origin path (absolute URLs would violate the shell's
`connect-src 'self'`), and an absent/unsafe value leaves the plain topology on
its single root-relative request. Version skew is safe in both
directions: an older host ignores `?server=` and answers the full view, which
the per-server merge folds correctly.

### (f) Registered-tools notice (conversation lane)

The plugin registers MCP tools into an agent's scope as ordinary tool schemas
(priced under "Tool definitions"), and on a host that provides the allocation key
it publishes a server's own `instructions` as a literal prompt section — but
neither told the user, in the conversation, which MCP servers and tools the
session had been given. This notice closes that gap as a UI hint — derived, never
written — through the platform's own seams rather than a new channel:

- **Why nothing is written**: a private REQUIRED session event would be
  required-on-read. The persisted envelope's `ignorable?: true` marker is the
  only admission a reader honors for a type it does not know; an event appended
  WITHOUT that marker makes `validateStoredEvents` refuse the WHOLE log,
  including for the harness that wrote it (out-of-repo plugin types are outside
  the build-generated `KNOWN_SESSION_EVENT_TYPES` set by construction), which is
  why the earlier `mcp-scope/injected` revision made the session unreadable to
  every reader. Upstream DOES expose a writer — `appendPluginRecord` (present
  on the 0.2.2 line and the current 0.4.0-alpha.1 line; absent from 0.2.0-rc.1)
  — but this notice deliberately does not persist: it is a derived hint that
  needs no log entry, plugin records are best-effort across format migrations
  (the owner validates restored data, and a V3→V4 migration can re-home an
  unknown V3 event into the `plugin:` namespace), and a write path would owe a
  feature-detect and format-migration story even on the single declared line. Upstream
  rationale:
  `.agents/notes/implemented/architecture/2026-08-30-retain-ignorable-external-session-events.md`.
- **Source**: the two model-facing shapes ONE request can carry MCP tools in,
  both read from the harness's own events — the union is the registered set,
  whichever presentation produced it. `request/header.tools` is the tool array
  of a NATIVE presentation, so its `mcp__…` names are what that request's tools
  field carried; the rendered system prompt (via the Chat lane's own
  `system-message` Context, the same lookup its `request-prompt` definition
  performs) is where a `ptc` presentation declares the same tools, because under
  `ptc` the header lists only `run_code`. The row is therefore truthful (it
  names every MCP tool the request exposed), durable (it survives a reload from
  the stored log), and costs the session log nothing.
  `src/client/injection.ts` owns the extraction (the `mcp__` contract's own
  `[A-Za-z0-9_-]` alphabet, maximal run after the prefix — a public name is never
  split), the projection (grouped by longest-configured-prefix ownership, the
  same rule the tool-row lane uses, treated as a SET so a `both` presentation
  cannot double count) and the defensive payload reader; it carries the public
  NAMES each server contributed, not only the counts, bounded per server by
  `INJECTION_NAME_LIMIT` (256 — the transcript lane's own cap) with the
  remainder reported in the expanded body.
- **On-demand catalogs.** An on-demand server exposes only the loader tool
  (`mcp__<server>__load_tools`), not its tools' public names, so the notice also
  parses the catalog section the mounted client renders into the system prompt.
  SECURITY: tool DESCRIPTIONS render into the same prompt, so a section is
  accepted only when its heading starts a line, names a legal server name, and
  the first non-empty line below is the client's EXACT loader sentence naming
  THAT server; the catalog is then honored only for a configured server actually
  in `toolLoading: 'on-demand'` mode. The loader tool is never counted as a
  catalog tool; the entry carries the catalog size plus a bounded RAW-name list,
  and the row renders the catalog under its own disclosure.
  With MCP OFF by default (§3), a session whose workspaces enable nothing
  exposes no MCP names, so the notice renders NO row there by design: the
  settings section is the surface that reports the off state, and the row appears
  the first time a request carries registered tools.
- **One row per CHANGED set**: `src/client/injection-row.tsx` registers a
  `ConversationNodeDefinition` on `ctx.uiConversation.events` — the same seam the
  Chat lane's own `request-prompt` definition uses for `request/header`. Every
  header owns a Context whose id is its own seq, so a bounded window can never
  produce a second `start` for one id; `start` compares its set against the
  nearest predecessor Context of this kind, so a re-sync with the same tools
  renders no node while a real change adds one line where it took effect.
- **Render**: one disclosure row in the shipped conversation-row chrome — the
  form the system-prompt card and the injected-context rows use: a 24px head
  with the plugin's own plug glyph, a hover/open chevron swap and the localized
  title ALONE (no source, no count: that is bookkeeping until asked for),
  expanding (click, or Enter/Space) into the shipped 141px code-block scrollport
  whose first line names every source and its count (`injection.entry`, or
  `injection.catalog` — "<name> · N catalog tools" — for an on-demand source)
  and whose remaining rows give each source its own disclosure over its public
  tool names (raw catalog names for a catalog source). No shipped component is imported — the
  built client bundle may require nothing but react — so the geometry is
  reproduced in `src/client/styles.ts` against the same `--dsw-*` tokens, and it
  scales like the shipped rows do: the head, leading box and glyph add
  `--dsh-content-font-delta` and the labels defer to
  `--dsh-content-font-size-secondary`, so a non-default content-font setting
  cannot knock the row out of line with the cards next to it. The
  row is positioned as a header for the model-facing input that follows it: a
  hair BEFORE the system-prompt card that opens the request's step (mirroring the
  anchor the Chat lane's own `request-prompt` definition gives that card — the
  turn start for a first step, the step start afterwards). The card, the user
  message and every auto-injected context row follow it, and the header event
  that names the tools is the LAST event of that assembly; a window with no
  resolved step location falls back to the header's own neighborhood.
  Registration is behind a nested `ctx.inject(['uiConversation'])`, so a host
  without that service stays fully functional; malformed payloads render
  nothing instead of an error.
- Two client modules join `dsh.client.inject` for this
  (`dsh-client-ui-chat`, `dsh-client-ui-conversation`).

### (g) Landed architecture A (0.2.6 line, extended at 0.2.7)

**Status: LANDED at `0.2.6`; 0.2.7 adds the read-only official-plane ledger (Host MCP tab), long-poll status refresh and probe diagnostics; 0.2.8 adds runtime action liveness (§5(h)); 0.2.9 fixes the post-0.2.8 lifecycle issues and hardens the release gate.** This section is the authoritative
description of the shipped architecture; §4 and §5(c) describe its runtime
consequences, and §5 lists the module inventory. User-facing limitations:
`docs/acceptance.md` §"Known limitations".

**Decision.** The plugin no longer owns a connection layer. Every configured
server is a **seat child fiber** — one fiber per DEFINITION, not per connect —
which isolates `tools` / `systemPrompt` / `mcpResources` / `credentials` /
`mcpClientHost`, provides four **capture-only façades** over those isolates,
constructs ONE private `McpClientHost` (under the credentials isolate, so the
OAuth owner resolves through the façade) and mounts one official
`@deepseek-ai/dsh-mcp-client` instance through it. The mounted instance owns
transport, credential templates, reconnect/backoff, generation swap,
instruction `replacement`/`retirement` semantics, resource providers and the
OAuth grant read/refresh/redaction. The plugin keeps the document, the
per-workspace gate, the settings UI, status/actions, the OAuth *attempt* flow
and the transcript/notice lanes.

**Module responsibilities (host half).**
- `manager.ts` — orchestrator and lifecycle owner: document→records diff,
  seat/instance mount/unmount, capture coalescing/publication, status
  projection, conflict/cleanup guards, the seven actions (six on the target
  server's lane, `test` off-lane), the OAuth lifecycle port and the per-server
  scheduler lanes (settings changes are coalesced reconcile intents on them).
- `server-fiber.ts` — the seat: isolation + façades + private-host creation
  inside one child fiber; exposes mount/capture/reset/disposeSeat/
  authorization/probe/disposeSeat. Its `apply` never mounts (activation order).
- `facade.ts` — capture-only services and `CaptureStore`; the snapshot is
  `{tools, sections, resources, truncated, version}`. The whole capture set is
  owned by ONE store-level seat effect installed in `createFacades` (upstream
  discards some registration disposers, so per-registration effects would
  accumulate): captures survive a registrar fiber ending, clear when the seat
  unloads, and notify the manager on change/removal. `ToolsFacade.get` is fail-closed;
  `replayCapturedContext` is the applier's only context path.
- `upstream.ts` — the only import of `dsh-mcp-client`: memoized dynamic load
  (a failed load is not cached), structural `McpClientHostLike`
  (`validate`/`mount`/`probe`/`authorization`), definition fingerprint,
  mount/dispose helpers. The old tree's adapter use is gone.
- `host-config.ts` — the ONLY document-row → upstream `ConfigInput` adapter:
  upstream-named fields, legacy `envKeys`/header-row/`timeoutMs` translation,
  the `${credential:REF}` template parser/emitter, the row's persisted (or
  legacy-derived) OAuth credential key with its plugin-namespace check, and the
  single `host.validate` call whose result mount/probe/authorization reuse
  until the definition changes.
- `oauth-authorization.ts` — O2: credential-key helpers, token-free wire
  mapping, the owner wrapper over `host.authorization(config, changed)` and the
  registry behind `authorize`/`cancel-authorization`/`sign-out`.
- `agents.ts` (+ `delegation.ts`) — the ONLY per-agent fan-out: tool
  registrations, per-epoch context replay, on-demand loaded-tool bookkeeping/
  admission, delegation narrowing, revoke-on-gate-flip.
- `routes.ts` + `shared/wire.ts` — the frozen status/action/tools/imports contract.
- `index.ts` — activation: instance reservation, manager creation, boot
  diagnostics, route mount, initial reconcile, live-config listener and
  settings auto-page suppression.

**Seat lifecycle sequence (measured; `tests/host/upstream-mount-gate.spec.ts`
drives production modules end to end).**
1. `reconcile()` runs as a coalesced per-server reconcile intent on that
   server's lane and diffs the live document against the tracked records.
2. A new/enabled server: `ensureSeat` → `createServerSeat` starts the seat
   child fiber (`ctx.plugin(seatPlugin)`) and awaits it; the seat `apply`
   isolates the five labels, installs the façades, constructs the private
   `McpClientHost` and publishes its lifecycle handles — then RETURNS without
   mounting. (A service of a still-loading provider is not resolvable, and
   awaiting `instance.ready` inside `apply` would deadlock activation.)
3. The manager resolves the ONE upstream `Config` for the definition
   fingerprint (`host-config` → `host.validate`) and calls
   `seat.mount(config)`.
4. The instance's `ready` promise settles; the manager attaches the status
   observer and marks the record `attached`. Capture publications are held
   until then so a restart cannot publish a half-registered generation.
5. The instance registers tools/sections/resources through the façade services;
   each net change notifies the manager synchronously, which schedules ONE
   coalesced microtask publish of `{epoch, capture}` to the applier.
6. Status changes project onto the wire; on `connected` the seam canary
   compares the eager capture count with the instance's `toolCount` and
   degrades a mismatch to `failed{seam}`.
7. Stop/removal: user-visible stops/removals revoke the published tools FIRST,
   then the instance is disposed (its `McpCloseResult` merged), then the
   seat/owner retire (sign-out alone retires the owner before the instance,
   per O2). Restarts and definition changes follow the same revoke-first rule
   so a failed remount cannot leave a dead generation's tools visible. The record
   status is cleared at revoke/detach, so the wire never keeps `connected` for a
   revoked generation (a manual disconnect projects `stopped`; a restart or
   definition change projects `unknown` until the new mount seeds `connecting`).
   A confirmed teardown drops the record; an unconfirmed one latches
   (`failed{cleanup}` + `configured:false` orphan row; recovery: §5(h) I5). A
   definition change remounts on a fresh seat (new epoch) and retires the
   previous OAuth owner.
8. Plugin teardown: `oauth.disposeAll()` → every instance unmount + seat
   disposal → `applier.dispose()` (revokes live registrations).

**Capture/applier split (the one-way data path).** upstream registration →
façade capture → `CaptureSnapshot` → manager coalescing → applier:
per-agent-scope tool registration, section/resource replay, idempotence
`(epoch, capture.version)` with a monotonic floor. The applier is synchronous
and total; failures are contained to the logger. Enablement is the only gate;
the capture is capped at `DEFAULT_MAX_SYNC_TOOLS` (2000, truncate-and-flag,
seam-exempt) and never fans out from the façade.

**OAuth O2 data flow.**
1. A configured http+OAuth row (the `oauth` block's presence enables
   authorization; refused for stdio and beside an `Authorization` header)
   gets its seat + one resolved config lazily — an enabled row at reconcile time,
   a globally disabled row only when the authorize action needs it — while
   manually stopped; only the instance mount is gated.
2. `authorize(name)` = action route → manager (serialized) → ensureOAuthBinding
   (provision the seat/config when missing) → registry `authorize` → a cached
   owner per (serverName, definition fingerprint) creates
   `host.authorization(config, changed)` lazily on the seat's private host.
3. The official flow owns PKCE/DCR, the `webserver/request` callback listener
   and the grant-commit effect on the seat fiber; the attempt view is projected
   token-free (id, phase, authorization URL only while `waiting-browser`).
4. The manager waits OUTSIDE the lanes (bounded ~5 s) for
   `waiting-browser`/a terminal phase and returns the view, so the browser
   opens the page from the action response without polling; the grant commit
   reaches the browser as `credentials/record-updated` and the store refreshes
   silently.
5. Grants live in the credentials domain under the row's key (persisted for
   new rows; legacy rows derive `mcp-client/mcp-scope-<sha256(serverName)[:16]>`);
   an explicit `oauth.credentialKey` must stay in this plugin's
   `mcp-client/mcp-scope-*` namespace, but that is a HOST rule: `validateDoc`
   checks only row-level grammar, so a foreign or duplicate key leaves the
   document editable. Mount/probe/reconcile project `failed{config}` (OAuth
   actions answer `config`) and the foreign record is never read or deleted by
   the plugin; the editor detects it on load in EDIT mode only (an Add mints),
   shows the fixed migration notice and re-derives the key on save. The mounted
   instance reads/refreshes/CAS/redacts them and retries itself on the update
   event. The
   plugin never reads a grant and only ever DELETES the record on sign-out.
6. `sign-out` = retire → disposeOwner (bounded, cleanup-confirmed) → unmount →
   `deleteRecord` → mount; an unconfirmed cleanup keeps the grant, answers the
   fixed cleanup 409 (the internal `oauth-cleanup` error maps to wire `cleanup`)
   and retains `failed{cleanup}`. A new `authorize` is refused
   while an owner disposal is unconfirmed. The quarantine bypass opens only for
   a non-absent latch whose EVERY merged cause is `owner-budget`; it is
   re-checked when the lane job starts and again immediately before
   `deleteRecord`, and the unmount reuses the seat's cached stop even after
   `rec.instance` was cleared, so a retry cannot delete the grant over an
   unconfirmed instance close. Any other latch (instance/upstream-unconfirmed,
   absent row or a mixed cause) answers the fixed cleanup 409 and keeps the
   grant. Known residual of the intentional recovery channel: after the grant is
   deleted, a still-live owner/instance's late refresh may re-create the record;
   the next sign-out/cleanup handles it. The wire
   carries only the frozen attempt view + five reason enums; upstream text never
   crosses it.
7. Availability: `authorization` + `webServer` must be mounted (else the fixed
   `oauth-unavailable` code). OAuth requires HTTPS or loopback HTTP and a
   browser that can reach `webServer.getOrigin()`.

**Wire/status vocabulary (frozen; `src/shared/wire.ts`).**
- Phases (9): `connected`, `connecting`, `reconnecting`,
  `waiting-credentials`, `waiting-authorization`, `failed`, `stopped`,
  `disabled`, `unknown`.
- Error codes (14): `gave-up`, `reconnect-disabled`, `generation-stuck`,
  `forbidden`, `timeout`, `spawn-failed`, `protocol`, `connection-failed`,
  `load`, `cleanup`, `conflict`, `config`, `seam`, `invalid-credential`.
- Authorization reasons (5): `missing`, `expired`, `binding`, `rejected`,
  `scope`. Attempt phases (7): `starting`, `waiting-browser`, `exchanging`,
  `committing`, `authorized`, `cancelled`, `failed` (+ a fixed
  `failure` enum: `timeout`, `cleanup`, `rejected`, `failed`).
- Actions (7): `connect`, `disconnect`, `restart`, `test`, `authorize`,
  `cancel-authorization`, `sign-out`; action failure codes: `bad-request`,
  `not-found`, `not-connected`, `disabled`, `conflict`, `stale` (a retried/queued/joined
  action whose bound definition changed; HTTP 409, retry with a NEW action id),
  `cleanup`, `load`, `config`, the six `oauth-*` codes, `timeout` (the route
  reply deadline, HTTP 504) and `internal`.
- Additive evolution (0.2.x): optional fields only, `v` unchanged. Added
  `actionId`/`outcome` on results, `lastAction`/`actions` on server rows,
  `chain` on the full view, and the `timeout`/`stale` action codes. An old end
  ignores unknown fields; the browser validates every optional field before it
  can reach a render path.
- Tool list: mode `definitions|catalog`; an entry has no `rawName` field at
  all — it carries `publicName` + the capped description, and the raw MCP name
  only ever goes to the server; `total` >= `tools.length` when truncated;
  on-demand servers answer `catalog` with an empty entry list.
- Response envelope: `{ ok, value }` / `{ ok:false, error:{ code, message } }`,
  `cache-control: no-store`, `v: 1` on the status view; routes are
  GET-status / POST-action / GET-tools, `?server=` supported on status and
  tools. Never an upstream message, credential value or token; an attempt id is
  never echoed.

**Behaviour-change ledger (0.2.6 vs 0.2.5).**
1. Connection-layer ownership retires into the mounted instance: the plugin's
   transports, reconnect policy, probe, instruction publishing and
   resource-provider registration are gone; client identity on the wire is the
   official `dsh-mcp-client`, and connection-layer log lines are upstream's
   `mcp-client(<server>):` (plugin lines stay `mcp-scope(…)`).
2. A missing credential ref reports `waiting-credentials` (no connection
   attempt) instead of silently skipping the key; values are re-resolved per
   attempt through the credentials façade, which rejects CR/LF/NUL.
3. The same `serverName` (official plane or another instance) is a hard
   `failed{conflict}` — read-only `ctx.get('mcpManager')?.list()` pre-check
   plus a mount-race error-code fallback — not shadowing and not two
   independent processes.
4. `DEFAULT_MAX_SYNC_TOOLS` (2000) is an eager-capture truncate-and-flag; it
   never refuses the sync, the seam canary is exempt for a truncated
   generation, and on-demand is not forced through it.
5. The tools route marks `mode:'catalog'` for on-demand servers, and a tool
   entry has no `rawName` field at all: `publicName` + the capped description
   only (the raw MCP name is never on the wire).
6. Listing details follow upstream: `cwd:''` when absent, `listMaxPages`(64),
   tool-call 60 s / close 5 s defaults; the **manager** supplies the 30 s startup
   default (the client schema has none), and mount never blocks
   activation (`failOnStartupError` is forced `false`; every server degrades to
   a fixed wire code instead).
7. Reconnect becomes a document pass-through with upstream defaults
   (`enabled`, 500→30 000 ms, 10 attempts): the plugin's fixed-value
   maintenance surface is gone, while the editor still does not expose it.
8. A tool-less server's instruction section and resource provider ARE
   published (the gate is enablement-only, never tool count).
9. A gate flip no longer replays context sections (no replacement/retirement
   noise); only an epoch change replays them.
10. An unconfirmed instance/owner teardown reports `failed{cleanup}`, keeps a
    `configured:false` orphan row and blocks remounting; recovery: §5(h) I5.
11. Status wire v2: nine phases, fixed error codes, the token-free attempt
    view and the catalog tool-list mode; seven actions replace the old
    three-verb action surface (restart/authorize/cancel-authorization/sign-out
    added), with fixed business codes and 400/404/409/500 mapping.
12. On-demand tool loading is a NEW capability: document field
    `toolLoading: 'eager'|'on-demand'`; the mounted instance lists only the
    loader tool and renders the catalog; a loaded tool reaches an agent scope
    only through the façade's fail-closed `get`/`admit` path (workspace gate +
    delegation narrowing, revocable); loaded records survive gate flips and
    same-epoch reconnects and are forgotten on a generation change.
13. OAuth browser authorization is a NEW capability (O2, above): grants live
    in the credentials domain under the row's credential key, flows run through the seat's
    private isolated host, and the plugin only deletes grants.
14. The browser half owns the official `settings.section.icon` seat (the
    `nav-icon.ts` DOM patch is retired), renders the OAuth panel
    (Authorize/Authorize again, Cancel, Sign out after confirmation, copyable
    URL fallback for a blocked popup) and the on-demand catalog hint; its MCP
    transcript row titles the loader tool "Load tools" and, deliberately,
    paints `ABORTED`/`ABORTED_BEFORE_DISPATCH` as `stopped` (amber) while the
    shipped generic row paints them error-red — a user-cancelled MCP call is
    not a server failure.
15. The editor writes the upstream credential forms (`env`/`headers` template
    maps) and exposes startup/close/tool-call timeouts and tool loading plus
    OAuth enable/clientId/scope; the legacy `envKeys`/`{name,ref}` rows and
    `timeoutMs` remain READ-COMPAT only, and an imported document is
    normalized once through `canonicalDoc`.
16. Settings-document downgrade remains NOT promised; import strips the
    unexposed knob fields with a warning.

**0.2.7 additive surface (read-only official plane + diagnostics).**
`src/fleet.ts` projects the official `mcpManager.list()` fleet onto
`RuntimeStatusView.host` (cap 200, fixed phase/code fields, no `lastError`,
cleanup text, attempt id/URL or transport/config fields). The Host MCP tab is
read-only: it never calls probe/restart/authorize/sign-out, never writes the
official settings namespace and never registers a tool. The settings poll no
longer gates on a non-empty document, so a late official plane recovers. Status
refresh adds `GET /api/mcp-scope.status?wait=1..25` (full view only): only
background polling waits; mount/action/Host-tab refreshes are immediate and
abort a pending wait; `waited:true` marks the wait path and an old route falls
back to 10 s; waiters are capped at 64, and the official `mcpManager.watch`
stream (when present) is used only to wake those waiters (no upstream text).
`test` probes globally disabled/
manually stopped rows through a temporary released seat (OAuth/attempt exempt),
accepts bounded `timeoutMs` (≤30 s, inside the gateway's 45 s window)/
`maxPages`/`maxToolNames`, exposes the caps in the server detail's Test options
disclosure, and returns sanitised `durationMs`/`serverInfo` (a connected row
still uses the live count by default; `probe.fresh: true` or any explicit cap
opens a fresh client and is exposed in the Test options checkbox); the custom `maxSyncTools` hidden field
(1..10000, default 2000) overrides the per-server capture cap;
`safeErrorText` redacts URL query/fragment, Bearer/Basic and credential-shaped
assignments in host logs. The workspace gate, per-agent fan-out, capture-only
façades and token-free wire are unchanged.

**Deferred register (out of the 0.2.7 line).** Reconnect editor fields;
`maxInstructionBytes`/`catalogDescriptionMaxLength`/`failOnStartupError` as
editor fields (unknown keys pass schemastery and the normalizer keeps the known
ones for hand-edited documents; the import strips + warns only); mixed
env/header template values (command/args/cwd/url templates and bare token refs
are supported, mixed values reject + warn); retained `configured:false`
rows beyond the cleanup guard (Host process restart only); an official-plane panel beyond the
read-only Host tab (official fleet actions and a full management surface);
`watch()` push streaming (0.2.7 uses a 25 s long-poll on the existing status
route; no event stream); OAuth request/authorization budget / fast-poll / grant
editors; raw-MCP-name exposure restoration (this line carries `publicName`
only); finer error codes.

**The remaining upstream capability differences are feature-positioning
differences** from the per-workspace gate, read-only official-plane ledger,
token-free wire, bounded capture/probe safety caps and local long-poll.
Non-functional divergences are sync work, not positioning cuts.

**Limits the line carries** (the canonical register; user-facing copy in
`docs/acceptance.md` §Known limitations): the same-name hard conflict; OAuth's
callback must be directly reachable by the browser (`webServer.getOrigin()`),
OAuth exists only
on the declared `0.4.0-alpha.1` line and only in compositions that mount
`authorization`+`webServer`; on-demand catalog text may name tools a
subagent's `toolFilter` excludes (eager fan-out is filtered and `admit()`
refuses the load, but the catalog is upstream-formatted); the template support
boundary above; no settings-document downgrade promise; the official-plane Host
tab is read-only (web-app global/ACP management stays official; headless/CLI
has no official MCP manager); long-poll
falls back to the 10 s pull when the wait route is unavailable.

### (h) Action lifecycle & liveness (A+B+C)

**Invariants.** (I1) every runtime action has a client budget and a host reply
budget, so no await can leave the UI pending forever; (I2) transport, queue wait,
execution and response are budgeted separately and queue age is observable;
(I3) actions on one server are serialized on that server's lane while a wedged
server never blocks another server's actions indefinitely (global K=4 saturation
can only delay others within the running jobs' seam caps); (I4) an HTTP result never proves
execution — a received action is reconstructable in-process from `actionId`,
`lastAction`/`actions` and `chain`, and `unknown` is a legal terminal outcome;
(I5) an unconfirmed teardown quarantines that row (`failed{cleanup}`) and is
never remounted in place: a budget-cause latch is released only when the
definition changed AND every abandoned seam proves quiescent, while an
upstream-unconfirmed close or an absent-row latch is terminal until the Host
PROCESS restarts (a plugin fiber reload does not clear the module-level store; a
full module re-import loses it, which is not a supported recovery); (I6) every view
pending terminates in settle, fixed failure, timeout+unknown or unmount; (I7)
`actionId` is bound to (server, action, definition fingerprint) and joins or
replays within the bounded journal; a changed fingerprint is the additive
`stale` 409 whose retry needs a NEW id, and a mutating second execution is
outside the at-most-once window (the client never auto-retries);
(I8) fixed `received/queued/started/settled/failed/abandoned` events and the
`chain` projection make a field report one grep away from a verdict.

**Action route.** `POST /api/mcp-scope.action` measures a per-kind reply budget
from the route handler after the buffered body is decoded: 30 s for
control/teardown actions, 40 s for `test` (the
probe may use 30 s plus a close budget) and 35 s for `authorize` (its start
budget plus the bounded wait). The hard ceiling is 40 s, below the chamber
gateway's 45 s non-long-RPC window. On timeout the route answers
`504 {ok:false,error:{code:'timeout',...}}` and the action may still run (an
in-flight teardown is never cancelled); the losing promise is contained.
`request.signal` reports caller-gone and never cancels a non-cancellable
action. `actionId` is an optional client-minted opaque key
(`[A-Za-z0-9-]{1,64}`); an out-of-grammar key, or one using the RESERVED `host-`
prefix, is a fixed `400 bad-request` and never reaches the manager.

**Scheduler.** Every mutating verb runs as a job on its server's serial lane;
settings changes are coalesced per server (latest-wins intents; the job
re-reads the live document) and at most four jobs run concurrently (a lane
holds at most 16 queued jobs; a queued lane job older than 25 s is abandoned
with a fixed error, and the caller is released when the lane/slot next frees —
the route reply deadline caps the HTTP wait, so a slot held by a wedged job
never becomes a permanent pending reply). A job carries an id and an abandoned flag; every seam
await is bounded by its own seam cap and the work returns after each seam so
the lane advances (waiting for a global slot is bounded by the running jobs'
own seam caps). Seam budgets are SNAPSHOTTED per generation: the seat budgets
(mount/seat/owner) are derived once when the seat is created from the definition
that creates it, and the instance teardown budget once at mount; a later row
edit/removal never re-derives them from the live document. Values: mount
`clamp(startupTimeoutMs, 5 s, 60 s)`; instance/seat/owner teardown
`clamp(closeTimeoutMs + 2 s, 5 s, 60 s)`;
`owner.cancel` 10 s (hard 30 s); `deleteRecord` 10 s (hard 30 s);
`authorizeStart` 30 s (hard 60 s); probe drain 2 s (hard 5 s); plugin dispose
60 s. A teardown that breaches its budget converges to `failed{cleanup}`. ONE
process-wide cleanup store records the fingerprint of the generation being torn
down, a diagnostic cause and a quiescence promise; a changed definition may
release a budget-cause latch only after every abandoned seam confirmed its
cleanup (bounded wait), while an absent-row latch (the row was removed before a
generation fingerprint was known) and any upstream `closeConfirmed:false` stay
terminal until the Host PROCESS restarts. A wake that lands on an already-queued
reconcile intent is remembered (`wanted`) and re-enqueued once after that intent
settles or is abandoned; a wake dropped by the queue deadline or a lane-capacity
rejection is retried with bounded backoff (3 attempts, 50/100/200 ms). The
cleanup-store fingerprint is the mounted definition first, then the definition
that CREATED the current seat (pending/transient seats), then the live row only
as a last resort for a never-bound lease, so a pending-seat budget latch names
its true generation. `beginMount` re-checks the
latch after it drops a stale seat (that teardown may itself have just recorded
one), and the duplicate-key check runs again on every reconcile pass and on
`test`/probe, so a row mounted before another row started sharing its record is
revoked instead of serving the shared grant. That reconcile revoke drops the
INSTANCE only: a seat/owner still present without an instance is left to the
later sign-out/cleanup path (known boundary). The duplicate guard reads the LIVE
row, so a document change between that read and the actual mount can mount once
with the old key; the next reconcile (or a Host restart) re-checks — a
low-frequency TOCTOU boundary. Identity/epoch guards
(not just job continuations) drop late record writes; a late seat/mount is
reaped and never attached. Test/probe takes a read lease on a live seat (the
lifecycle job aborts it and drains for 2 s) and a disabled/never-mounted row's
transient seat is created and recycled under the same per-server mutex — the
`test before enabling` capability stays, and one serverName can never own two
live seats. A manual disconnect detaches the record status BEFORE the probe
drain/teardown, so the wire reads `stopped` during the drain (never `unknown`).

**Action journal.** `runAction` records `received` (route), `queued`, `started`,
`settled`/`failed`, `joined`, `replayed`, `abandoned` and `slow`; terminal
entries live in a bounded journal (cap 8 per server, TTL 10 min). The id is
bound to (server, action, definition fingerprint); a repeat joins a queued/
running action, a terminal repeat replays its result (`outcome:'replayed'`), a
DIFFERENT server/action reusing the id is `409 conflict`, and an evicted/unknown
id is treated as new. A changed definition fingerprint is the additive `stale`
409 — for a joined/queued job and for a retried/settled id — so the caller
retries with a NEW action id instead of executing under the new definition;
OAuth actions preserve the code rather than laundering it into `oauth-failed`. A
mutating action's second execution under a new id is NOT covered by the
at-most-once window, and the client never auto-retries (a mutating retry asks for
confirmation). The journal is in-process; the line promises at-most-once per
process window, never exactly-once. `runtimeStatus()` projects `chain` (full
view only: queued/running/oldest queued age/blocked), `lastAction` on every
row, and the bounded `actions` ring only on `?server=`. `RuntimeActionResult`
echoes `actionId`/`outcome`; a caller-gone action keeps `abandonedAt` (a route
reply timeout logs `abandoned` separately and the journal entry still reaches a
terminal state).

**Wire additive rules.** `v:1` stays; new fields are optional and old ends
ignore them. Added: `RuntimeActionRequest.actionId`, `RuntimeActionResult`
`actionId`/`outcome`, `ServerRuntimeView.lastAction`/`actions` (cap 8),
`RuntimeStatusView.chain`, and the `timeout` (HTTP 504) / `stale` (HTTP 409)
action failure codes.
`RuntimeActionView` carries only fixed enums/numbers/ids: id, action, state
(`queued|running|settled|failed`), phase/code, timestamps, duration,
`abandonedAt` — never upstream text. The browser store validates every
additive field before it reaches a render path (a malformed `lastAction`/
`actions` entry is dropped per entry, a malformed `chain` is dropped or its
invalid job rows are skipped per entry).

**Browser half.** One store-owned `ActionSession` per (server, lane) replaces
the ad-hoc ref locks: lanes are control, test, oauth, tools and refresh; states
are `sent|settled|failed|timed-out|reconciled`; a same-lane repeat inside
`sent` joins the first request (one POST per click burst) and a session
survives a detail remount. Budgets: action 55 s, test 45 s, authorize 45 s,
status 15 s, `?wait` 35 s, tools 20 s, discovery 8 s (all injectable). A
timeout is an unknown outcome, never a failure: the notice says the result may
still be running, mutating actions ask for confirmation before a retry,
read-only ones retry directly, and no automatic retry exists. HTTP 504 (our
envelope or the gateway's `upstream_timeout`) is classified as unknown. An
ANSWERED request with no plugin envelope is unknown for 5xx, 2xx and 408 (the
upstream may still be processing), while 429 and the other 4xx no-envelope
answers are deterministic refusals. A
timeout triggers one status reconcile on the control/oauth lanes (test/tools/
refresh retry directly): an exact `actionId` in
`lastAction`/`actions` moves the session to `reconciled` (host completed/
failed); a running `chain` marks `hostState:'running'` without claiming a
terminal state; an old host without the additive fields degrades to a relative
heuristic (`likely completed` / `unchanged`) that never claims a terminal
state. A manual retry reuses the timed-out `actionId` so the host joins/
replays; after a settlement a new id is minted. `resetBases()` and store
dispose abort in-flight requests and force-settle their sessions; a
`visibilitychange` sweep applies expired deadlines on the monotonic clock
(hidden-tab throttling cannot hide a timeout). A connecting row is polled every 1 s and a reconnecting row every 3 s,
both WITHOUT the long-poll until they settle (a `?wait` started after the
transition would otherwise sit for its full timeout and leave the status pill
stale after a restart); steady states keep the 10 s frame plus `?wait`.

**Observability.** Action logs are single-line `k=v` records with a fixed
`event` enum, the fixed action name, the validated server name, the id,
queue/run/total durations and the fixed code; they never
carry upstream text, URLs, probe options or credentials. A slow job warns at
5 s; an oldest queued age over 30 s emits one `blocked` line per blocked interval
while the queue is non-empty; `manager.dispose()` logs start/settled/abandoned. Field
discrimination: no `received` = the request never reached the host; `received`
without `started` = queued behind a wedged job; `started` without `settled` =
wedged in a seam; `settled`/`failed` while the browser is still pending = the
response was lost on the transport (the status journal can still reconcile it).

**Limits this line carries.** A request whose body never finishes is buffered
by the transport before the plugin route (outside this plugin's control). The
process-level cleanup store is module state: a plugin fiber reload keeps it, a
Host PROCESS restart clears it, and a full module re-import (a new module
instance) starts empty and therefore LOSES every latch — an unsafe state, not a
supported recovery. A changed definition releases a budget-cause latch ONLY
once the abandoned instance/seat prove quiescence; every upstream-unconfirmed
close and every absent-row latch stays terminal until the Host process restarts
(a late budget-cause confirmation triggers a reconcile). A
disposer hanging inside a third-party fiber is not bounded by the manager's
dispose cap; HMR may still need a Host restart. `failed{cleanup}` stays latched
until the applicable release above — a Host process restart for an
upstream-unconfirmed close or an absent row, a changed definition plus quiescence
for a budget cause — and never by a blind teardown retry. The
settings-document write queue is a separate client path (not covered by action
sessions) but each write is budgeted (30 s, no cancellation of the underlying
RPC): a timed-out host mutation returns `save-failed` with `uncertain:true`,
keeps the newly stored secrets and may still land (the next document event
reconciles it; a retry can report a conflict); a timed-out credential set
returns `secret-write-failed` and best-effort unsets the literal if the late
set lands — unless the ref is referenced by the current document or a later
write superseded it (then the literal stays for Clear). Uncertain saves render
a distinct “did not settle” copy. A legal restart whose seam exceeds the 30 s
reply budget answers
504 while the seam may keep running to its 60 s cap; the journal reconciles
when it settles.

## 6. Browser half — section, forms and lane (overview)

- Browser plugin exports `inject = ['slots','locale','remote','remote.credentials','configForms','workspaces','sessions']` + `apply(ctx)`; registers locale ns `mcp-scope.settings` ({en, zh}) then
  `ctx.slots.inject('settings.section', () => ctx.slots.register({ name:'settings.section',
  id:'mcp-scope', order: 25, label: t-thunk, locale: NS,
  inject: () => ({ ...face, hooks: { ...face.hooks, runtime }, refreshRuntime,
  connectServer, disconnectServer, restartServer, testServer, loadTools,
  authorizeServer, cancelAuthorization, signOutServer }) }, McpScopeSection))` — no child slots (the
  framework's InjectFace maps `face.hooks.doc` → the `useDoc` prop; actions
  pass through verbatim; verified against the shipped renderer). Each block is
  wrapped in the entry's registration containment: a throwing slot registration
  degrades to the shipped fallback (no section, no icon, generic row) with one
  warning instead of killing the browser half. In the shell's Plugins page the
  section is claimed by the plugin's Loader **row** page (`moduleName` match,
  the Configure control), not by the bundle page.
- **Sidebar icon.** A second registration on the official
  `settings.section.icon` list seat (`{name:'settings.section.icon',
  id:'mcp-scope', locale:NS}` → `McpSectionGlyph`) paints the plug mark. The
  shell renders every nav row through that slot with `only: row.id` and the
  shipped `navIcon(row.id)` fallback; the glyph inherits the row's
  `currentColor` and takes the owner-provided size, so `active` needs no
  handling. The retired `nav-icon.ts` DOM patch is gone (§9.4).
- **Transcript lane (0.0.2 line)**: the same half owns how MCP calls render, by
  registering one keyed `tool.call.toolview` entry per discovered exact wire name
  (`mcp__<server>__<tool>`). Names are discovered client-side from the staged
  session's event window — every `request/header` (`header.tools[]`, the full
  model-facing array) **and** every `tool/call` (`data.name`), because the window
  is a bounded tail page while headers are emitted at loop boundaries rather
  than per turn, so the call events are what guarantee a rendered row is known.
  The observer follows the catalog row with `retainedBy.mainView > 0` and
  watches its `retainInfo` for changes. During a handover it keeps the current
  session while the main view still retains it. When the view closes it
  detaches from the event window, even if a background binding is still live.
  A missing or unusable sessions service leaves the generic rows in place.
  The observer reports unsupported service shapes through `onUnsupported`.
  The lane therefore needs
  **no host API and no new bundle dependency**; server identity comes from the
  settings document (longest configured `serverName` prefix), the view set is
  reconciled under a 256-entry cap, rows register at shadowing rank 1 (an
  official row for the same wire name wins, and a same-key/same-priority pair —
  which throws in the slot core — is impossible), and an unregistered/over-cap
  name keeps the shipped generic row. `dsh.client.inject` names the eight
  modules the browser half actually calls (`dsh-client-locale`,
  `dsh-client-ui-renderer`, `dsh-client-ui-settings`, `dsh-client-ui-tool`,
  `dsh-client-ui-chat`, `dsh-client-ui-conversation`, `dsh-api-remotes`,
  `dsh-api-workspace-controller`); the provider of `ctx.sessions` is NOT named
  there because its module id is generation-dependent. Detail and evidence: §6.
- Data: `ctx.configForms.get<Doc>('mcp-scope')` — the Loader entry's own
  Config form, whose snapshot carries {status, value, revision, writable};
  workspaces via global `useWorkspaces`.
- **Views (the browser-half UI).** The section is a small navigation stack,
  not one card per server:
  - **Servers list** — one row per server with status, "N of M workspaces"
    scope and tool count; name and state filters; the row is the only
    interactive target and opens the detail.
  - **Server detail** — overview status/actions, Workspaces (per-workspace
    switches, search and bulk), Tools (lazy disclosure with search/copy),
    Configuration (definition, credential refs, copy JSON), Availability
    (the global "Allow to run" switch) and a Danger zone.
  - **Workspaces list / detail** — the mirror view: one row per workspace,
    then one switch per server for that workspace, including a one-mutation
    batch through `controller.toggleWorkspaceServers`.
  - **Editor** — an independent Add/Edit view (import-first quick start,
    stdio/http fields, write-only secret rows, advanced disclosure, sticky
    footer, submitted validation, draft persistence without secret values).
    It no longer freezes the list: leaving the list for the editor means the
    other views are not mounted.
- **Scope and availability are separate controls.** Workspace switches write
  immediately (single `toggleWorkspace`; bulk server→workspaces
  `toggleWorkspaces`; bulk workspace→servers `toggleWorkspaceServers`), while
  the global allow flag lives only in Availability. The list never carries an
  ambiguous switch; its row summary is the scan surface.
- **Optimistic scope / allow writes.** The section keeps tokenized pending
  entries per (workspace, server) and per server; the committed document
  clears an entry once it reflects the intended value. Failures roll the
  switch back, persist an inline error with Retry, and never auto-dismiss.
  Successful toggles raise a `role="status"` toast with Undo. A single-row
  Undo writes the inverse; a BULK Undo restores each row's pre-batch value in
  ONE mutation (`restoreScopeValues`) — never as two half-atomic writes — and
  a failed batch reports only while it still owns a row, so a batch superseded
  by newer clicks cannot leave a banner whose Retry replays the stale target.
- **One write queue, two levels.** Every user-triggered document mutation
  (scope, allow, add/edit, remove, credential clear) runs through the section's
  serial queue (`src/client/hooks/use-write-queue.ts`) for ordering and the
  saving state; the controller additionally keeps a `writeTail` so writes from
  a previous mount and a newly mounted section cannot reuse one revision.
  Runtime actions connect/disconnect/restart/authorize/cancel-authorization/
  sign-out are queued on the host's per-server lanes; `test`, `tools` and
  `refresh` are separate read/probe paths and are not queued.
- **Hand-written controls** remain the official card-form pattern; no generic
  schema-form. The views are split into `src/client/views/*` and
  `src/client/components/ui.tsx`; the pure draft model lives in
  `src/client/draft.ts` and pure status/scope mappings in
  `src/client/view-model.ts`.
- **OAuth UI (wire v2).** The detail renders the token-free attempt view: a
  status pill (Not authorized / Waiting for authorization / Authorizing /
  Authorized / Authorization failed), the passive reason line (the five fixed
  reasons), an Authorize / Authorize again button, Cancel authorization while
  an attempt is active, and Sign out behind a confirmation. The popup opens
  SYNCHRONOUSLY in the click handler (a `window.open` after an `await` is
  blocked); a blocked popup is a normal outcome and the URL stays as a
  copyable fallback. Completion arrives from the action response and the
  forwarded `credentials/record-updated` event — never a fast poll.
- **On-demand catalog.** When the tool-list route answers `mode:'catalog'` (or
  the row says `toolLoading: 'on-demand'`) the Tools section renders the
  offered count plus the localized catalog hint ("These tools are not in the
  model tool list…") instead of a tool table; the transcript row titles the
  loader tool by what it does ("Load tools") rather than by its raw name.
- Update cadence: scope.subscribe + `ctx.remote.$on('settings/document-updated')` +
  `credentials/reference-updated` for badge refresh + `credentials/record-updated`
  for a silent OAuth-grant refresh (the store filters the `mcp-client/`
  namespace); `connection/reset` and each document revision re-pull the runtime
  snapshot.
- **Runtime store**: `src/client/runtime.ts` speaks wire v2 with global
  `fetch` (no client package import, keeping the react-only bundle), dedupes
  refreshes and owns no timer; the section polls it every 10 s while visible
  and backs off to 30 s after a failed pass. It merges the per-server view,
  the token-free attempt view and the catalog marker exactly as the frozen
  contract types them; missing routes / failed calls degrade rows/detail to
  "status unavailable" while every document feature keeps working. The detail
  shows the phase pill (9 phases), the localized failure line derived from the
  fixed host code, Connect/Disconnect, Restart, Test (available even without a
  current runtime view), Refresh and a `Tools` disclosure whose table
  refetches per sync generation (or the catalog hint for on-demand).
- **Per-server refresh and stale views.** `refresh({ server })` asks the
  status route for one entry, merges it and publishes once; a failure rejects
  to the calling detail and leaves the snapshot untouched. A failed FULL
  refresh keeps the last good views (stale-while-revalidate) and the section
  shows a compact stale banner with a visible Retry instead of blanking the
  list — including the EMPTY document and the Host tab, where no per-server row
  exists to hang a notice on. The banner's Retry (and a per-server Refresh) is a
  NON-silent pass, so it re-arms the dead-base cache and issues a real request;
  background polling stays silent and never re-arms it. The tools disclosure's
  Retry likewise re-probes dead bases (`retryBases`).
- **Removal and credential clearing are explicit.** Remove opens a dialog that
  names the server, its enabled-workspace count and the orphaned credential
  refs the controller will clear; clear-credential names every server sharing
  the ref (the unset is global). Reversible scope/allow switches never confirm.
- **Feedback model.** Success is transient (a role=status toast/note); errors
  are persistent inline notices with Retry and a dismiss action; no failure
  auto-retires. The editor's submitted validation lists every problem and
  focuses the first invalid field instead of disabling Save silently.
- **Browser import and host scan.** The editor parses pasted data in the browser.
  Standalone JSON retains write-only
  credential inputs; Codex TOML and Claude Code project pastes keep their
  narrower allowlist, warnings for omitted auth/env/tool-policy fields, path-
  distinguished duplicates, draft prefill and no workspace side effect.
  The file chooser in the same dialog reads one user-selected file locally
  (up to 4 MiB and 256 selectable entries). It accepts complete Codex TOML
  or explicit JSON/JSONC server maps, omits authentication and checks definitions
  with the shared predicates. Only the chosen entry populates the draft. Typing,
  closing or starting another read invalidates a pending file or clipboard read.
  **Import from Codex and other apps** in the header, empty state or Add editor
  opens the same host scan dialog (§10). An unfinished Add draft remains mounted.
  `GET /api/mcp-scope.imports` reads only the eight user-level sources. The dialog
  previews commands or endpoints grouped by source and project, allows
  multi-select with exact-name mutual exclusion, labels
  blocked/disabled/same-name items, and asks for an acknowledged confirmation
  before any local command is imported. Confirming forces a second scan
  (importing lock + fresh workspaceIds/definitions), matches the picked
  id+digest, skips changed/gone/blocked/name-taken entries, and calls
  `controller.importServers` once: one revision-fenced mutate appends the new
  rows, writes `overrides[workspaceId][name]=true` for selected fresh workspaces
  (default all, including 0-session workspaces), removes stale overrides for
  imported names and sets their disabled flags only for save-only mode while preserving all other rows/overrides/disabled. Source-
  disabled entries are default-unpicked and follow the chosen scope when picked; future
  workspaces remain OFF and sessions outside every workspace stay invisible.
  After a successful write a result page is always shown (even when every pick
  imported) with imported/skipped counts, fixed codes and `Enabled in N workspaces`; all-skipped returns to the preview with a stale notice;
  top-level failure stays in the preview (no per-item failed state). The dialog never writes
  official settings/credentials and never enables a workspace from a project
  path.

### Files (browser half)

| file | role |
|---|---|
| `src/client/index.ts` | browser entry: `inject` + `apply` (locale, controller wiring, `settings.section` registration, the `settings.section.icon` seat, registration containment) |
| `src/client/locales.ts` | flat `SettingsKey` union + `en`/`zh` dictionaries + `NS = 'mcp-scope.settings'` |
| `src/client/controller.ts` | framework-free domain core: scope store, credentials badge state, save pipelines, cross-mount write tail, pure plan helpers; `importServers` validates inputs with the shared browser-safe predicates, canonicalizes allowlisted rows, skips exact/reserved/invalid conflicts, and writes servers+all-workspace overrides+disabled cleanup in one revision-fenced `buildSaveOps`/`applyOps` mutate (bypassing whole-document `submitPlan` validation) with ordered discriminated results |
| `src/client/section.tsx` | `McpScopeSection` shell: view stack, tabs, write queue, optimistic pending map, toast/failure/confirm dialogs, the OAuth click handlers (synchronous popup + copyable fallback) |
| `src/client/views/server-list.tsx` | scannable server rows, name/state filters, empty states |
| `src/client/views/server-detail.tsx` | overview status/actions (Connect/Disconnect/Restart/Test/Refresh), Authorization section (attempt view, reasons, Authorize/Cancel/Sign out), scope switches, tools (eager table or on-demand catalog), configuration/credentials, availability, danger zone |
| `src/client/views/workspace-list.tsx` | workspace list with enabled-server counts |
| `src/client/views/workspace-detail.tsx` | one workspace's server switches + one-mutation batch |
| `src/client/views/server-editor.tsx` | independent Add/Edit view: import quick start, grouped fields, advanced disclosure (startup/close/tool-call timeouts, tool loading, OAuth http-only clientId/scope), sticky footer, submitted validation, draft persistence; the OAuth block carries the hidden credential key (mint on add, derive-by-name on a legacy edit) and shows the fixed migration notice in EDIT mode only when a stored key belongs to another namespace; a non-empty fresh row key always wins over a persisted draft key |
| `src/client/components/ui.tsx` | local Switch/status pill/notice/empty state/section/tabs/modal/confirm primitives |
| `src/client/hooks/use-write-queue.ts` | section-level serial UI write queue (ordering/pending state; the controller tail survives mounts) |
| `src/client/draft.ts` | pure staged-draft model (validation, import prefill, wire materialization); stages the stable credential key (mint/derive/migration marker) and writes NO `oauth` block when OAuth is off |
| `src/client/import-flow.ts` | pure import-flow helpers: default picks (importable, no project, not disabled, first exact name), exact-name mutual exclusion, project grouping, blocked/disabled/same-name labels, complete risk-command extraction, fixed code→locale mapping, result summary and workspace counts |
| `src/client/views/import-dialog.tsx` | host-scan import dialog: states closed / scanning / failed / preview{scan,sources,workspaceIds,picks,stale,risk,importing,failureKey} / done{sources,results,enabledWorkspaces}; eight source panels, project groups, checkbox rows/tags/blocked reasons, full-command risk step with acknowledgement, forced-rescan importing lock, successful-write result page with N workspaces/N=0 copy, focus/ARIA |
| `src/client/credential-key.ts` | stable OAuth record keys: mint a new key, derive the legacy key from the row's persisted server name (same `mcp-client/mcp-scope-*` namespace/grammar as the host; WebCrypto-unavailable degrades) |
| `src/client/view-model.ts` | pure runtime-status, credential-sharing, scope and time helpers |
| `src/client/import-sources.ts` | Browser adapters for Codex TOML and Claude Code project configurations. Selected files also support Kimi Code, ZCode, Antigravity, Cursor, VS Code and OpenCode JSON maps. The browser bundles `smol-toml`. |
| `src/client/import.ts` | tolerant JSON import with multi-server candidate selection and one shared scanner (`parseMcpSnippet` is the single-server derivation) (`mcpServers` / VS Code `servers` / opencode `mcp`, flat and array shapes → draft; tolerant of a brace-less or torn section (with or without the `mcp` wrapper, dangling separators/closers included), comments, trailing commas, fences and prose; candidates are tried until one resolves a server, so an example snippet above the real config cannot shadow it; discovery is iterative and bounded, so a deeply nested paste cannot throw; `env` takes a map or a `{name,value}` list; secrets land write-only) |
| `src/client/runtime.ts` | wire-v1 runtime store over the four host routes: status/action/tool-list reads (`refresh`/`act`/`test`/`tools`), `scanImports(): Promise<ScanResult>` (full DTO validation with shared browser-safe predicates, 15 s budget, never throws raw host text; an envelope-less old-host 404 maps to fixed `unavailable` without marking the base dead or adding `routeMissing`), `authorize`/`cancelAuthorization`/`signOut`, the catalog marker and the silent `credentials/record-updated` refresh; a visible Retry/Refresh and a `tools` read re-arm the dead-base cache (`retryBases`), background polling does not; pending-action state lives in the detail view (§6) |
| `src/client/styles.ts` | style seat: the plugin's stylesheet, its class-name map, and the `data-plugin-css` tag mount (§9) |
| `src/client/workspaces.ts` | minimal workspace-row narrowing (typed items) |
| `src/client/tool-card/{names,icon,row,view,register}.ts(x)` | transcript lane: MCP tool identity from the session's request header (including the on-demand loader marker and lossy-name detection), the keyed tool view and its registration lifecycle, plus the official icon-seat glyph (§6, §5(f), §9.4) |
| `tests/client/{apply,controller,draft,import,import-dialog,injection,locales,runtime,section-editor,section-helpers,section-render,styles,tool-card,view-model}.spec.ts(x)` | browser-half vitest suites (14 files; the section suites cover list/detail/workspaces/editor, document-status transitions, optimistic rollback, queue ordering, draft restore, focus, the OAuth/catalog wire-v2 views, the read-only Host ledger and the real browser-entry registration incl. the icon seat) |
| `tests/acceptance/{store,host-route,section}.acceptance.spec.ts(x)`, `tests/acceptance/{import.acceptance.spec.tsx,import-rules.spec.ts}` | component/route acceptance suites (including scan import and shared import rules); `host-route` keeps only the real-manager projection (the route matrix is in `routes.spec.ts`), and copy/style invariants live in their owner suites (`locales.spec.ts` / `styles.spec.tsx`) |
| `src/client/injection.ts` (contract) + `tests/client/injection.spec.ts` | see §5(f) for the notice and §6 for the lane |

Also edited (build-gate fixes, see `docs/RELEASE.md`): `tsconfig.json` (added `DOM` lib),
`tsconfig.tests.json` (override the inherited `tests` exclude).

### The two lanes at a glance

Two conversation-lane surfaces are easy to conflate: the per-call **MCP tool row**
(registered per exact wire name through the keyed `tool.call.toolview` slot) and
the **registered-tools notice** (§5(f), derived from the request's tool array
and the rendered system prompt). The first renders one node per call, the second
one line per non-empty change — an unchanged or emptied set adds none; neither
writes anything into a session.

One tool call — `src/client/tool-card/row.tsx`, styles in `styles.ts` (`toolHead`
is a 24px row, `toolLeading` the 16px slot):

```
● | ⌄ | plug   github · search_issues   ·   acme   [Streamable HTTP]   412ms
└── 16px ──┘   └── server · tool ──┘    sep   └ summary ┘   └ transport tag ┘   └ dur ┘
  │ Input
  │ {"owner": "acme"}
  │ Output
  │ {"total_count": 3, "items": [ … ]}
```

Exactly one leading mark is drawn — the terminal-state dot (`●`,
`data-state='error'` red / `data-state='warning'` amber), the chevron once the
row is open or, on an expandable row that has not reached a terminal state,
while hovered (`⌄`), else the plug glyph; a terminal row therefore keeps its dot
on hover. The title is
`serverName · toolName`; the gap before the summary is the shipped 2×2
caption-dot separator (`toolSep`, `aria-hidden`), not a punctuation character;
the transport tag appears whenever the identity carries a transport — a running
row shows it too — and only the duration waits for the call to settle. The
expanded body is a left-ruled block (`toolBody`): the Input block appears when
the call carried arguments, and the Output label is always present — a running
call says Running…, a settled call with no text says No output.

An on-demand server's loader call is titled `server · Load tools` (the raw
loader name is bookkeeping, not a tool name) and its result is text. The row
classifies settlements deliberately: `interrupted`, `ABORTED` and
`ABORTED_BEFORE_DISPATCH` all render the amber `stopped` state — the shipped
generic row paints only `interrupted` that way and lets the durable abort codes
fall through to error-red, but a user-cancelled MCP call is not a server
failure. `tests/client/tool-card.spec.tsx` pins the divergence and
`verify-client-artifact` renders a stopped row from the packed bundle.

One notice row — `src/client/injection-row.tsx`, styles in `styles.ts`
(`injectionRoot`/`injectionHead`/`injectionBody`: the shipped disclosure-row
chrome, no pill and no card of its own):

```
[plug]   MCP registered

         expanded (click), which leads with ONE line of every source + count:
           zotero (43) · email (18)
         then one disclosure per source, each closed, each opening its own names:
           › zotero (43)
           ⌄ email (18)
             mcp__email__send
             mcp__email__list_emails_metadata
             …
```

The collapsed row carries NO source and NO count: a transcript line that lists
what a session registered is noise until asked, and the counts are one click
away. The expanded body leads with the summary line and gives every source its
own disclosure, so a long server list never buries a single server's names.

The row sits immediately BEFORE the system-prompt card of the request it
describes: it is a UI hint about what that request registered, not a row of the
prompt, the request, or the conversation.

A server that listed more than `INJECTION_NAME_LIMIT` (256) tools ends its
block with the localized `injection.omitted` line naming the remainder; a
server whose list fits omits nothing.

The strings are the en dictionary (`src/client/locales.ts`: `injection.title` =
`MCP registered`, `injection.entry` = `{name} ({count})` joined with `·` for the
summary line and used per source disclosure, `injection.catalog` =
`{name} · {count} catalog tools` for an on-demand source, `injection.catalogTitle`
for its disclosure and `injection.omitted` for names past the cap); the
plug and chevron are the plugin's inline glyphs (`tool-card/icon.tsx`; the plug
is adapted from Lucide `plug` (ISC — see LICENSE), the chevron is the shipped
`IconChevronDownOutline14` geometry). Rules lane
derives, each traceable to source:

- **One Context per `request/header`.** `match()` answers every `request/header`
  with `{ id: String(seq), role: 'start' }` (the registered Definition's `match()`
  in `injection-row.tsx`), so a
  bounded window can never produce a second `start` for one id and every header
  keeps its own row position.
- **An identical signature is not rendered again.** The signature is the
  `name:count:names` key over the name-sorted server list (the names are part of
  the key, so a same-count tool swap is still a change); `start()` compares it
  against the nearest predecessor Context of this kind and an unchanged set
  renders no node (`buildViewNode()` returns null until the list changes again);
  an empty set has nothing to announce either.
- **Position.** `anchorSeq = cardAnchor + INJECTION_CARD_OFFSET` where the card
  anchor mirrors the official `requestPromptAnchor` (`dsh-client-ui-chat`,
  `request-prompt.js`) rule for rule, four guards included: an unresolved
  location, a series whose predecessor left the loaded window (no predecessor AND
  a reason other than `initial`), and a header repeating its predecessor's
  turn/step all put the card on the header event itself — the row then follows at
  `header.seq - 0.1`; otherwise the card sits at `turn.start.seq` for the first
  step of a turn and at `step.start.seq` afterwards. Copying the whole rule
  rather than its common branch keeps the row on the card's left in every window
  shape, ahead of the user message and every auto-injected context row that
  follow it in seq order.
- **The node declares a SESSION location, not the request's step.** The Chat lane
  re-anchors any turn/step-located node sitting before the turn's opening human
  input onto that input at rank 2 (rendering it after the user message and the
  collapsed process control) and folds process-window members away in the compact
  view; a location that is neither turn nor step short-circuits both rules to
  `{ anchor: anchorSeq, rank: 0 }`. The row is session-scoped by nature, so this
  is the honest location as well as the one that keeps the hint immediately
  before the system-prompt card.
- **Dual source.** `start()` projects the union of the request's tool array
  (`header.tools`) and the names its effective system prompt declares
  (`reader.previous('system-message')?.state.effective.text`, the lookup the Chat
  lane's `request-prompt` definition itself performs). Under a `ptc` preset the
  header carries only `run_code` and the SDK section carries the names; under
  `native` the prompt declares none. Extraction uses the `mcp__` contract's own
  `[A-Za-z0-9_-]` alphabet, never splits a name into server/tool parts, and takes
  only DECLARATION positions — the `name:` member the TypeScript renderer emits
  and the `async def name(` / `# tools["name"](…)` forms the Python one does — so
  a tool description (rendered into the same block as a JSDoc line) that merely
  mentions another tool's name is not read as a registration. A name is reported
  only when a CONFIGURED server owns it: the tool-row lane deliberately falls
  back to the first `__` boundary for historical calls, but a registration with
  no configured owner would claim a server that does not exist.
- **Materialised rows are only hidden, never withdrawn.** A later evaluation can
  flip a Context to unchanged or empty (a prepended history page supplies the
  predecessor, or a live settings edit re-shapes server ownership); it then
  re-emits the same key with `visibility: 'hidden'` instead of returning null,
  because the engine rejects a definition that withdraws a materialized target
  (the materialized check and the hidden re-emission in `buildViewNode()`,
  `injection-row.tsx`, `buildViewNode()`).

## 7. Browser half — type and runtime contracts

### 7.1 `settings.section` registration & component typing (slots)
- Registration options on rc.1 `ctx.slots.register` are `{ name, children?,
  store?, locale?, inject?, ...kindOptions }` where list-kind requires `id`,
  optional `order`/`label` (`SlotLabel = string | (() => string)`); the
  component is checked at the call site against the composed props computed
  from the inject factory return + locale namespace (`SlotCore.register` in
  `dsh-client-ui-slots/lib/types/index.d.ts`). We declare **no children**
  (page-internal rows, no nested slot seats) — `children` declarations are
  optional and claiming them obliges consuming `renderSlot`.
- The section's own props are declared explicitly in
  `McpScopeSectionProps` (section.tsx): owner `close`, locale `t`, framework
  hooks `useDoc` + `useWorkspaces`, the nine document actions (`addServer`,
  `replaceServer`, `removeServer`, `toggleWorkspace`, `toggleWorkspaces`,
  `toggleWorkspaceServers`, `restoreScopeValues`, `setServerEnabled`,
  `unsetCredential`) plus the runtime members, re-stated with
  locally-resolvable types. Reason: the official composed type
  (`PropsRuntime`/`InjectFace`/`SnapshotSelectorHook`) rides
  `@deepseek-ai/dsh-client-store` re-exports that are **not installed in this
  dev tree**, so every hook member collapses to `any` there; the register
  site still validates our interface structurally (contravariant params,
  `any` assignable both ways). If `dsh-client-store` types ever land in the
  tree, prefer the official `PropsRuntime<'settings.section'> & PropsLocale<NS>
  & InjectFace<McpScopeFace>` intersection again.
- The `hooks: { doc: source }` inject compartment binds the component prop
  `useDoc` (renderer converts `name` → `use<Capitalized>`). Our source is a
  plain `{ getSnapshot, subscribe }` observable (uSES-safe stable snapshot
  between publishes) — no `dsh-client-store` value dependency.
- `inject = ['slots','locale','remote','remote.credentials','configForms',
  'workspaces','sessions']` exactly as assigned — `sessions` was added by the 0.0.2
  transcript lane (`src/client/index.ts`; without it the lane stays off) (`connection` was dropped —
  grep-proven unused; `remote.credentials` is the real credentials gateway,
  see §7.3).

### 7.2 Forwarded remote events (verified)
`dsh-api-remotes/lib/types/remote-events.d.ts` is the one allowlist:
`'settings/document-updated'` (emit, listener `(ns, revision) => void` —
payload from `@deepseek-ai/dsh-settings/types` cordis `Events` merge:
`(ns: SettingsNamespace, revision: number)`),
`'credentials/reference-updated'` (emit, `(ref: CredentialRef) => void`
from `@deepseek-ai/dsh-credentials/types`) and — new on this line —
`'credentials/record-updated'` (emit, `(key: CredentialKey) => void`): the
OAuth grant commit lands there, which is what makes the authorization pill
flip without a fast poll. We subscribe to all three via `ctx.remote.$on`,
filter the document event by `MCP_SCOPE_NAMESPACE` ('mcp-scope'), and re-read
through the controller (scope mirror already refreshes itself inside the
ui-settings provider; our handler re-publishes the store and re-describes
credential badges). The record event is filtered to this plugin's
`mcp-client/` credential namespace and triggers one silent runtime refresh.

### 7.3 `connection.api` does not exist — the credentials face is `ctx.remote.credentials`
On the supported runtime:
- `dsh-client-connection`'s `ConnectionHandle` has no `.api` member at all
  (`lib/types/client/index.d.ts` — only `rpc`/`generation`/`state`…).
- The settings+credentials RPC groups were generated into the Remote
  assembly: anchor `dsh-api-settings-controller/lib/typert.remote-client.d.ts`
  declares `TypertRemoteNamespaceMap { 'credentials': { describe(refs:
  string[]): Promise<RemoteResult<Record<string, CredentialInfo>>>; set(ref,
  value: string): Promise<RemoteResult<void>>; unset(ref: string):
  Promise<RemoteResult<void>> } … }`, mounted by `dsh-api-remotes/client`
  next to `settings`. Official rc.1 settings cards document exactly this:
  "whose `remote.credentials` namespace answers for the credential the
  section references" (web-search-card-controller.d.ts).
- So `apply` wraps `ctx.remote.credentials` into a `CredentialsGateway` that
  folds the Typert `RemoteResult` union (`{ok:true,value} | {ok:false,error}`)
  into thrown errors (remote failures never throw on their own). The local
  `McpRemoteWire` interface in `src/client/index.ts` re-states that surface
  because `@deepseek-ai/dsh-api-settings-controller` (which generates the
  settings/credentials remote namespaces) is still absent from the dev tree, so
  those d.ts imports are unresolvable there and `skipLibCheck` collapses
  `ctx.remote`; the anchor's generated d.ts remain authoritative for the runtime
  shape. (`@deepseek-ai/dsh-api-gateway`, named in the original rationale, **is**
  present in `node_modules` at HEAD as a transitive dependency — that half of the
  reason no longer holds.)

### 7.4 `ctx.effect` typing (no local patch remains)
cordis augments its own `Context` with `effect` via a RELATIVE module
augmentation (`declare module './context.ts'` in `fiber.d.ts`), which against a
shipped d.ts-only package resolves to no file under NodeNext and silently never
merges. The original mitigation was a localized structural `FiberAwareContext`
intersection in `src/client/index.ts`; the 0.1.5 client-contract re-point made
that unnecessary, and **that symbol no longer exists anywhere in `src/`** —
`src/client/index.ts` now records that no local structural patch is needed and
calls `ctx.effect(...)` directly. Runtime was never affected (effect is mixed
onto the proxied context).

### 7.5 Settings path-op contract (mutate)
`SettingsPathOpView = {op:'set', path: string[], value: JsonValue} |
{op:'unset', path: string[]}` (`@deepseek-ai/dsh-settings/types`,
"set creates intermediate objects, unset removes"). We did NOT confirm host
array-index path semantics, so per the brief the safe default is used: the
servers array is written as ONE `set ['servers']` whole-array op per save,
and per-workspace switches are atomic `set`/`unset` ops at
`['overrides', <workspaceId>, <serverName>]` (+ row-level `unset` when the
row empties). `scope.mutate(ops, expectedRevision?)` with the revision
captured before the write; on rejection the scope already performs its
recovery re-read, and the controller additionally re-publishes (conflict
text shown; snapshot stays fresh).

### 7.6 Workspace enumeration
Global standard hook `useWorkspaces` is present on every root-slot component.
At HEAD the merge comes from
`@deepseek-ai/dsh-api-workspace-controller/client` (0.1.5 — the package that also
declares the `ctx.workspaces` service this plugin injects); the 0.1.2-era
`dsh-client-runtime` is off the upstream release train and is no longer a
dependency or a cast site. `src/client/workspaces.ts` narrows each row to the
fields it renders through its own `WorkspaceItem` interface, which
`WorkspaceView` structurally satisfies — **no cast is needed**. `workspaceId` is
a branded string on the wire; treat as string for path ops (the shared model
indexes plain strings).

## 8. Browser half — semantics and risk notes
- Save order is secrets-first-then-document per the brief: dirty literal
  secrets are `credentials.set` sequentially BEFORE `scope.mutate`; a
  per-ref failure aborts with `secret-write-failed` + the failing refs
  (partial secret writes may have landed — the doc is untouched; no
  rollback exists in the credentials domain). On document success, refs
  orphaned by the removal diff are `credentials.unset` best-effort (refusals
  — e.g. inherited-env shadowing — do not fail the committed removal).
- Failures are classified by the typed `code`
  (`settings/conflict` / `SETTINGS_CONFLICT`) and the `isDSHRemoteError`
  marker first, with the message scan demoted to a non-platform fallback
  (`classifySaveError`, controller.ts). Business refusals on this runtime do
  not throw at all: the scope client recovers and RESOLVES, so the pipeline
  verifies the write LANDED by re-reading and comparing the document
  (`docsEqual`) — a refused write surfaces as `conflict`, never as success.
- `addServer` guards `validateDoc(next)` again before writing (belt against
  UI-only validation drift); UI also validates name pattern/duplicates,
  required command/url, URL format (http(s) parse), env-key/header-name
  duplicates, header name non-empty, and env-style refs.
- `decodeDoc` canonicalizes: missing/non-object sections → empty doc; empty
  override rows and non-`true` literals pruned (schema-valid docs only carry
  literal `true`; the model's presence semantics stay consistent).
- **Scan import write/limits.** `importServers` validates each new row with the
  shared browser-safe predicate layer (name/transport/url/command/args/cwd,
  security rules, caps) and never writes `env`/`headers`/`oauth`/tokens; names
  are exact-only (existing live rows, reserved override keys, batch-first-
  wins; official names are prechecked by host scan/second scan and mount-
  conflict guarded). It intentionally bypasses `submitPlan`'s whole-document
  `validateDoc` so an unrelated hand-edited invalid row cannot block a valid
  import; the write uses `buildSaveOps`+`applyOps` (one revision fence and
  landed `docsEqual` check) and strips `disabled[name]` only for imported
  names while preserving other keys/rows/overrides. Because the browser
  snapshot is canonicalDoc-normalized and the servers array is written whole,
  existing non-object rows may be dropped, duplicate `serverName` rows collapse
  last-wins, and unknown/legacy fields can be stripped/default-materialized:
  existing row semantics are preserved for canonical unique rows, not byte-for-
  byte. Metadata predicates reject `${...}`, CR/LF/NUL/control/bidi/lone-
  surrogate text, URL userinfo/query/fragment, inline credential patterns and
  empty/edge-whitespace args; blocked items never become inputs. The risk
  acknowledgement is a UI gate for the new scan dialog only (controller/face
  callers do not check it; Add/Edit save/enable confirmation remains follow-up).
  A forced second scan cannot eliminate the tiny scan→mutate TOCTOU window
  (source changes, new official name, new workspace); those are recorded
  limitations with manager mount `failed{conflict}` as the official-name
  backstop. No per-item failed state exists: a single atomic mutate failure is a
  top-level `ok:false` left in the preview.
- The workspace rows show real workspaces only (`useWorkspaces` items) — no
  "all workspaces" pseudo-row — with the empty state text when none exist.
- Locale: both built-in locales registered in ONE call under namespace
  `mcp-scope.settings` with the `LocaleNamespaceMap` augmentation; every
  rendered string (labels, hints, validation, error banners, confirm copy)
  comes from the dictionaries — no hardcoded UI English. Namespace key union
  is compile-checked at both the register site and every `t()` call.
- Remaining runtime unknowns: (1) whether the settings scope's decode
  hook sees `{servers:[], overrides:{}}` defaults when the host registered no
  user layer (we treat `value === undefined` as empty doc, fine either way);
  (2) ~~exact settings-conflict remote error shape~~ — **RESOLVED**: the host
  refuses the write and the controller reports it as a conflict, never as
  success (`applyOps` read-back), and the captured error is in the M0 smoke
  transcript (`.smoke/logs/M0-raw.log`, a gitignored scratch path); (3) whether
  HMR/unload ordering ever races the remote `$on` disposers with
  `controller.start()` (all disposers are fiber-owned through one effect).

## 9. Browser half — style seat

The first pass rendered the section as "non-native in both themes": raw `<button>`/`<input>`
with inline styles and literal colours (`rgba(192,57,43,…)`, `#c0392b`,
`rgba(127,127,127,…)`), nothing reading the theme. `src/client/styles.ts` now
owns the surface's chrome.

### 9.1 Why a stylesheet string, not CSS modules or the primitives

The purity invariant (AGENTS.md) allows `lib/client.js` to require only
`react`/`react/jsx-runtime`, so all `@deepseek-ai/*` imports stay type-only —
which rules out the official CSS-module bundles (built for their own packages)
and also the `ui-primitives` components. The plugin therefore does what the
official bundles do internally: ship the CSS as text and append one
`style[data-plugin="@dsh-chamber/mcp"][data-plugin-css="@dsh-chamber/mcp/client.styles.css"]`
tag. `mountStyles()` runs in `apply` through `ctx.effect`.

Two things go beyond the official guard-and-append, because a bare "does the
tag exist?" check has two failure modes that matter here:

- **refresh** — a tag left by an earlier revision is re-filled with the current
  sheet, because an HMR cycle may apply the new code *before* the outgoing
  fiber's disposer runs; without it the page would keep painting the previous
  revision;
- **ownership count** — the number of live mounts lives on the tag
  (`data-refs`), so a second copy of this plugin in the same document (the
  chamber shell can host more than one instance per page) shares the one
  stylesheet, and whichever unloads first cannot strip it from under the other.
  The last disposer removes the tag.

Mirroring the primitive CSS rather than importing it also keeps the plugin
working on the single declared peer line
(`^0.4.0-alpha.1`; cordis `~4.2.2-alpha.4`) without a
compile-time dependency on the primitives' JS API — the geometry is copied from
the pinned generation, which §9.3 pins property by property.

One sheet moved on the 0.2.0 line and is deliberately NOT followed: the official
switch paints the OFF-state thumb with `--dsw-alias-switch-thumb` (absent from
the 0.1.7 theme; light `neutral-bluish-00`, dark `neutral-bluish-400`), while
this sheet keeps the pre-0.2.0 `--dsw-alias-label-primary-foreground`. A
`var(--new, var(--old))` fallback would follow the 0.2.0 theme automatically,
but the style gate's S4 forbids colour fallbacks on tokens (a fallback silently
defeats the token when it goes missing). The token was kept while 0.1.7 was
declared; that line is gone, so switching it outright is now a free follow-up —
NOT part of the generation move (the CSS and its style gate are unchanged).

### 9.2 What was replaced

| before | now |
|---|---|
| inline styles with literal colours/heights | classes off one token-only stylesheet |
| `border: 1px dashed rgba(127,127,127,.5)` form box | the panel's editing surface (`bg-module-platform`, r12, 14/16 padding) |
| raw `<button>` (OS default chrome) | `ui-primitives` Button capsules: `size="sm"` (h28/r14) for row and header actions, the figma `md` capsule (h36/r18) for the form footer; `outline` for dismiss/secondary, `primary` for commit, danger tint for destructive actions |
| raw `<input>` (OS default chrome) | official field vocabulary: h34/r8, `border-l4` hairline, `bg-layer-1`, 13px, `brand-primary` focus border, `label-dimmed` placeholder, dimmed when disabled, error border when invalid |
| raw `<input type="checkbox" role="switch">` | the Switch primitive's look (36×20 track, `brand-primary` when on, 16px thumb, 120ms slide) driven by the same controlled checkbox through `:checked`. The invisible input fills its box, so the box carries a 4px slop (with a cancelling negative margin) — a 44×28 target around the unchanged track, and the workspace row keeps a 30px minimum height so that whole target stays inside its own row: at a 20px row two neighbours' hit boxes overlapped by 6px and the lower input, painting later, stole the band (the bottom ~2px of a switch toggled the row below). The keyboard ring draws that same box (`outline-offset: 2px` plus the ring's own 2px, so the ring's outer edge IS the hit box), the switch box carries that slop through `padding: 4px; margin: -4px` (the 44×28 target lands on the row's 30px band without moving the track), the label is a plain `flex: 1` ellipsis element, and the track/thumb are `pointer-events: none`: the checked thumb's `transform` promotes it into the positioned paint layer AFTER the absolutely positioned input in DOM order, so without that line a real browser hit-tests the knob to the thumb and the click does nothing (the input must stay the topmost target; the decoration must not be hit-testable). In a workspace row the label spans the WHOLE text run and NO per-row state word is rendered at all — the switch carries on/off by itself (`role="switch"` + `checked`; a column of identical labels is noise, and the word used to swallow clicks as an inert sibling of the label). The detail block leads with the bulk pair in its header actions so a long list cannot push it past the fold, and from five workspaces it grows a name filter whose narrowing scopes that pair (`All on (N shown)`, and the pair is inert when nothing matches); the field stays on screen while a query is active (the threshold check ORs the query in), so deleting workspaces down past the threshold cannot strand hidden rows behind a control that is no longer there. That inline filter keeps the field GEOMETRY but not the official field fill: `bg-layer-1` reads as a white slab against the settings page, so it takes a transparent fill with the `border-l3` hairline our outline buttons use (the brand focus border stays). The rows are a responsive `auto-fill / minmax(220px, 1fr)` grid (a truncated workspace title keeps the workspace PATH in `title`), and they keep the workspace list's order — no state sorting — so a toggle never moves a row out from under the pointer. Row toggles are QUEUED behind one another rather than blocking: the controller judges a save against the document it read, so overlapping writes would report a spurious conflict — but making every row inert for the duration dimmed all switches on each toggle and read as the panel blinking. The queue keeps the writes serial and only the row whose write is running carries `data-pending`/`aria-busy` |
| native radios | the Pill primitive's pill (24px/r12, ghost-active fill + inset ring when selected) over the same real radios |
| literal-colour banners (`#c0392b` / green box) | token notices: failures on the danger tint with `state-error` text, the saved note as `state-success` text |
| opaque spans for transport/summary/credentials | the Tag pill (999px + `corner-shape: round`, 11/17) with the Tag tone palette: `outline` for the transport, `success`/`warning` (10%/12% `color-mix`) for configured/unconfigured refs, neutral for unknown |

### 9.3 Alignment table (checked, not asserted)

Every value below was read from the pinned dsh sheets (vendored upstream
packages at the authoring machine's
`/root/projects/dsh-chamber/vendor/harness-packages/@deepseek-ai` — not a path
inside this repo) and then verified against the
rendered surface with the local UI-preview harness — a Chromium audit of
`getComputedStyle` in both themes plus a source-level property diff. That harness
needs a running chamber build and therefore lives in the gitignored `.smoke/`
scratch tree: the table records the run, not a committed artifact. "same" =
byte-equal declaration.

| surface | reference (official) | result |
|---|---|---|
| section column | `ui-settings-models` `.section` | same (flex column, gap 12, max-width 720, `label-primary`) |
| section title | `.title` | same (16px/24px, 500) |
| header action / row actions | `ui-primitives` Button `.sm` + `outline` (what the official `settings.action` seat renders) | same (h28, r14, 0 10px, 12/18, `border-l3`); Edit / Remove / Disconnect / Test share that one capsule — one neutral frame — and the destructive action differs only by the error token on its LABEL |

### 9.4 Settings sidebar glyph (the official icon seat)

By default the settings nav row's mark is shell-owned: `navIcon(id)` hardcodes
one per known section id and falls back to the shipped settings gear for every
other id. The supported way for a third-party section to own its mark is the
official `settings.section.icon` list seat (a child of `sidebar.settings`): the
shell renders every row through
`renderSlot('settings.section.icon', { size, active }, { only: row.id,
fallback: navIcon(row.id) })`, so a contribution whose `id` equals our section
id paints that row.

`src/client/index.ts` registers `{ name:'settings.section.icon', id:'mcp-scope',
locale: NS }` with `McpSectionGlyph` (`src/client/tool-card/icon.tsx`) through a
nested `ctx.slots.inject`. The component is pure React, draws the shared plug
mark at the owner-provided `size`, inherits the row's `currentColor` and
ignores `active` (the row already tints the glyph). Registration containment is
the same as the section's: a throw or a missing seat degrades to the shipped
gear for that row, never to a broken browser half. `verify-client-artifact`
mounts a fake `settings.section.icon` seat and fails unless the registration
exists and the component renders the plug SVG at the owner's size.

The former `src/client/nav-icon.ts` DOM patch and its `verify-client-artifact`
nav seed are DELETED. Measured on the real shell, the row is
`button > span.navIcon > svg` + `span.navLabel` while the patch required a
first-child svg, so the patch was a no-op — the official seat is what actually
paints the plug.

### 9.5 Package artwork (the app-boot manifest icon)

The Plugins page does not read the style seat: it renders the package's
`icon` from `package.json` (or an exported `<specifier>/icon`) through
app-boot's `iconOf()`, which admits only a RELATIVE path inside the package,
a regular file, SVG/PNG/JPEG/WebP, at most 256 KiB, and hands the browser a
`data:<media>;base64` URL. This package ships `icon.svg` on the same 24-unit
canvas as the inline plug mark and declares it in `"icon"` and `files`.
Two constraints are load-bearing: an `<img>`-loaded SVG has no CSS context,
so the file carries a fixed ink gradient instead of `currentColor`; and it
must keep `xmlns` (with `gradientUnits="userSpaceOnUse"`), or the browser's
error handler silently falls back to the default artwork — the very state
the icon exists to end. Consumers are the installed plugin list (22 px), its plugin row
(30 px) and the detail header (36 px). `tests/host/icon-check.spec.ts`
renders `McpPlugIcon` and asserts its four paths equal the shipped file's, so
the two copies cannot drift; a declared-but-unreadable icon surfaces as a
`meta.error` diagnostic plus the default artwork.

## 10. Settings UI layout reference

Structural reference for the shipped browser half, derived from the views and
the style seat — open *Settings → MCP servers* in a live GUI for the rendered
result. The labels below follow the zh locale (the en locale is key-for-key
identical, `src/client/locales.ts`). `docs/mcp-desktop-layout.svg` is the
0.1-era card sketch and is deliberately NOT updated here: the code superseded
that shape with the list → detail → editor stack below.

### Where it lives

Registered into the official settings shell through the `settings.section` slot
(`id: mcp-scope`, `order: 25`): one column, max-width 720 px, gap 12 px, no child
slots, never replacing the shell.

```
┌──────────────────────── dsh Web GUI / chamber desktop ────────────────────────┐
│ ┌──────────┐ ┌──────────────────── Settings ────────────────────────────────┐ │
│ │ sidebar  │ │ ┌───────────┐ ┌──────────── MCP 服务器 ──────────────────┐ │ │
│ │          │ │ │ settings  │ │ MCP 服务器                  [+ 添加服务器] │ │ │
│ │ …        │ │ │ nav       │ │ MCP 只会在启用了它的 workspace 中运行。    │ │ │
│ │ 设置 ◀   │ │ │ 通用      │ │ [ 服务器 ] [ Workspaces ]  4 个 · 2 已连接 │ │ │
│ │          │ │ │ 模型      │ │ ── 列表 / 详情 / 编辑器（见下）──────────  │ │ │
│ │          │ │ │ 插件      │ │                                           │ │ │
│ │          │ │ │ MCP 服务器◀│ │                                           │ │ │
│ │          │ │ └───────────┘ └───────────────────────────────────────────┘ │ │
│ └──────────┘ └──────────────────────────────────────────────────────────────┘ │
└──────────────────────────────────────────────────────────────────────────────┘
```

### Servers list

```
[搜索服务器…]  [全部] [已连接] [需关注] [未使用]
┌──────────────────────────────────────────────────────────────┐
│ ● github        流式 HTTP   2/3 已启用         12 个工具   › │
│   已连接 · 同步于 14:03                                      │
├──────────────────────────────────────────────────────────────┤
│ ○ filesystem    stdio       未在任何 workspace 使用         › │
│   状态未知 · 未在任何 workspace 使用                         │
└──────────────────────────────────────────────────────────────┘
```

The row is the ONLY interactive target. It reports status, scope and tool count
and opens the detail; it carries no switch and no destructive action.

### Server detail

```
← 所有服务器
github  [已连接]  流式 HTTP        [断开] [测试] [重启] [刷新状态]
12 个工具 · 3/5 已启用

授权                                        [授权] [取消授权] [退出登录]
[已授权]  授权绑定此服务器的 URL 与客户端；任一变更都需要重新授权。

Workspaces (3/5)                          [全部开启] [全部关闭]
[搜索 workspace…]
alpha [switch]   beta [switch]   gamma [switch]   delta [switch]

Tools ▸   [搜索工具…] [复制列表]
  search_issues — Search issues

Configuration                              [编辑] [复制 JSON]
URL  https://api.github.com/mcp
AUTH_TOKEN  已配置  [清除]          同时被 gitlab 使用
工具调用超时 60 秒 · 启动超时 30 秒 · 关闭超时 5 秒

Availability
[switch] 允许运行
允许运行不等于启用：每个 workspace 仍需单独开启。

危险操作
[移除服务器]
```

An OAuth server in a waiting/failed state renders the same block with the
localized reason line and (while `waiting-browser`) the authorization URL plus
**打开授权页** / **复制链接**; a blocked popup shows the copyable URL inline.
An on-demand server renders the Tools section as the catalog card instead:
`按需目录 · N 个工具可用` and the hint that the model loads one tool first.

**Workspaces** is the first section because scope is the core model. A pending
optimistic switch keeps its new value; a failed write rolls back and leaves a
persistent inline error with Retry. **Availability** is the only global switch;
it is separate from scope on purpose. Test remains reachable even when the
runtime channel cannot produce a view. Credential clearing names every server
sharing the ref because the unset is global. Removal names the server, its
enabled-workspace count and the orphaned credential refs.

### Workspaces view

```
[ 服务器 ] [ Workspaces ]

alpha  · 3/5 已启用  ›
beta   · 0/5 已启用  ›
```

Selecting one workspace opens its server switches:

```
← 所有 Workspaces
alpha
3/5 已启用                             [全部开启] [全部关闭]
[搜索服务器…]
● github      [switch]   已连接
● filesystem  [switch]   已停止
```

The bulk pair writes ONE revision-fenced mutation through
`toggleWorkspaceServers` (one path op per server), mirroring the server→
workspaces batch. Globally disabled servers stay visible but cannot be enabled
here.

### Import from Codex and other apps (scan)

```
导入 MCP 服务器                         [×]
[ 启用范围 ] [ 八种来源，按来源分组 ]
Codex · /root/.codex/config.toml
[ ] server-a                （来源已停用：默认不选，勾选后导入即启用）
[ ] project 条目 /root/work ← Project work
[!] server-b  [无法导入]     ← blocked reason / same-name tag

风险确认（仅勾选的本地命令）：
列出完整 command + args + cwd，逐字与写入一致；未勾选确认不能继续
[取消]   [导入 N]

结果页（成功写入后始终显示，即使全部 imported；全 skipped 回 preview+stale）：
imported N / skipped M；逐项固定原因；Enabled in {N} workspaces
N=0 提示；未来 workspace 仍 OFF、无 workspace 的 session 不可见
```

Scope lives across rescans. Current and custom selections intersect with the
fresh registry. Losing every selected workspace requires a new confirmation.
Save-only disables the server in the same write. Exact names with matching
URLs or matching command, arguments and cwd are collapsed as `already-imported`
without a definition. Other occupied names remain blocked.

States are frozen as `closed | scanning | failed | preview{scan,sources,
workspaceIds,picks,stale,risk,importing,failureKey?} | done{sources,results,
enabledWorkspaces}`: sources show missing/access/syntax/limit, project groups
group Claude local entries, blocked/disabled/same-name tags explain reasons,
default picks exclude project-local and source-disabled entries, and
exact-name picks are mutually exclusive. Confirming sets `importing` (locks
all controls, closes cancel/backdrop/Escape while writing) and forces a second
scan; failure/empty effective picks return to the preview with fixed
`failureKey`/stale notice and reset picks/risk/ack, partial picks call
`importServers` once, and a successful write always shows the result page.
The existing editor paste import stays separate (§6) and retains its warnings
and draft-prefill behavior.

### Editor

```
← 所有服务器
添加 MCP 服务器
[ 从 Codex 等应用导入… ] [ 导入 JSON 或 TOML… ] [ 粘贴命令 ]
名称 [github]          传输方式 [stdio] [HTTP]
命令 / URL
Workspaces 范围在这里不编辑：保存后进入详情开启。
环境变量 / 请求头（值只写，留空保留已存值；可显示/隐藏）
高级设置 ▸（工作目录、启动/关闭/工具调用超时、工具加载：全量/按需）
OAuth ▸（仅 HTTP：启用浏览器授权、可选 clientId / scope）
[取消]  [保存并测试]                 ← sticky footer
```

Validation is submitted, not hidden behind a disabled Save: the summary lists
every problem and focuses the first invalid field. A multi-server JSON paste
offers a candidate list. Non-secret draft fields persist in sessionStorage;
secret values are deliberately never persisted. The editor is a separate view,
so it no longer freezes the list.

### Interactions worth knowing

- The runtime snapshot refreshes once per settings-document revision, then on a
  10 s visible interval (30 s after a failed pass). The detail also has a
  per-server **刷新状态** action. A failed full refresh keeps the last good
  views and shows the compact stale banner whose **重试** re-runs the full pass.
- **Connect / Disconnect / Restart** are real lifecycle actions (a manual stop
  latches until the definition changes or Connect is pressed); **Test** probes
  on a throwaway connection unless the live generation is already connected.
- **Authorize / Cancel authorization / Sign out.** The authorize click opens
  the popup synchronously and navigates it to the URL from the action's
  attempt view; a blocked popup keeps the URL as a copyable fallback. Sign out
  asks for confirmation and the host performs retire → dispose → unmount →
  delete grant → remount. Completion is picked up from the action response and
  the forwarded `credentials/record-updated` event, not a tight timer.
- Scope and allow writes are immediate, optimistic and undoable. All document
  writes (scope, allow, add/edit, remove, clear) share the section queue; the
  controller's write tail also serializes across mounts, so overlapping
  surfaces (including a reopen) cannot produce spurious revision conflicts.
- Save order for the editor: dirty credential values first
  (`credentials.set`), then ONE revision-fenced `mutate` of the settings
  document; a conflict re-reads and reports instead of retrying blindly.
- Success is transient (a `role="status"` toast/note). Errors are persistent
  inline notices with Retry and a dismiss action; no failure auto-retires.

The two session lanes (the MCP tool-call transcript and the registered-tools
notice) are not part of this page; their contract lives in §5(f) and §6.
