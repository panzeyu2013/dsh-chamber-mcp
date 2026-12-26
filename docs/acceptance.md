# Acceptance matrix (locked scope + the extended line)

Source: the locked MVP requirements, extended on 2026-09-14 by the
runtime-visibility / configuration-completeness line (0.0.3); re-based on 0.1.0
by the default flip (**R2/R3**: MCP is OFF until a workspace enables the pair)
and the UI review that followed (E7); re-based again on 0.2.6 by the single-line
support window and the architecture-A landing
(connection layer retired into the official `McpClientHost` instance), and on
0.2.7 by the read-only official-plane ledger/long-poll/probe diagnostics
(E14–E15; §Known limitations), and on 0.2.8 by runtime action liveness (client
budgets/ActionSession, host lanes/seams/journal, additive wire; §Known
limitations). The post-0.3.0 import-absorption line adds E16 (host-only read-only
Codex/Claude scan import; §Known limitations), and 0.3.2 extends the import entry
points (Add-server batch import, browser-local config file selection) and hardens
settings saves. Version 0.4.0 extends host import to eight sources, adds
workspace selection and save-only import, and uses dsh session membership
for workspace authorization. Each row: requirement → how we prove it (smoke / unit / E2E) →
evidence location.

## Must (MVP)

| # | Requirement | Proof method | Evidence |
|---|---|---|---|
| R1 | Settings → MCP section with server rows + add/edit/remove forms; management is UI-native (the settings document stays hand-editable by design) | jsdom render/flow tests of the real components + `scripts/verify-client-artifact.mjs`; recorded scripted Chromium click-through passes cover 0.3.0–0.3.2 (see Gate evidence; the harness scripts live under `.scratch/`, not in the repository), and an unscripted 0.1.0 desktop pass also informed the initial UI review | tests/client/section-render.spec.tsx, scripts/verify-client-artifact.mjs, docs/acceptance.md §Gate evidence, docs/design.md §9 |
| R2 | **Default OFF (0.1.0, supersedes the original):** after add, the server is configured but effective NOWHERE until a workspace explicitly enables it | unit (evaluation fn) + E2E two workspaces | tests/host/agents.spec.ts, tests/host/model.spec.ts |
| R3 | A session can see MCP tools only for servers explicitly enabled in its workspace. | Compare five actual model requests in one directory, including an unassigned session and a live switch reversal. Missing requests fail the run. | `npm run test:smoke` (M1) checks both `mcp__fixture__echo` and `mcp__fixture__env_report` on the enabled side and no fixture tool on the disabled side. See also `tests/host/agents.spec.ts`. |
| R4 | Distribution: ordinary third-party dsh plugin, user-installed per dsh; chamber not seeded, not bundled, zero code involvement | install test on scratch instance; chamber untouched | `npm run test:smoke` (M0) |

## Extended (0.0.3 — supersedes the original cuts C3–C5; 0.2.6 adds E12–E13, 0.2.7 adds E14–E15, import line adds E16)

| # | Requirement | Proof method | Evidence |
|---|---|---|---|
| E1 | Global enable switch: `disabled: { [serverName]: true }` (own-property presence = off); a disabled server is never mounted, its tools are revoked everywhere, and re-enabling starts it fresh (an http+OAuth row provisions its seat/host lazily when the authorize action runs, so authorization still works while disabled without paying the seat cost up front). ONE atomic path op per toggle; per-workspace toggles never touch the map. The UI exposes it only under detail **Availability**, never as an ambiguous list-row switch. | shared-model unit tests + manager reconcile tests + controller regression tests + detail render tests | tests/host/model.spec.ts, tests/host/upstream-lifecycle.spec.ts, tests/client/controller.spec.ts, tests/client/section-render.spec.tsx |
| E2 | Document-level connection/tool budgets: `toolCallTimeoutMs` (legacy `timeoutMs` read-compat alias) applies to each call/resource request, plus `startupTimeoutMs` and `closeTimeoutMs`; absent = the upstream defaults (60 s / 30 s / 5 s). The mounted host validates the resolved values | shared-model/validator tests + the document→upstream adapter tests + the definition contract suite | tests/host/model.spec.ts, tests/host/host-config.spec.ts, tests/tools.spec.ts |
| E3 | Runtime status over the Connection carrier: `GET /api/mcp-scope.status` returns the versioned bounded view (phase, configured, attempts/maxAttempts, retry, timestamps, tool count, token-free authorization attempt view, fixed host-generated error code — never remote text) for every document server; `?server=` projects one entry | route envelope tests + wire-projection tests + manager view tests incl. a raw-text-never-crosses assertion | tests/host/routes.spec.ts, tests/host/status-mapping.spec.ts, tests/host/upstream-lifecycle.spec.ts, tests/host/oauth-authorization.spec.ts |
| E4 | Manual connect/disconnect/restart: disconnect is a first-class `stopped` state that revokes tools and survives unrelated settings commits — including while the pre-teardown probe drain still runs (the status is detached before the drain, so the wire reads `stopped`, never `unknown`); Connect or Restart (or a definition change) clears the latch; reconnect-budget exhaustion reads `failed` | manager lifecycle tests + detail render tests | tests/host/upstream-lifecycle.spec.ts, tests/host/lifecycle-regressions.spec.ts, tests/host/manager-liveness.spec.ts, tests/client/section-render.spec.tsx |
| E5 | Test connection: throwaway probe through the seat's private host when down; read-only live report when connected (no second process/connection); an OAuth-required refusal surfaces as the fixed `oauth-required` code | seat/probe tests + manager read-only test + route code mapping | tests/host/server-seat.spec.ts, tests/host/upstream-lifecycle.spec.ts, tests/host/routes.spec.ts |
| E6 | Tool identity on demand: `GET /api/mcp-scope.tools?server=NAME`, capped (200 entries, name 200 / description 500) with the true `total`, never schema bodies; unsynced/down → `not-connected`; an on-demand server answers `mode:'catalog'` with an empty entry list and the offered count; the entry carries `publicName` only (the raw MCP name is never on the wire) | route tests + status/tool-list projection tests + pure `capToolList` bounds test | tests/host/routes.spec.ts, tests/host/status-mapping.spec.ts |
| E7 | Configuration completeness: independent Add/Edit view with import-first quick start, per-server startup/close/tool-call timeouts, tool-loading mode, OAuth fields (http only), unsaved-changes guard, clipboard paste (command / `.env` / header lines), Codex TOML and Claude Code project previews, multi-server JSON candidate selection (tolerant JSONC read: brace-less section, comments, trailing commas, fences, wrapper keys, arrays), browser-local config file selection (Codex TOML; Claude Code, Cursor, VS Code and OpenCode explicit JSON/JSONC maps; 4 MiB file and 256 selectable entries; one unmodified entry fills the draft without uploading), submitted validation summary + focus, import warning list for fields this line does not carry, show/hide secrets, advanced disclosure, non-secret draft persistence, server name/state filters and a workspace name filter | pure parser/draft tests, controller action tests, editor render/flow tests | tests/client/import.spec.ts, tests/client/draft.spec.ts, tests/client/controller.spec.ts, tests/client/section-editor.spec.tsx, tests/client/import-dialog.spec.tsx, tests/client/section-render.spec.tsx |
| E8 | Runtime status never breaks the document UI: a missing route, failed fetch or malformed envelope degrades to `unavailable`/`error`, a wire `unknown` state — or a server the snapshot has no row for yet — reads as "status unknown" (never as "not started" or a fabricated "stopped"), and Test stays reachable | runtime store tests + detail degradation test + status-word render test | tests/client/runtime.spec.ts, tests/client/section-render.spec.tsx, tests/acceptance/section.acceptance.spec.tsx |
| E9 | List → detail → editor information architecture: server rows carry status/scope/tool count only; detail owns scope, tools, configuration, availability and danger; a mirror Workspaces list/detail batches one workspace through ONE `toggleWorkspaceServers` mutation | view render tests + acceptance capability tests | tests/client/section-render.spec.tsx, tests/acceptance/section.acceptance.spec.tsx, tests/client/controller.spec.ts |
| E10 | Optimistic, serialized writes: scope/allow toggles show their new value before the write settles, roll back on failure, persist an inline error with Retry, and can be undone (a bulk Undo restores each row's pre-batch value — mixed sets included — in ONE revision-fenced mutation, never as two half-atomic writes); every document write shares one serial queue so two surfaces cannot race the revision fence | flow tests (deferred writes, rollback, queue order, unmount, cross-mount revision reuse) + acceptance optimality tests | tests/client/section-render.spec.tsx, tests/client/controller.spec.ts, tests/acceptance/section.acceptance.spec.tsx |
| E11 | Destructive actions are specific: remove names the server, enabled-workspace count and orphaned refs; clear-credential names every server sharing the ref (the unset is global); sign-out names the stored authorization it deletes; all use a focus-trapped confirmation and reversible switches never confirm | flow tests + controller cascade tests | tests/client/section-render.spec.tsx, tests/client/controller.spec.ts |
| E12 | **On-demand tool loading (0.2.6):** per-server `toolLoading: 'eager'` / `'on-demand'`; the mounted client lists only the loader tool (`mcp__<serverName>__load_tools`) and renders the per-server catalog; a loaded tool enters an agent scope only through the applier's admission (workspace gate + delegation `toolFilter` narrowing, revocable); loaded records survive gate flips and same-epoch reconnects, and a generation change forgets them. The UI shows the catalog count/hint, the transcript titles the loader row "Load tools", and the registered-tools notice parses the catalog with an anti-spoof loader-sentence signature | applier-admission tests + fail-closed visibility tests + production-seam gate + client tests | tests/host/applier-admission.spec.ts, tests/host/facade.spec.ts, tests/host/upstream-mount-gate.spec.ts, tests/client/section-render.spec.tsx, tests/client/tool-card.spec.tsx, tests/client/injection.spec.ts |
| E13 | **OAuth browser authorization (0.2.6, O2):** http-only `oauth` block (refused for stdio and beside an `Authorization` header), persisted per-row credential key confined to the plugin namespace `mcp-client/mcp-scope-*` (legacy rows derive the same namespace; `validateDoc` checks row-level grammar only, so a document holding a foreign or duplicate key stays editable — save/migrate/remove/toggle — and the host is the fail-closed authority: mount/probe/reconcile project `failed{config}`, the three OAuth actions (authorize/sign-out/cancel-authorization) answer `config` through the same precheck, and a mounted row that starts sharing a record is revoked; the editor shows an edit-only migration notice and re-derives a plugin key on save; pinned by tests/host/oauth-authorization.spec.ts), the official browser flow through the seat's private isolated host (PKCE S256/DCR/`webserver/request` callback), a token-free attempt view on the wire, the authorize/cancel/sign-out actions, the grant committed in the credentials domain and refreshed by the mounted instance, and the sign-out ordering with its cleanup guard (the bypass opens only for a non-absent latch whose EVERY merged cause is `owner-budget`, re-checked at lane start and immediately before `deleteRecord`; the unmount reuses the cached seat stop so an unconfirmed close is never treated as clean; any other latch answers the fixed cleanup 409 and keeps the grant); the UI renders reason lines, Authorize/Authorize again, Cancel, confirmed Sign out and a copyable URL fallback | owner/registry/wire tests + real-host acceptance against the fake authorization server + route tests + key/migration client tests | tests/host/oauth-authorization.spec.ts, tests/host/oauth-acceptance.spec.ts, tests/host/routes.spec.ts, tests/host/model.spec.ts, tests/host/host-config.spec.ts, tests/client/controller.spec.ts, tests/client/draft.spec.ts, tests/client/section-editor.spec.tsx, tests/client/section-render.spec.tsx |
| E14 | **Official-plane read-only ledger (0.2.7):** the full runtime status carries `host: HostFleetView` projected from the official `mcpManager.list()` (cap 200 fleet rows; `configured` flag only — upstream does not distinguish registered vs configured origins), with fixed phases/codes and no `lastError`/cleanup text/attempt id/URL; the settings section shows a read-only Host MCP tab with no test/restart/authorize controls; polling no longer gates on a non-empty document so a late official plane recovers, and a failed/unavailable pass shows the section stale banner with a non-silent Retry even when the document (and the Host tab) is empty | host projection/route/client tests + jsdom host-tab render + SECRET canary | tests/host/status-mapping.spec.ts, tests/host/routes.spec.ts, tests/client/runtime.spec.ts, tests/client/section-render.spec.tsx |
| E15 | **Refresh and probe diagnostics (0.2.7):** full status `?wait=1..25` long-poll with `waited:true`, immediate mount/action/Host-tab paths and abort-on-immediate, 10 s fallback; `test` accepts bounded probe options; its fresh-probe path returns sanitised `durationMs`/`serverInfo` (the bare connected test returns only the live count); a globally disabled/manual-stopped row is probeable through a temporary released seat (OAuth/attempt exempt); `safeErrorText` redacts URL query/fragment, Bearer/Basic and credential assignments | route/runtime/manager tests + log redaction tests | tests/host/routes.spec.ts, tests/host/upstream-lifecycle.spec.ts, tests/host/log.spec.ts, tests/client/runtime.spec.ts |
| E16 | **Multi-source MCP scan import:** read-only host `GET /api/mcp-scope.imports` on the Connection carrier reads the eight user-level sources listed in README.md, never repo files or other sources, never env/headers/tokens/OAuth/tool policies, and never writes settings/credentials/connects servers; it returns frozen bounded DTO with ordered sources, `workspaceIds`, allowlisted final-write `definition`, 36-char hash ids, singleton-importer HMAC digests and the closed blocked/skip/error tables (no raw parser/OS/file text). The browser previews multi-select with exact-name exclusivity, blocked/disabled/same-name tags and project groups, requires complete local-command risk confirmation, then forces a second id+digest scan before `controller.importServers` performs ONE revision-fenced mutate: new rows (never overwriting existing rows) + `overrides` for selected current workspaces (default all) + removing orphan grants and setting `disabled[name]` only for save-only and preserving other rows/overrides/disabled; source-disabled picks follow the selected scope; future workspaces stay OFF and workspace-less sessions stay invisible; a successful result page is always shown with imported/skipped fixed codes and `Enabled in N workspaces`; all-skipped returns to preview+stale and failures stay top-level with no per-item failed. The same dialog opens from the Add server editor, and an unfinished Add draft remains mounted. Paste import remains independent (existing tolerant parser, warnings and `enabled:false→disabled` semantics); exact-only naming vs upstream `credentialRef` normalization, stricter input/URL/type/args/priority rules, TOCTOU window, display/id bounds and canonical existing-row rewrite limits are recorded under Known limitations | host scan/route/importer tests + controller/flow/dialog tests + black-box acceptance + canary/locale/purity gates | tests/host/import-route.spec.ts, tests/host/import-gate.spec.ts, tests/client/import.spec.ts, tests/client/controller.spec.ts, tests/client/runtime.spec.ts, tests/client/import-dialog.spec.tsx, tests/acceptance/import-rules.spec.ts, tests/acceptance/import.acceptance.spec.tsx, tests/client/locales.spec.ts, tests/host/routes.spec.ts |

## Cut (must NOT exist)

| # | Cut item | Guard |
|---|---|---|
| C1 | toolPolicy allow/ask/deny | not in config schema (test asserts schema shape) |
| C2 | custom naming | naming constant `mcp__<serverName>__<tool>` only |
| C3 | ~~server-status visualization~~ | **superseded by E1/E3** (0.0.3) |
| C4 | ~~on-demand connect/reconnect~~ | **superseded by E4** (0.0.3) |
| C5 | ~~server pause key~~ | **superseded by E1** (0.0.3) |
| C6 | CLI/command management surface (the settings document is hand-editable by design) | no CLI command added |

## Data model

- `servers: ServerDef[]` — stable identity `serverName`. A row carries the
  transport form plus optional upstream-named knobs (`toolCallTimeoutMs` with
  the legacy `timeoutMs` read-compat alias, `startupTimeoutMs`,
  `closeTimeoutMs`, `toolLoading`, `reconnect` import pass-through) and, for
  http rows, an explicit `oauth` block. The three hidden knobs
  (`maxInstructionBytes`/`catalogDescriptionMaxLength`/`failOnStartupError`)
  are NOT import pass-through: the schema does not declare them, but unknown
  keys pass through schemastery and the normalizer preserves the known ones, so
  hand-edited documents survive; the editor import strips them (with
  `expandTemplates`) and warns. Credential carriers are the editor-written `env`/`headers` **template
  maps**: the document stores the `${credential:REF}` template string, the
  mounted host resolves it to the credential value at connect time and never
  persists the value; the old `envKeys`/`{name,ref}` rows remain read-compat
  and are translated once by the host adapter.
- `disabled: Record<string, true>` — sparse global off-switch, OWN-property
  presence = OFF (it is a hard kill no workspace enable can override); flat so one
  toggle is one atomic path op.
- `overrides: WorkspaceOverrides` = `Record<string, Record<string, true>>` —
  recorded = explicitly ON; dict-of-dicts so a toggle is one atomic path op.
- Enablement is two predicates combined at the call sites (`src/agents.ts`,
  `src/manager.ts`, the client gate): `isEnabled(overrides, w, s)` (the override
  row HAS an OWN property `s`, `Object.hasOwn`) AND NOT
  `isServerDisabled(doc, s)`. The default is OFF — a new server, a new workspace
  and a fresh session register no tools until the pair is explicitly enabled —
  and prototype-member server names keep working.
- Decisions: subagent/delegation children ARE adopted — an unassigned child follows its
  parent session to the owning workspace — and the narrowing a **continuable**
  child's delegator declared is mirrored per name from that child's OWN durable
  `subagent/descriptor` (`src/delegation.ts`; one-shot descriptors persist no filter
  and are logged, never guessed; a descriptor that cannot be folded fails open with a
  warning; both limits are recorded in `docs/design.md` §4);
  workspace membership is re-derived per push/reconcile;
  credential values with CR/LF/NUL are rejected at the transport.
- Storage: dsh settings domain (plugin namespace) + credentials domain
  (write-only values; OAuth grants live there under the row's
  `mcp-client/mcp-scope-*` credential key — persisted for new rows, derived
  `mcp-client/mcp-scope-<sha256[:16]>` for legacy rows — and are only ever
  deleted by this plugin); per-instance isolation via DSH_HOME.

## Known limitations

The architecture that produces the shipped-line limitations is
`docs/design.md` §5(g) — the authoritative description and the canonical
register of the limits the line carries; this page keeps the user-facing copy
plus the repo evidence/process limitations. The deferred register is canonical
there too (§5(g) "Deferred register"), not duplicated here.

**All remaining upstream capability differences below are FEATURE-POSITIONING
differences, not accidental drift or un-fixed bugs** (the A2 row is explicitly a
near-sync validation tradeoff; the peer-range note is provenance, not a
capability cut). They follow from the plugin's chosen
scope: per-workspace gate/default OFF, read-only official-plane ledger,
token-free wire, no global/ACP/register/public service API, bounded capture/probe
safety caps, and the local long-poll instead of upstream's push stream. Any
non-functional divergence inside that scope (config validation, probe lifecycle,
tool-description sanitization, status row validation, watch wake) is treated as
sync work and is not listed here as a positioning cut.

The positioning differences are specifically: per-workspace gate/default OFF;
read-only Host ledger vs official fleet actions; token-free/raw-text-free wire;
no global manager service / ACP / `register()` / public Remote; 2000 default
capture cap (configurable 10000) and 30 s/512/4096 probe caps; local long-poll
instead of upstream push; default live `test` with explicit fresh; per-server
probe single-flight; and the A2 host-warning/row-refusal tradeoff.

- Scripted real-browser passes are recorded under Gate evidence for 0.4.0, 0.3.2,
  0.3.1, 0.3.0, 0.2.8 and 0.2.7; 0.2.9 recorded the pass as not re-run. The harness
  scripts live under `.scratch/` rather than in the repository. An unscripted
  0.1.0 desktop pass also informed the initial UI review (workspace switches,
  filters, notice row); the jsdom flows and shipped-bundle preview harness
  remain the fast per-commit render gates.
- Close/cleanup semantics now belong to the mounted instance; what the plugin
  still proves itself is the CLEANUP GUARD: an unconfirmed `McpCloseResult`
  projects `failed{cleanup}`, retains a `configured:false` orphan row and
  blocks remounting (pinned by `tests/host/status-mapping.spec.ts` and
  `tests/host/upstream-lifecycle.spec.ts`; user-facing copy under **Cleanup
  guard until quiescence, else Host process restart** below). The upstream attach-time close timing (~2 s on
  stdio) and its give-up branch are upstream behaviour and are no longer
  asserted here; the legacy `toolResult` branch and the hand-rolled pagination
  guards are gone with the 1.x client, so they need no test at all.
- **MCP import (scan + paste).** The new scan dialog is a
  read-only host scan of the eight user-level sources listed in README.md
  — it never scans repo `.mcp.json`/`.codex/config.toml` or other sources,
  never reads/returns env/headers/tokens/OAuth/tool policies (no warnings/draft
  codes), never writes official settings/mcpManager/credentials, and never
  connects/starts a server. It reads only name/type/transport/executor/environment_id/command/
  args/cwd/url/serverUrl plus source disable markers (`enable`, `disabled`, `enabled`, Claude
  `disabledMcpServers`) and Claude project scope markers (`projects.<dir>`);
  the final written definition carries only stdio command/args/cwd or http(s)
  URL plus the `disabled`/override semantics. Compared with upstream rc1 it is deliberately stricter: URL
  non-http(s) → entry detail url; URL userinfo/query/fragment/control/bidi/lone
  surrogates and inline credentials → credential; `${...}` template block;
  args empty/edge-whitespace block; Codex explicit `type` compatibility check
  and both-source command+url rejection; exact-only name conflict (no
  `credentialRef` normalization; `Foo-Bar`/`foo_bar` coexist) with existing
  rows + full `managedPlaneNames` + `manager.runtimeStatus()`
  tracked/orphan names + process-wide `cleanupLatchNames()`; complex-condition blocked-priority
  deviations are frozen by the table. Limits/display: 4 MiB files, bounded
  paths/names/projects/fields, 128/256 items, 16/20 KiB definition/item, 8 MiB
  response, 1024×256 B workspaceIds, 15 s scan budget; blocked names/projects
  use bounded display and 36-char hash ids (raw values never cross the wire).
  Import is A-architecture: host scan is read-only; the browser forces a second
  scan matching id+digest and writes through the existing controller settings
  pipeline (one revision-fenced `scope.mutate` + landed `docsEqual` check),
  enabling selected current workspaces (default all including those with no sessions) and
  clearing stale grants for imported names. Save-only keeps servers disabled. **Future workspaces stay OFF and
  sessions outside every workspace stay invisible** (no wildcard). The
  scan→mutate TOCTOU window (source changes/new official name/new workspace) is
  a recorded limitation with the manager mount `failed{conflict}` backstop.
  Risk acknowledgement is a UI gate for the new scan dialog only (direct
  controller/face callers do not check it; Add/Edit save/enable confirmation is
  follow-up). After a successful write, results are always shown (including
  all-imported), with no per-item failed state (an atomic mutate failure leaves
  the preview; all-skipped returns to the preview with a stale notice); this
  differs from upstream rc1's auto-close. Import bypasses whole-document
  `validateDoc` so unrelated hand-edited bad rows cannot block it, but the
  servers array is written whole from the canonicalDoc-normalized snapshot:
  non-object rows may be dropped, duplicate `serverName` rows collapse
  last-wins, and unknown/legacy fields may be stripped/default-materialized —
  semantic preservation is promised only for canonical unique existing rows,
  not byte-for-byte. Existing **paste import** (editor button) is unchanged:
  browser-local parsing, tolerant JSON/TOML/JSONC, warnings, write-only
  credential prefill, draft prefill, and source-disabled → global `disabled`
  semantics; it never scans host files or infers a workspace. The scan route
  uses fixed route errors 400/413/503/500 (never 404); an envelope-less old-host
  404 degrades to fixed `unavailable` without killing the cached base for the
  other three routes, and the scan call budget is 15 s. Tool filters,
  approval policies and auth/env fields do not transfer in either path.
  Browser-local config files read only an explicit MCP map from one
  user-selected file — Codex TOML or JSON/JSONC (`mcpServers` / `servers` / `mcp`;
  including Claude Code projects, Kimi Code, ZCode, Antigravity, Cursor,
  VS Code and OpenCode, with a 4 MiB
  file and 256 selectable entries) — stay in the browser, fill one draft without
  uploading, keep disabled entries disabled, and never copy env/headers/OAuth/tool
  policies. The batch scan dialog can also start from the Add server editor; a
  pending read is invalidated by typing, closing or starting another read, and an
  unfinished Add draft stays mounted.
- **One supported generation.** The current checkout targets dsh
  `0.4.0-alpha.1`. See the v0.3.2 gate for dsh `0.3.0-alpha.1` and the
  v0.2.9 gate for dsh `0.2.3-alpha.4`. The multi-line window ended with v0.2.5. On the pinned
  generation `ctx.root` no longer exists: the three reads are
  `ctx[Context.root]` (direct, no shim). `AgentRegistry.roots()` — removed on
  the 0.2.2-rc.3 line before this move — is not read; the manager adapter and
  the applier's registry projection use `list()`.
- **The official global-plane MCP manager is a different plane; a same-name
  configuration is a hard mount error.** The Web profile mounts
  `@deepseek-ai/dsh-mcp-manager` through `dsh-web-app`'s `mcp-manager` row (the
  0.4.0-alpha.1 composition still carries it): it manages one Host-wide fleet
  (Settings, `${credential:…}` templates, status/restart/probe) and registers
  each enabled server's tools in the global layer. This plugin still owns the
  per-workspace gate, and the two planes coexist — but the plugin now mounts
  through the upstream `McpClientHost`, whose per-application-root
  `serverName` reservation makes a duplicate a hard mount error. The host half
  pre-checks the official plane read-only (`ctx.get('mcpManager')?.list()`,
  structural; an absent service means no pre-check), maps it to
  `failed{conflict}`, and also classifies the mount-race rejection text into
  the same fixed code — not shadowing and not two independent processes. Keep a
  given server name in one place. The 0.2.7 Host MCP tab is a READ-ONLY
  official-plane fleet panel; same-name conflict detection remains a separate
  `failed{conflict}` row/notice. The plugin's keyed tool-card row keys
  on the exact wire name, so it still renders those official-manager calls. The
  M0 smoke boots with the official manager mounted and checks the plugin's own
  namespace/row stay healthy.
- **`npm run test:smoke` packs the current build.** `npm pack` runs the
  `prepack` hook (`scripts/build.mjs`), so the smoke always packs a fresh
  `lib/` from `src/`; a stale `lib/` can only be exercised by a manual pack with
  `--ignore-scripts`.
- Delegation children (`origin: 'subagent'`) ARE adopted: an unassigned child follows its
  parent session to the owning workspace, and the narrowing its
  delegator declared — the durable `subagent/descriptor` a continuable child carries
  (`toolFilter: {allow?, deny?}`) — is mirrored per name, so a server whose names are
  all filtered out publishes neither tools nor its context. A descriptor that cannot
  be folded (newer version, malformed payload, a generation without the read API)
  fails open with a warning: the workspace enablement stays the gate.
- Delegation inheritance is covered by unit tests (`tests/delegation.spec.ts`, the
  `allow`/`deny` math) and integration tests over a REAL ToolRuntime + real dsh-scope
  agent scopes (`tests/host/agents.spec.ts`: adoption through the listener and the boot
  scan, per-name mirroring, whole-server withholding INCLUDING its context, fail-open on
  unreadable/malformed descriptors, and a seeded fork whose inherited prefix carries a
  parent's descriptor). The live smoke (`npm run test:smoke`) exercises the root-session
  lifecycle; it does not delegate, because the driver's mock LLM answers with fixed text —
  scripting a `subagent` tool call and asserting the child's `request/header` tool array
  is the open end-to-end item.
- Under a `ptc` agent preset the request header lists only `run_code`; the
  registered-tools notice still reports the set, because it also reads the names
  the rendered system prompt declares. A request whose system prompt page left
  the bounded window AND whose header carries no MCP names shows no notice
  (MCP names still render per call through the tool-row lane; see
  `docs/design.md` §5(f)).
- With MCP off by default, a session with no enabled (workspace, server) pair
  registers no tools and the registered-tools notice renders no row at all; the
  settings section is the only surface that reports why. A transcript-side
  "MCP is off" hint is deliberately not shipped yet (the notice cannot always
  distinguish "off" from "this window lost the page that names the tools").
- The notice only reports names a CONFIGURED server owns, and it reads the
  settings document once per assembled request header: while that document is
  still loading (the store reports an empty list), the header renders no row and
  the engine does not re-evaluate that Context when the document arrives — the
  next request assembles a new Context and emits it, so the gap lasts at most one
  request.
- **OAuth callback reachability; OAuth on this line only.** The browser flow's
  redirect URI is the host webserver's `getOrigin()` +
  `/mcp/oauth/callback/<sha256(credentialKey)>`, and the user's browser must be
  able to reach that origin directly. A proxied/reverse-proxied browser cannot
  finish the flow, a changed bind address/port re-registers the dynamic client,
  and authorization-server / MCP OAuth requests require HTTPS or loopback HTTP
  (redirects are rejected). OAuth also needs the composition to mount
  `authorization` + `webServer`: a headless/partial composition answers the
  fixed `oauth-unavailable` code (the host logs one boot warning when OAuth rows
  are configured). OAuth exists only on the declared `0.4.0-alpha.1` line — the
  old lines have no OAuth surface and are no longer supported. An explicit
  `oauth.credentialKey` must stay in this plugin's namespace
  (`mcp-client/mcp-scope-*`), but that is a HOST fail-closed rule, not a document
  rule: `validateDoc` checks only the row-level grammar/shape, so a document that
  still holds a foreign `mcp-client/<other>` key or two rows sharing one key stays
  editable (save/migrate/remove/toggle) instead of locking every write behind
  `invalid`. At mount/probe/reconcile the offending row projects
  `failed{config}`; the OAuth actions answer `config`; a mounted row that starts
  sharing a record is revoked; the foreign record is never read or deleted by the
  plugin. In EDIT mode the editor recognises such a key on load, clears it and
  shows the fixed migration notice (an Add mints a fresh key); saving that row
  writes the derive-by-name key for the row's persisted server name
  (`mcp-client/mcp-scope-<sha256(serverName)[:16]>`), so the next connect needs
  one fresh authorization while the old foreign grant stays in the credentials
  domain (unreferenced). The in-repo
  acceptance suite drives the real official flow against an in-process fake
  authorization server; the actual popup/browser callback is a manual check.
- **On-demand tool loading outside the tool restrictions.** Loaded tools are
  admitted per agent (`admit()`: workspace gate + subagent `toolFilter`
  narrowing, revocable), but upstream's formatted catalog text may still name
  tools a subagent's filter excludes; eager fan-out is filtered. Rewriting the
  catalog would mean wrapping upstream prompt text (deferred). The tool-list
  route deliberately cannot list an on-demand server's definitions
  (`mode:'catalog'` carries the offered count only), so the UI shows the
  catalog hint instead of a table until the model loads tools.
- **Template support boundary.** The mounted host expands `${credential:REF}`
  in command/args/cwd/url and in the `env`/`headers` template maps; mixed
  env/header values (literal text + a token) are reject+warn on import
  (deferred), a literal `${...}` in a templated field is a configuration error
  at save time, and `expandTemplates` is DERIVED from the text (never stored).
- **Cleanup guard until quiescence, else Host process restart.** An unconfirmed
  instance/owner teardown reports `failed{cleanup}` and blocks remounting; a
  removed row stays on the status wire as a `configured:false` orphan row. ONE
  process-wide store holds the latch. A budget-cause latch (a seat/owner/teardown
  budget breach whose abandoned seams may still run) is released only when the
  definition changed AND every abandoned seam confirmed quiescence; an
  upstream-unconfirmed close (`closeConfirmed:false` / `cleanupError`) and an
  absent-row latch are terminal for the process, so only a Host PROCESS restart
  recovers them (no blind teardown retry). A plugin fiber reload keeps the
  module-level latch; a full module re-import loses it (see the refactor
  limitations below — an unsafe state, not a recovery). `sign-out` may bypass
  the quarantine ONLY under an OWNER-BUDGET latch: the latch must not be an
  absent row and EVERY merged cause must be `owner-budget`; the bypass is
  re-checked when the lane job starts and again immediately before
  `deleteRecord`, and the unmount reuses the seat's cached stop even after
  `rec.instance` was cleared, so a retry cannot delete the grant over an
  unconfirmed instance close. Any mixed/instance/upstream-unconfirmed/absent-row
  latch answers the fixed cleanup 409 and keeps the grant; the row stays
  `failed{cleanup}` and remount stays blocked.
- **No settings-document downgrade promise.** Upgrading the document is
  supported; downgrading a document written by a newer plugin (removed fields,
  changed field names) is not promised or tested. Import strips the unexposed
  knob fields (`maxInstructionBytes`, `catalogDescriptionMaxLength`,
  `failOnStartupError`, `expandTemplates`) with a warning; `reconnect` is
  import pass-through only.
- **Official-plane ledger is read-only (0.2.7).** The Host MCP tab shows the official
  `mcpManager.list()` fleet with fixed fields (name/configured/phase/counts/auth
  reason) and **no** test/restart/authorize/sign-out controls; web-app global
  management remains the official `dsh-mcp-manager` job, ACP is the official
  per-session plane, and headless/CLI has no official MCP manager. The plugin
  never writes the official settings namespace or registers a global tool. The
  official plane can
  appear late: the settings poll no longer gates on a non-empty document.
- **Long-poll boundary (0.2.7).** Background polling uses `?wait=1..25` only when
  the Host tab is not active and the document has rows; mount/action/Host-tab
  refreshes are immediate (a pending wait is aborted), `waited:true` marks a
  wait-path answer, and an old/unavailable route falls back to the 10 s poll.
  Waiters are capped at 64; excess readers get an immediate answer. When the
  official `mcpManager.watch` exists, its list changes wake pending status
  waiters (no upstream text is copied). The Host tab itself still polls on a
  10 s frame and does not use `?wait`, so its visible latency is unchanged;
  without watch the wait timeout is the fallback.
- **Long-poll proxy path (0.2.7).** Measured PASS against the gateway proxy
  behavior: installed gateway 0.4.5 arms a 45 s non-long-RPC upstream header
  window, while the plugin caps `?wait` at 25 s (20 s margin). An equivalent
  local proxy (gateway 0.4.6-beta.1 proxy source; 0.4.5 matcher/constants
  statically checked) returned **200 at 25.015 s** for a 25 s answer and
  **504 `upstream_timeout` at 45.012 s** for a 50 s answer. Our action route is
  not long-RPC either, so probe `timeoutMs` is capped at 30 s to stay inside the
  same window. The probe was measured against the chamber gateway proxy on
  2026-11-27; the original scratch log is not preserved (the numbers are pinned
  by the long-poll tests and the browser pass).
- **Probe options are exposed (0.2.7).** The server detail renders a
  `Test options` disclosure for bounded `timeoutMs` (≤30 s; kept inside the
  gateway's 45 s non-long-RPC header window), `maxPages` (≤512),
  `maxToolNames` (≤4096) and a `fresh` checkbox for a new client on a connected
  row; blank fields use the upstream 10 s / 16 / 512 defaults, invalid values are
  ignored. A fresh-probe result carries `durationMs` and a sanitised
  `serverInfo` (a bare connected test returns only the live count); raw
  advertised tool names and upstream messages never cross the wire.
- **Disabled-row probe uses a temporary seat (0.2.7).** A non-OAuth disabled or
  manually stopped row provisions a seat for the explicit probe and releases it
  afterwards; OAuth rows and in-flight authorization attempts are exempt so a
  probe can never abort a browser flow.
- **Peer range wording.** `^0.4.0-alpha.1` is semver syntax and can be satisfied by
  later 0.4.x releases; only **0.4.0-alpha.1** is compile-verified and live-smoke
  verified. The dsh runtime preflight does not reject a later 0.4.x host, so read
  "one declared line" as the supported/verified line, not an exact-version
  guard.
- **Cross-transport fields: host warning + clean-edit repair (near-sync).** A
  stdio row carrying `url`/`headers`/`oauth` or an HTTP row carrying `command`/
  `args`/`cwd`/`env`/`envKeys` is logged once by the host and stripped from the
  canonical row. The editor re-submits a clean row, so opening and saving that
  row REPAIRS it; a caller that submits raw extras is refused with the field
  names. Unrelated add/remove/global toggles stay usable — a whole-document gate
  would block them and deadlock when two bad rows exist.
- **Capture cap is tighter than upstream (feature-positioning tradeoff).** One eager generation is
  truncated-and-flagged at 2000 tools by default; upstream registers every
  listed page. This is a deliberate safety bound, not a superset, and is visible
  in the host log + the capture's internal `truncated` flag; the wire tool-list
  has a separate 200-entry cap, so the detail may show fewer rows than the
  captured count without a cap badge (on-demand mode is not forced through it).
  A hand-edited (schema/draft-preserved) per-server `maxSyncTools` field
  (1..10000) can raise the cap; it has no editor input yet.
- **Fresh probe is opt-in (feature-positioning tradeoff, G2).** When a server is already connected,
  a bare `test` returns the live tool count; `probe.fresh: true` or any explicit
  probe cap (Test options checkbox/fields) opens a new client, matching upstream
  `probe` for that call. There is no separate fresh-probe action; the
  disabled/manual-stopped path is always fresh.
- **Deferred features (intentionally out of the 0.2.7 line):** the canonical
  register lives in `docs/design.md` §5(g), "Deferred register"; this page does
  not duplicate it.
- **Headless runtime surface.** The four routes (status / action / tools /
  read-only imports) live on the Connection carrier; a host that mounts no
  carrier shows "status unavailable" and the scan entry degrades to the fixed
  unavailable error while every document feature and paste import keep working.
- **The on-demand loader is upstream-owned.** Its name, description and catalog
  formatting are the mounted client's; the plugin only titles the transcript row
  ("Load tools") and parses the catalog for the registered-tools notice.

- **Action liveness (0.2.8; the post-0.2.8 lifecycle fixes ship in 0.2.9).** Every runtime action has a client budget
  and a host reply budget; a reply timeout answers `504 {code:'timeout'}` while
  the action may still run (an uncancellable teardown is never aborted), and the
  browser renders it as an unknown outcome with a manual retry (never automatic;
  mutating actions confirm). Host actions run as budgeted jobs on per-server
  lanes; a teardown that breaches its budget quarantines that row
  (`failed{cleanup}`; recovery and its limits: **Cleanup guard until quiescence,
  else Host process restart** above). `test`/probe take
  a per-server lease, so one server never owns two live seats. Additive wire
  (`actionId`, `lastAction`/`actions`, `chain`) lets a lost response be
  reconciled; the journal is in-process (at-most-once within its cap/TTL, never
  exactly-once). A retried/queued/joined action whose bound definition changed
  fails with the additive `stale` 409 (retry with a NEW action id; a client may
  not mint a `host-` id), not the same-name conflict. A mutating action's second
  execution under a new id is outside the at-most-once window, and the browser
  never auto-retries (a mutating retry asks for confirmation). Known limits: a request whose body never finishes is buffered
  before the plugin route; a hanging third-party fiber disposer is not bounded
  by the manager cap (HMR may need a Host restart); the settings-document write
  queue is a separate client path but is write-budgeted (30 s): a timed-out
  host mutation is `save-failed`/`uncertain` (keeps secrets, may still land),
  a timed-out credential set is `secret-write-failed` with best-effort late
  cleanup only when the ref is unreferenced and not superseded (otherwise the
  literal stays for Clear); uncertain saves render a distinct copy; a legal
  slow seam can 504 before its 60 s cap and reconcile via the journal.
  A browser still running the previous 0.2.7 bundle has
  no client budgets or action sessions: its pending clears only through the host
  reply deadline (a fixed 504 renders the shipped generic failure), so reload
  the page after upgrading.

- **Refactor known limitations (0.2.9).** Cleanup recovery, the module-state
  limit and the sign-out bypass: see **Cleanup guard until quiescence, else Host
  process restart** above. `validateDoc` checks only row-level grammar/shape:
  a document holding a foreign or duplicate `oauth.credentialKey` remains
  editable, while the host refuses that row at mount/probe/reconcile
  (`failed{config}`) and at the OAuth actions (`config`), and revokes a mounted
  row that starts sharing a record. That duplicate-key reconcile revokes the
  INSTANCE only; a seat/owner left without an instance is handled by the later
  sign-out/cleanup path (known boundary). The duplicate guard reads the LIVE row:
  if the document changes between reconcile's read and mount, one mount can still
  use the old key; the next reconcile/Host restart re-checks (low-frequency TOCTOU
  boundary). After an owner-budget sign-out deletes the grant, a still-live
  owner/instance's late refresh may re-create the record — a known residual of
  the intentional recovery channel (the next sign-out/cleanup handles it). A
  sign-out that times out or goes stale while queued preserves the fixed
  `timeout`/`stale`/`cleanup` codes at the lane boundary; only other
  owner/transport failures (including a queue-full `conflict`) surface as
  `oauth-failed`. The editor detects a foreign key on load
  (edit mode only; an Add mints) and derives a plugin key on save; the old grant
  becomes unreferenced, so one re-authorization is required. Saving with OAuth
  OFF writes no `oauth` block: a MINTED-key row then re-derives a different key
  on reopen and needs re-authorization, while a legacy/derive-by-name row
  re-derives the SAME key and keeps its grant. A persisted edit draft never
  rebinds a row: a non-empty fresh row key wins over the staged draft key.
  Background silent polling does NOT re-arm the base cache: after a transient
  route-missing it keeps issuing nothing until a VISIBLE Retry/Refresh
  (`silent:false`) or the tools disclosure's retry re-arms it and issues a real
  request.
- **D2 (accepted known limitation).** `oauth.disposeAll()` at plugin teardown
  discards each owner's dispose result, so an abandoned owner cleanup is not
  folded into the per-record `plugin-dispose` quiescence; its late confirmation
  cannot release that latch on its own.

## Gate evidence (0.4.0)

Local candidate checks ran on 2026-12-26 with Node.js 24.22.3 and dsh
0.4.0-alpha.1. The browser and live checks installed the packed
`@dsh-chamber/mcp@0.4.0` in isolated web profiles.

- `npm run check` passed 1,271 tests in 44 files, both type checks, package
  verification and deterministic builds. Line coverage was 95.36%.
- M0 verified installation, settings revisions, credential redaction,
  tool sync, restart and workspace toggles. M1 observed two fixture tools
  for the enabled session, zero for the disabled session and zero for the
  unassigned session, all in the same directory. Reversing the switches
  yielded zero and two tools in the original workspace sessions.
- Chromium 158.0.8127.18 exercised the Settings and Plugins entry points,
  light and dark icons (22/36/30 px), the read-only Host tab with empty
  plugin settings, name conflicts, OAuth with PKCE and sign-out, connection
  testing and restart.
- Chromium covered Codex and Claude previews, project grouping, blocked
  and disabled entries, command confirmation, targeted import in a single
  revision, independent switches for two workspaces sharing a directory,
  save-only import from the Add editor, draft preservation and JSONC/TOML
  file selection. Fixtures and browser logs stay under `.scratch/release-040/`.
  Live transcripts stay under `.smoke/logs/`.

## Gate evidence (0.3.2)

The 0.3.2 release candidate was verified on 2026-12-20 with Node.js 24.22.3 and
dsh 0.3.0-alpha.1.

- A clean `npm ci --no-audit --no-fund` installed the tree without rewriting
  `package-lock.json` (identical sha256 before and after). `npm run check`
  passed **1,264 tests in 44 files**; coverage reached 95.35% of statements
  and lines, 88.55% of branches and 94.32% of functions. Two independent builds
  produced 74 byte-identical files; the 79-entry tarball passed consumer,
  entry-point, icon and client-bundle checks, and `verify:package` passed. See
  `.scratch/release-032/npm-ci.log`, `.scratch/release-032/candidate-check.log`
  and `.scratch/release-032/final-check.log`.
- `node scripts/verify-generation.mjs 0.3.0-alpha.1` compiled the source and
  tests against the exact dsh generation in a fresh tree. See
  `.scratch/release-032/verify-generation.log`. `node
  scripts/verify-workflow-action-pins.mjs` passed, and `node
  scripts/release-notes.mjs 0.3.2` composed the dated notes with no Unreleased
  warning. See `.scratch/release-032/verify-workflows.log` and
  `.scratch/release-032/release-notes.md`.
- M0 and M1 ran on the exact dsh 0.3.0-alpha.1 anchor against the freshly packed
  0.3.2 tarball, installing `@dsh-chamber/mcp@0.3.2` from the flattened
  `dsh-chamber-mcp-0.3.2.tgz`; `R3-live-capture: PASS`, M0 asserted the
  workspace override gates and session creation, and the smoke command exited
  0. See `.scratch/release-032/smoke.log` and
  `.smoke/logs/{M0,M1}-raw.log`.
- Real-browser pass (2026-12-20, Chromium 158.0.8127.18 via Playwright): the
  freshly packed 0.3.2 tarball installed as `@dsh-chamber/mcp@0.3.2` from the
  exact dsh 0.3.0-alpha.1 anchor and passed the Settings section/icon, read-only
  Host MCP refresh with an empty plugin document, official name conflict, OAuth
  popup/PKCE/authorize/sign-out, fixture test/restart, Codex/Claude paste
  previews, light/dark package icons and Plugins reuse. A second run exercised
  the Codex/Claude scan-import dialog: both sources previewed, the local-command
  risk step showed the full command, the result page rendered, and the final
  `mcp-scope` document showed the imported servers enabled in the current
  workspace. It also verified the 0.3.2 entry points: a batch import started
  from the Add server editor kept the unfinished draft (`draft_keep`), and the
  local file chooser parsed a Cursor-style JSONC file and a Codex TOML file into
  HTTP and stdio drafts. The forced rescan and single revision-fenced write are
  covered by the jsdom/controller suites, not by this browser log. See
  `.scratch/release-032/browser-main.log`,
  `.scratch/release-032/browser-import.log`, and the screenshots under
  `.scratch/release-032/browser-evidence/`.

## Gate evidence (0.3.1)

The 0.3.1 candidate was re-verified on 2026-12-15 with Node.js 24.22.3 and dsh
0.3.0-alpha.1.

- A clean `npm ci --no-audit --no-fund` installed the tree without rewriting
  `package-lock.json` (identical sha256 before and after). `node
  scripts/run-checks.mjs full` passed **1,248 tests in 44 files**; coverage
  reached 95.07% of statements and lines, 88.2% of
  branches and 94.21% of functions. Two independent builds produced 72
  byte-identical files, the 77-entry tarball passed consumer, entry point, icon
  and browser bundle checks, and `verify:package` passed. See
  `.scratch/cleanup-ws/npm-ci.log` and `.scratch/cleanup-ws/lead-full-check.log`.
- `node scripts/verify-generation.mjs 0.3.0-alpha.1` compiled the source and
  tests against the exact dsh generation in a fresh tree. See
  `.scratch/cleanup-ws/verify-generation.log`. `node
  scripts/verify-workflow-action-pins.mjs` passed, and `node
  scripts/release-notes.mjs 0.3.1` composed the dated notes with the package
  rename/migration entries and no Unreleased warning.
- M0 and M1 ran on the exact dsh 0.3.0-alpha.1 anchor against the freshly packed
  0.3.1 tarball, installing `@dsh-chamber/mcp@0.3.1` from the flattened
  `dsh-chamber-mcp-0.3.1.tgz`; `R3-live-capture: PASS`, M0 asserted the
  workspace override gates and session creation, and the smoke command exited
  0. See
  `.scratch/cleanup-ws/smoke.log` and `.smoke/logs/{M0,M1}-raw.log`.
- Real-browser pass (2026-12-15, Chromium 158.0.8127.18 via Playwright 1.65):
  the freshly packed 0.3.1 tarball installed as `@dsh-chamber/mcp@0.3.1` from the
  exact dsh 0.3.0-alpha.1 anchor and passed the Settings section/icon, read-only
  Host MCP refresh with an empty plugin document, official name conflict, OAuth
  popup/PKCE/authorize/sign-out, fixture test/restart, Codex/Claude paste
  previews, and light/dark package icons plus Plugins reuse. A second run
  exercised the Codex/Claude scan-import dialog on the same tarball: both
  sources previewed, the local-command risk step showed the full command, the
  result page rendered, and the final `mcp-scope` document showed the imported
  servers with the current workspace enabled. The forced rescan and single
  revision-fenced write are covered by the jsdom/controller suites, not by this
  browser log. See `.scratch/cleanup-ws/browser-full.log`,
  `.scratch/cleanup-ws/browser-import.log`, and the screenshots under
  `.scratch/cleanup-ws/browser-evidence/`.
- Old-profile migration was exercised end-to-end on a scratch home: removing
  `dsh-chamber-mcp@0.3.0`, installing the packed 0.3.1 tarball, and booting with
  the old `name: dsh-chamber-mcp` patch row leaves the `mcp-scope` document
  empty without a visible `dsh web` warning; changing the row to
  `name: '@dsh-chamber/mcp'` restores the saved servers, overrides and fixture
  tools, and deleting the row's `name` key separately restores the saved
  servers and overrides. Removing
  `@dsh-chamber/mcp` with the scoped uninstall command deselected the bundle,
  removed the scoped package directory and left the user patch row in place.
  See `.scratch/cleanup-ws/migration-probe.log`,
  `.scratch/cleanup-ws/migration-delete-name.log`, and
  `.scratch/cleanup-ws/uninstall-probe.log`.

## Gate evidence (0.3.0)

The release candidate passed the following checks on 2026-12-12 with
Node.js 24.22.3 and dsh 0.3.0-alpha.1.

- A clean `npm ci` preserved the lockfile. `npm run check -- --profile` passed
  **1,163 tests in 57 files** in a 7.96 s full run with 14 worker slots on
  Linux tmpfs. Coverage reached 95% of statements and lines, 88.03% of
  branches and 94.58% of functions. Two independent builds produced 66
  byte-identical files. The 71-entry tarball passed consumer, entry point,
  icon and browser bundle checks. Release notes and workflow checks passed.
  See `.scratch/release-030/candidate.log`.
- `node scripts/verify-generation.mjs 0.3.0-alpha.1` compiled the source
  and tests against 30 exact dsh pins in a fresh tree. See
  `.scratch/release-030/candidate-generation.log`.
- M0 and M1 installed the same packed plugin as the package check. The
  local Messages endpoint captured both workspaces' requests and verified
  that only the enabled workspace advertised the fixture tools. See
  `.scratch/upgrade-030/release-candidate-smoke.log` and
  `.smoke/logs/{M0,M1}-raw.log`.
- Chromium 158 loaded the packed plugin from Settings and Plugins. The
  sidebar plug and the 36 px card, 36 px header and 30 px component icons
  rendered in the shell. Both light and dark package views passed without
  metadata errors. The read-only Host MCP list refreshed with an empty
  plugin document. A same-name definition showed a conflict. A local
  authorization server verified PKCE through the popup and callback, and
  sign-out returned the view to Authorize. Test, Restart, Codex TOML and
  Claude project previews passed. See `.scratch/release-030/` and
  `.scratch/upgrade-030/{release-browser,check-plugins}.log`.

## Gate evidence (0.2.9)

- `npm run check` on the fixed working tree (2026-12-07): **55 files / 1096
  tests passed**; coverage 93.36 statements / 87.18–87.21 branches / 89.89 functions
  / 93.36 lines; `verify:package` PASS (70 tarball entries, icon gate on the
  comment-stripped markup); build determinism 65 files; `npm ci` clean install.
  Evidence: `.scratch/exec/release-0.2.9-check.log` (EXIT 0) and the clean
  install `.scratch/exec/alpha4-npm-ci.log` (EXIT 0; 280 packages).
- `node scripts/verify-generation.mjs 0.2.3-alpha.4` PASS on the same tree
  (28 pinned `@deepseek-ai/dsh-*` deps, no `--pin`; the scratch copy includes
  `scripts/` so the gate specs' `.d.mts` imports resolve):
  `.scratch/exec/release-0.2.9-verify-gen.log` (EXIT 0).
- `node scripts/verify-workflow-action-pins.mjs` PASS
  (`.scratch/exec/release-0.2.9-pins.log`, EXIT 0): the full-gate structural checker
  validates every step — `run:`/`uses:` allowlisted; Full gate/refuse/publish
  exact (run/uses/if, 40-hex pin, `tag_name: github.ref_name`); only
  `continue-on-error: false` and `shell: bash` tolerated; non-protected steps may
  not carry an `if:`; quoted keys, parenthesized `if:` and a single-quoted
  `tag_name` are legal; block scalars, mixed `run:`+`uses:`, reusable-workflow
  jobs and merge keys are rejected. Full gate/refuse/publish must be in the SAME
  job, and run redirections may only target `.smoke/**`, `/dev/null`, or the
  Tag/version sanity `PKG_VERSION=` `$GITHUB_ENV` append — writes to
  scripts/src/tests/package/.github are rejected. The icon check is case-sensitive on
  comment-stripped markup (XML-illegal/unclosed comments and markers in
  attributes rejected) with `PLUG_PATHS` pinned to `icon.tsx`.
- `node scripts/release-notes.mjs 0.2.9` EXIT 0 with no Unreleased warning; the
  composed body equals `.smoke/release-notes-0.2.9.md` (Known limitations
  included). Evidence: `.scratch/exec/release-0.2.9-notes.log`.
- **Live smoke PASS (alpha.4).** `npm run test:smoke` with `DSH_ANCHOR_CLI` at the
  exactly-pinned `dsh@0.2.3-alpha.4` CLI (fresh install under
  `.scratch/anchor-0.2.3-alpha.4`; pnpm shim on PATH, `COREPACK_ENABLE_STRICT=0`,
  cleared XDG): M0 and M1 both PASS; M1 still records
  `R3-live-capture: not-captured` (the documented headless limitation).
  Evidence: `.scratch/exec/release-0.2.9-smoke3.log`, transcripts
  `.smoke/logs/{M0,M1}-raw.log`.
- **Not re-run**: the real-browser pass; a stable tag requires a pass on this
  tree or an explicit maintainer waiver (the last 18/18 record is the 0.2.8
  pre-merge claim).

## Gate evidence (0.2.8)

- `npm run check` (typecheck → test:coverage → build → verify:package) on the
  merged 0.2.8 tree: **46 files / 947 tests passed**; coverage 93.15 statements
  / 86.31–86.32 branches / 89.90 functions / 93.15 lines (thresholds 93/85/86/93);
  `verify:package` PASS (69 tarball entries, including the new package-icon
  contract on the packed bytes); build determinism 64 files. Evidence:
  `.scratch/exec/0.2.8/check.log` (EXIT 0).
- `node scripts/verify-generation.mjs 0.2.3-alpha.2`: PASS (28 pinned
  `@deepseek-ai/dsh-*` deps; src + tests compile against the declared line).
  Evidence: `.scratch/exec/0.2.8/verify-gen.log`.
- `release-notes.mjs 0.2.8` composes the dated section; workflow action-pin
  verification PASS (`.scratch/exec/0.2.8/action-pins.log`).
- `npm run test:smoke` with `DSH_ANCHOR_CLI` on the `dsh@0.2.3-alpha.2` CLI at
  `.scratch/exec/dsh-a2`: EXIT 0. M0 lists the configured fixture server's two
  tools before and after a Host-side restart and drives the workspace gate flips;
  M1 records `R3-live-capture: not-captured` (the documented headless
  limitation, no UI surface claim); M0 also fails the run when the installed
  inventory row carries no SVG package-icon data URL. Evidence:
  `.scratch/exec/0.2.8/smoke.log`.
- **Real-browser pass (recorded claim + waiver; not re-run on the 0.2.9 tree).**
  The behavioural 18/18 run was recorded on 2026-12-03 on the pre-merge 0.2.8
  branch build; the raw log survives at
  `.scratch/browser-pass/evidence/run.log` (19 PASS lines, 0 FAIL, final
  `VERDICT: PASS restartStatusLagMs=1038`). Its hash pair is **not** the one
  quoted below in older drafts: `tgz 44af3924…` / `lib/client.js 110c6c5b…`
  belong to the **0.3.0 pre-merge** build, while the released 0.2.8 bytes are
  `tgz 662c7679…` / `lib/client.js 857ca66a…`. The run was:
  Chrome for Testing 159 / Playwright 1.65 against a scratch
  `dsh@0.2.3-alpha.2` instance — Settings → MCP renders the fixture row, Test
  reports 8 tools, a normal Restart clears the disabled button in 57 ms and the
  status badge reaches Connected in 1,038 ms (F1 was 33.8 s before the
  fast-transition poll fix), a mocked host reply-deadline 504 clears pending in
  761 ms with the unknown/retry copy, a second confirmation on Retry and a
  same-`actionId` replay that recovers; the settings-write budget was driven by
  hanging `POST /api/settings/mutate` and renders the new
  `error.saveUnknown` copy in **en** (30.0 s) and **zh** (30.0 s), with the late
  504 swallowed and Retry landing. This paragraph is a RECORDED claim carried by
  an explicit maintainer waiver: it is a 0.2.8-branch run, and NO browser pass
  has been re-run on the 0.2.9 tree (a stable tag needs one, or a renewed
  waiver). What IS currently re-inspectable is the
  merged-build re-verification: the Installed-plugins card and the
  bundle-detail header draw the package icon at 36 px and the plugin row at
  30 px in light and dark themes, with no `[data-package-meta-error]`
  diagnostic (7 steps / 4 icon checks; evidence
  `.scratch/browser-pass-0.2.8/`). Tagging, pushing and publishing remain
  maintainer actions. `0.2.3-alpha.3` remains an
  out-of-line anchor decision: **live smoke PASS** (M0/M1 identical to the
  alpha.2 baseline) and an action-route probe PASS (`restart` 200/13ms, replay
  3ms) on the current 0.2.8 build, while `verify-generation 0.2.3-alpha.3`
  **FAILs** (ERESOLVE on the dev pin; after framework pins, `dsh-tools@alpha.3`
  removed `ToolRegistrationOptions`, breaking `src/facade.ts` plus four test
  shims). The rule survived: do not widen the declared line without a
  source/test migration — 0.2.9 applied exactly that migration and the declared
  line is now `^0.2.3-alpha.4`. Evidence: `.scratch/verify/alpha3/report.md`.
## Gate evidence (0.2.7)

- **Real-browser pass: RECORDED on 2026-11-29.** A stock Chromium 131
  (Playwright build 1148) over CDP against a scratch `dsh@0.2.3-alpha.2`
  instance running the packed `0.2.7` with an **empty plugin document** and an
  **empty official manager**. The Settings → MCP section renders the third
  `官方 Host MCP` tab (0 rows); the script then clicks the tab, seeds `hostdemo`
  into `mcp-manager` **while the page is open**, waits one 10 s Host-tab poll, and
  the tab lists the `hostdemo` row (global tag, connected, 2 tools) with **no
  action controls**. This is the zero-document + late official-plane scenario the
  Host tab exists for.
  The 2026-11-29 raw log was overwritten by the later 0.2.8/0.3.0 run: this
  section is the RECORDED 0.2.7 claim, not re-inspectable, and the overwritten
  run MUST NOT be cited as current evidence. Current coverage of the tab surface
  is the Host-tab jsdom suites (empty list, row projection, read-only controls),
  which do not replay the 2026-11-29 late-seed scenario. The earlier 0.2.6
  Factory/Plugins/icon/OAuth/conflict pass remains in the same folder.
- `npm run check` — PASS: typecheck (both tsconfigs); **41 spec files / 883
  tests**; coverage statements/lines **93.43 %**, branches **87.01 %**,
  functions **89.57 %** against the floors 93 / 85 / 86 / 93; build;
  `verify:package` (68 tarball entries, consumer types, host entry,
  client-bundle purity, `verify-client-artifact`, determinism over 64 files).
  Log: not preserved; the 0.2.7 numbers are pinned in this section.
- `node scripts/verify-generation.mjs 0.2.3-alpha.2` — PASS: 28
  `@deepseek-ai/dsh-*` devDeps pinned, exact scratch install, `tsc` over src +
  tests. Log: not preserved.
- Alpha.2 M0 live smoke — PASS: the packed tree installs and boots through an
  `0.2.3-alpha.2` anchor; settings write → volatile commit → reconcile →
  connect; `/api/mcp-scope.tools` lists both fixture tools before and after a
  restart; the workspace flips are driven and a stale-revision write is refused.
  Log: not preserved; transcript under `.smoke/logs/M0-raw.log` (gitignored). M1's model-facing capture remains
  `not-captured` headlessly — transcript evidence, not a gate.
- `node scripts/verify-workflow-action-pins.mjs` — PASS (CI/release action
  pins), and `node scripts/release-notes.mjs 0.2.7` composes the release body
  from the dated CHANGELOG section.
- **The shipped code is NOT identical to `0.2.6`**: 0.2.7 adds the read-only
  Host ledger, long-poll, disabled-row probe, probe detail/options and host-log
  redaction (see the 0.2.7 CHANGELOG section).
