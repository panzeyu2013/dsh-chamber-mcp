# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

> **Release flow (see `docs/RELEASE.md` §Changelog-first flow):** before tagging,
> move every entry below into the dated `## [<version>] - YYYY-MM-DD` section.
> `scripts/release-notes.mjs` composes the GitHub Release body from THAT section
> only and ignores this one — an entry left here ships in the tree but never
> appears in the release notes.

## [0.4.0] - 2026-12-26

### Changed

- **Host upgrade required.** This version targets dsh `0.4.0-alpha.1`.
  Keep plugin `0.3.2` on dsh `0.3.0-alpha.1`. The package name, `mcp-scope`
  settings entry and workspace ID overrides are unchanged.
- Tool visibility follows dsh session membership. Workspaces can share a
  directory without sharing tools. Unassigned sessions receive no tools.
  An unassigned delegation child can follow its parent session, subject to
  the child's tool filter. Existing sessions pick up workspace switch changes.

### Added

- Scan user configurations from Kimi Code, ZCode, Antigravity, Cursor,
  VS Code and OpenCode alongside Codex and Claude Code. Review the selected
  connections before saving. Credentials and tool policies stay out of imports.
- Enable a batch in all existing workspaces, the current workspace when
  identifiable, or selected workspaces. Save only keeps the servers stopped.
  Future workspaces always start with access off.
- Group matching saved connections separately and preserve existing settings
  on name conflicts. A second scan checks for changes before saving.

### Fixed

- Clear stale workspace grants for reimported names outside the selected scope.
- Respect user-level Claude Code disabled server names separately from project lists.
- Reject unterminated JSONC block comments when importing configuration files.

## [0.3.2] - 2026-12-20

**More import entry points, safer settings saves.** This release lets Codex /
Claude Code batch import start from the Add server editor, adds browser-local
config file selection for Codex TOML and JSON/JSONC server maps (Claude Code,
Cursor, VS Code, OpenCode), and hardens settings saves and background-session
observation.

### Added

- Start a Codex / Claude Code batch import from Add server. Review the
  command, arguments and working directory or HTTP endpoint before selecting
  servers. An unfinished form stays open after the batch import.
- Choose a local Codex TOML or JSON/JSONC configuration in the browser.
  Claude Code, Cursor, VS Code and OpenCode entries can prefill one server
  without uploading the file or enabling workspaces.

### Fixed

- Stop observing background sessions after the main view closes. Previously
  discovered MCP tools keep their transcript cards.
- Keep server switches usable when the name matches an inherited property
  such as `toString`.
- Protect existing and unconfirmed credentials from cleanup after a failed
  or timed-out save. Only an explicit, fresh unset status allows removal.
- Recheck same-name conflicts when a project entry moves between scans.
  Reject repeated selection IDs and additional inline credential patterns.
- Keep scanning other servers when one entry has more arguments than a
  JavaScript call can accept.

## [0.3.1] - 2026-12-15

**Codex / Claude Code scan import, plus a BREAKING package rename.** This release adds a
read-only host scan for the two user-level MCP configuration files and an import
dialog in the Settings header. It also renames the npm package from
`dsh-chamber-mcp` to `@dsh-chamber/mcp`; the loader entry id stays `mcp-scope`,
and existing profiles need the one-line profile-patch migration below. The
plugin document, default-OFF workspace gate and existing paste import keep
their existing semantics.

### Added

- Import MCP servers from Codex `config.toml` and Claude Code `.claude.json`
  through the read-only host route `GET /api/mcp-scope.imports`. The preview
  lists both sources with project groups, source-disabled and blocked reasons
  and exact-name exclusivity; local commands require complete risk confirmation,
  and confirmation forces a second id+digest scan before one revision-fenced
  write. Imported rows are added without overwriting existing rows and are
  enabled in every currently registered workspace (including 0-session
  workspaces), while other rows/overrides/disabled are preserved; future
  workspaces stay off and workspace-less sessions stay invisible.
- Shared browser-safe import DTO/rules, fixed blocked/skip/error tables and a
  host runtime-dependency gate for the scan route.

### Changed

- **BREAKING: package renamed to `@dsh-chamber/mcp`.** The GitHub Release asset
  keeps npm's flattened filename `dsh-chamber-mcp-0.3.1.tgz` (same flattened
  filename pattern as prior releases; use the v0.3.1 release-asset URL once
  published). Uninstall now uses
  `dsh plugin --profile web remove @dsh-chamber/mcp` instead of
  `dsh plugin --profile web remove dsh-chamber-mcp`. A local source build keeps
  producing `.smoke/dsh-chamber-mcp-0.3.1.tgz` via `npm run pack:tgz`.
- **Migrate existing profile patches.** In
  `$DSH_HOME/profiles/<profile>/cordis.patch.yml`, change the `name` of the
  `id: mcp-scope` row from `dsh-chamber-mcp` to the quoted `'@dsh-chamber/mcp'`
  (YAML requires quotes for a leading `@`), or delete the row's `name` key and
  keep `id` plus `config`. Remove the old `dsh-chamber-mcp` package from the
  same profile before installing the new one. A row still naming
  `dsh-chamber-mcp` is skipped by the loader as a name mismatch (the default
  `dsh web` output does not surface that diagnostic), so its existing
  `servers`/`overrides` do not take effect even though the data stays in the
  file. Fix that row before saving through Settings; the empty document is not
  a merge of the skipped row.
- `smol-toml` is now a production dependency (used by the host-side Codex TOML
  scanner and the browser paste import); dependency policy and lockfile were
  updated accordingly.

### Fixed

- Malformed hand-edited server rows no longer break credential bookkeeping or
  import writes, and the import route rejects malformed request bodies, URLs and
  importer results with fixed wire errors.

## [0.3.0] - 2026-12-12

**Compatibility change.** This release targets dsh `0.3.0-alpha.1` and
Node.js `^24.22.3 || >=26.13.1`. If your host runs dsh `0.2.3-alpha.4`,
stay on [v0.2.9](https://github.com/panzeyu2013/dsh-chamber-mcp/releases/tag/v0.2.9).

Install the matching package with pnpm available on PATH, then restart dsh.

```sh
dsh plugin --profile web add https://github.com/panzeyu2013/dsh-chamber-mcp/releases/download/v0.3.0/dsh-chamber-mcp-0.3.0.tgz
```

### Added

- Paste Codex TOML and Claude Code project configurations in the server
  editor. Review each server and any skipped fields before saving. Project
  paths distinguish duplicate names. Configure credentials and tool policies
  separately. All workspaces remain off by default.

### Changed

- Run local and CI checks through a shared, bounded worker pool. Test scratch
  and caches default to RAM, with `DSH_TEST_RAM=0` for system temp. The full
  gate checks test discovery, raises coverage thresholds and retains both
  independent builds for byte comparison. M1 and M0 share one fresh package.
- Host tests mount persisted session data and the official native tool registry.
- Single-server status polls now project just the requested server. Action
  guards reuse the same settings snapshot within each synchronous check.
- Check the whole locked dsh dependency graph and require an exact CLI match
  in the manual CI smoke job. The live run checks real model-facing tool lists
  in both workspaces through a local Messages endpoint and fails on missing
  requests or a mismatch.

### Fixed

- Closing the import dialog clears pasted text. Late clipboard reads can no
  longer overwrite manual input.
- The release workflow passes the requested version through a dedicated
  environment variable and verifies it against the package version.

## [0.2.9] - 2026-12-07

Lifecycle correctness after 0.2.8 plus a fail-closed release gate: cleanup-latch recovery is now two explicit classes, OAuth owner/base cleanup and sign-out are bounded and retry-safe, duplicate credential keys fail closed on the host, and the action retry/definition-change path uses the additive `stale` 409. The wire stays `v:1` and additive; the declared support line moves to `0.2.3-alpha.4` (framework pins and the façade/root adaptations are under Changed).

### Fixed — lifecycle correctness

- **Budgets are snapshotted per generation.** Seat/instance budgets are derived
  once at creation/mount and never re-read from the live document, so a removed
  row no longer false-quarantines a slow close.
- **One cleanup latch, fail-closed.** A budget-cause latch releases only after a
  changed definition AND confirmed quiescence of every abandoned seam; an
  upstream-unconfirmed close or an absent-row latch is terminal until the **Host
  process** restarts (a plugin fiber reload keeps the module-state store; a full
  module re-import loses it — known limitation). Details: `docs/design.md` §5(h).
- **Manual-stop and revoke-first.** `disconnect` latches inside its lane job, so
  queue rejection/abandonment never reports `stopped` while the server is live;
  the status is detached before the probe drain (the wire reads `stopped`) and
  tools are revoked before transport teardown for stops/restarts/definition
  changes.
- **Unknown outcomes stay unknown.** 504/`timeout`, transport rejection, and a
  no-envelope 5xx/2xx/408 classify as unknown and reconcile; 429 and the other
  4xx no-envelope answers stay deterministic refusals. A visible Retry/Refresh
  (and the tools retry) re-arms the dead-base cache; background polling stays
  silent and never does.
- **Stable OAuth credential keys.** New rows persist `oauth.credentialKey`; an
  OAuth off→on toggle in the same edit session reuses it, while saving OFF writes
  no `oauth` block (a minted key then needs one re-authorization; a legacy/
  derive-by-name row re-derives the same key and keeps its grant). Editing a
  legacy row writes back the derived key; a fresh row key wins over a staged
  draft. **Upgrade impact:** `validateDoc` now checks only row-level grammar, so
  a document holding a foreign or duplicate key stays editable; the host refuses
  that row fail-closed (`failed{config}` at mount/probe/reconcile, `config` from
  all three OAuth actions) and revokes a mounted row that starts sharing a
  record; the editor detects a foreign key in EDIT mode, shows the migration
  notice and re-derives a plugin key on save (the old grant is unreferenced —
  authorize once more). The plugin never reads or deletes the foreign record. A
  browser bundle older than this build drops the key on save: reload after
  upgrading.
- **A failed OAuth owner cleanup is recoverable.** `authorize` answers the
  internal `oauth-cleanup` error (wire `cleanup` 409) while the previous owner
  is unconfirmed. The sign-out bypass
  opens only for a non-absent latch whose every cause is `owner-budget`; it is
  re-checked at lane start and before `deleteRecord`, and the unmount reuses the
  cached seat stop, so a retry cannot delete the grant over an unconfirmed close.
  Any other latch answers the cleanup 409 and keeps the grant.
- **One stop channel; late quiescence wakes the scheduler.** Activation failure
  stops through the seat's single `stopInstance` (no double dispose), and a
  confirmed abandoned seam/reconcile wake is re-armed (bounded retry after a
  queue-deadline/capacity drop), so a released server remounts without a doc edit.
- **Revoke-first projection.** A revoked generation no longer reads `connected`:
  a manual disconnect is `stopped`; a restart/definition change is `unknown`
  until the new mount seeds `connecting`.
- **Duplicate credential keys are refused on the host.** Mount, probe, OAuth
  actions and every reconcile refuse two rows binding the same effective record
  and revoke a mounted row that starts sharing (reconcile drops the instance only;
  a leftover seat/owner goes to the later sign-out/cleanup path — known boundary).
- **Detached context disposal.** A failed same-epoch generation swap disposes the
  previous context fiber instead of leaking it.
- **Journal / action-id hardening.** Client `host-` ids are rejected; a
  retried/queued/joined action whose definition changed answers `stale` 409
  (retry with a NEW id; a mutating second execution is outside at-most-once and
  the client never auto-retries), while a different server/action reusing the id
  is `conflict`.
- **Release gate fail-closed.** `scripts/release-guard.mjs` proceeds only on 404
  and fails closed on a published release or any other probe error; the
  workflow/icon structural assertions and their evidence are in
  `docs/acceptance.md` §Gate evidence.

### Changed — internal contracts (0.2.9)

- **Six closed-enumeration tables.** Phase/attempt/reason/action-kind/state/
  chain-job vocabularies are `satisfies`-checked in `src/shared/wire.ts`; error
  codes stay a closed union but are not table-driven, so a browser preserves an
  unknown future code and renders the generic failure copy. `v:1` is unchanged.

### Changed — declared generation moves to dsh 0.2.3-alpha.4

- The 28 `@deepseek-ai/dsh-*` devDependencies **and the peer range** move to
  `0.2.3-alpha.4`; the framework pins move with the line: `@deepseek-ai/cordis`
  `4.2.0-alpha.3`, `@deepseek-ai/cordis-plugin-loader` `1.2.0-alpha.3` and
  `@deepseek-ai/schemastery` `~3.20.0-alpha.3`.
- `@deepseek-ai/dsh-tools` removed `ToolRegistrationOptions`; the capture
  façade now implements the one-argument `register(definition)` contract
  (upstream passed no options, so this is behaviour-preserving).
- alpha.4 requires a selected tool **root** in a real composition; the
  real-service test recipe selects a minimal native root, while the production
  app supplies its own.
- The CI smoke anchor is now pinned to the exact `0.2.3-alpha.4` CLI, and
  `verify-generation` targets alpha.4 (PASS, 28 pinned deps, no `--pin`).

### Known limitations

- **Cleanup-latch recovery is two-classed.** A budget-cause latch is released only by a changed definition plus confirmed quiescence; an upstream-unconfirmed close (`closeConfirmed:false`/`cleanupError`) or an absent-row latch needs a **Host process** restart. The latch store is module state: a plugin fiber reload keeps it, and a full module re-import loses it (not a recovery path).
- **Duplicate-key guard reads the live row.** A document change between reconcile's read and the actual mount can mount once with the old effective key; the next reconcile or a Host restart re-checks (low-frequency TOCTOU). Reconcile revokes only the mounted instance — a leftover seat/owner goes to the later sign-out/cleanup path.
- **Owner-budget sign-out is a recovery channel with a residual race.** Deleting the grant while an owner/instance close is still unconfirmed can in principle be followed by a late refresh re-creating the record; the row stays `failed{cleanup}` and the next cleanup/sign-out settles it.
- **A sign-out preserves the fixed lane codes.** An abandoned queued sign-out and a quarantined/rejected one keep `timeout`/`stale`/`cleanup` (the manager's single lane boundary rethrows them); only other owner/transport failures still surface as `oauth-failed`. The grant is kept and the action can be retried.
- **Two sign-out/authorize liveness residuals (fail-closed, grant never lost).**
  (a) An `authorize` whose upstream attempt-cleanup fails is answered as
  `oauth-cleanup` and recorded as `upstream-unconfirmed`, so the row stays
  `failed{cleanup}` and every later action answers the cleanup 409 until the
  **Host process** restarts; a transient cleanup fault therefore costs a
  restart instead of one retry. (b) A sign-out retires its cached owner before
  the lane job runs, so a lane timeout/conflict can leave that cached owner
  closed; the next `authorize` answers `oauth-failed` until the sign-out is
  retried or the definition changes. Neither loses the stored grant.
- **`0.2.3-alpha.3` is an older out-of-line anchor.** The declared line is now `^0.2.3-alpha.4`; alpha.3 predates it and its `verify-generation` failure (ERESOLVE and the removed `ToolRegistrationOptions`) is why the line moved to alpha.4. The current accepted-limits register (D2 owner-dispose quiescence, slow-seam 504, write-queue budget, older browser bundle, module re-import) is `docs/acceptance.md` §Known limitations.
- **A browser bundle older than this build drops `oauth.credentialKey` on save**; reload the Settings page after upgrading (one re-authorization may be needed).
- **The real-browser pass is not part of this changelog entry**; it remains a pre-tag maintainer gate (a pass on this tree or an explicit waiver). Live smoke passes on the exact alpha.4 anchor (M1 `R3-live-capture: not-captured`).

## [0.2.8] - 2026-12-04

Runtime action liveness: every action is bounded end to end, one server's
wedged teardown can no longer block another server's actions, and a lost action
response is recoverable through the additive action journal. The wire stays
`v:1` and additive; the declared support line (`0.2.3-alpha.2`) is unchanged.

### Added — package icon

- **The Plugins page now shows the plugin's own icon.** The bundle shipped no
  package artwork (`package.json` had no `icon` field, no `./icon` export and
  `files` carried only `lib` + the patch), so dsh's app-boot `iconOf()`
  returned nothing and the Installed-plugins card fell back to the panel's
  default artwork. `icon.svg` ships the plug mark on the shared 24-unit canvas
  with a fixed ink gradient (an `<img>`-loaded SVG has no CSS context for
  `currentColor`), declared through the manifest `icon` field and the `files`
  whitelist; `verify-package` asserts the packed bytes (one well-formed `<svg>`
  root with `xmlns`, the four plug paths, the 256 KiB cap) and now also guards
  the lock's top-level `version`. `tests/client/icon-asset.spec.ts` pins the
  shipped file to the inline glyph, and M0 fails when the installed inventory
  row carries no SVG icon data URL.
- **Icon attribution.** The plug geometry reproduces Lucide's `plug`
  (`lucide-static` 0.525.0, ISC; sampled 0.263.0/0.309.0/0.400.0/0.468.0/0.525.0 carry the same paths);
  `LICENSE` gains a Third-party notices section.

### Fixed — runtime action liveness

- **Runtime actions can no longer leave the UI pending forever.** The action
  route answers a per-kind reply deadline (30 s default, `test` 40 s,
  `authorize` 35 s; hard ceiling 40 s — below the chamber gateway's 45 s
  non-long-RPC window) with a fixed `504 {code:'timeout'}` while an
  uncancellable action continues. The browser half wraps every request (action
  POST, response-body read, base discovery, status/tools/refresh) in an
  injectable budget, keeps one store-owned `ActionSession` per (server, lane),
  terminalizes every pending state (settled/failed/timed-out/reconciled),
  releases the section/detail locks, aborts in-flight calls on `resetBases()`
  and store dispose, and shows a timeout as "outcome unknown" with a manual
  retry (never an automatic one; mutating actions confirm).
- **One wedged server can no longer block every action.** Host actions run as
  budgeted jobs on per-server serial lanes (document commits are coalesced per
  server; global concurrency capped); every teardown seam (instance/seat/owner
  dispose, `deleteRecord`, `owner.cancel`, seat creation/import, probe drain,
  manager dispose) has its own budget; a breached teardown converges to the
  existing per-row `failed{cleanup}` quarantine; identity/epoch guards drop late
  writes and a late seat/instance is reaped; `test`/probe use a per-server
  lease instead of creating a second live seat.
- **Liveness is observable and recoverable.** Additive wire fields (`actionId`,
  `lastAction`/`actions`, `chain`) record bounded action progress; a repeated
  action id joins/replays within the journal's cap/TTL window (after eviction
  or a Host restart the same id is a new action), so a retry of a still-journaled
  action is not executed twice;
  fixed `received/started/settled/failed/abandoned`
  log events let a field report distinguish "request never arrived / queued
  behind a wedged job / executed but the response was lost".
- **Docs** corrected the "all seven actions serialized" statements, added the
  Action lifecycle & liveness section (invariants, budget table, abandonment,
  wire additive rules) and refreshed the acceptance gate evidence.

### Changed

- Action failures may now answer `504 timeout` (reply deadline) alongside the
  existing 400/404/409/500 codes; the browser renders a timeout as an unknown
  outcome instead of a generic failure.
- Settings writes are budgeted (30 s, without cancelling the underlying RPC):
  a timed-out host mutation returns `save-failed` with `uncertain:true`, keeps
  the newly stored secrets (the mutation may land later), and a timed-out
  credential set returns `secret-write-failed` with best-effort cleanup when
  the late set lands — only if the ref is not referenced by the current
  document and no later write superseded it; otherwise the literal stays and
  must be cleared manually. The UI shows a distinct unknown-outcome copy for
  an uncertain save. Both release the shared write tail.

### Known limitations (this line)

- A request whose body never finishes is buffered by the transport before the
  plugin route (not fixable in this plugin).
- `failed{cleanup}` remains a per-row terminal state that needs a plugin/Host
  restart; late-confirmed teardown only logs and never auto-remounts.
- A disposer hanging inside a third-party fiber is not bounded by the manager's
  dispose cap; HMR may still need a Host restart.
- Settings saves stay on their own client queue (separate from action
  sessions) and are budgeted (30 s). A timeout is an unknown outcome: the
  underlying RPC is not cancelled, a late host mutation can still land, and a
  late credential set is best-effort unset (an unreferenced literal may remain
  until Clear). It no longer leaves a permanent Saving… state.
- A browser still running the previous 0.2.7 bundle has no client budgets or
  action sessions; its pending action clears only through the host reply
  deadline (a fixed 504 renders the shipped generic failure). Reload after
  upgrading.
- `dsh 0.2.3-alpha.3` remains an out-of-line anchor: its live smoke and action
  route pass on this build, but `verify-generation` fails on the alpha.3 type
  surface (`dsh-tools` removed `ToolRegistrationOptions`), so widening the
  declared line needs a source/test migration first.

## [0.2.7] - 2026-11-29

Adds the official-plane read-only ledger, long-poll status refresh and probe
diagnostics, and closes the "cannot test a globally disabled server" gap. The
workspace gate, per-agent registration, capture-only façade and token-free wire
are unchanged; global/ACP management stays with the official plane. **Versioning
note:** the maintainer directed the planned next-batch Host/long-poll items into
`0.2.7`; it is a feature/minor-content release under that number (not a
patch-only release).

### Added

- **Host MCP tab (official-plane ledger).** A full status response now carries
  `host: HostFleetView` (cap 200 rows) projected from the official
  `mcpManager.list()` — fixed phase/code fields only, never `lastError`,
  cleanup text, attempt ids/URLs or transport/config fields. The settings
  section renders a third read-only tab when the plane is available; rows carry
  global/retained/name-conflict tags and no action controls. The tab recovers
  without a reload: polling no longer gates on a non-empty document, so the
  official plane can appear while the plugin document is empty.
- **Long-poll refresh.** `GET /api/mcp-scope.status?wait=<1..25>` (full view
  only) resolves on the next status/capture change or the timeout; background
  polling uses it when the Host tab is not active **and the document has rows**.
  Mount/action/Host-tab
  refreshes stay immediate (a pending wait is aborted), `waited: true` marks a
  wait-path answer, and an old/unavailable route falls back to the 10 s poll.
  Waiters are capped at 64 (excess readers get an immediate answer).
  `?server=NAME` + wait is a 400 and never a new route.
- **Gateway long-poll verified.** The 0.2.7 wait path was measured through the
  gateway proxy behavior: 0.4.5 arms a 45 s non-long-RPC header window, so a
  25 s wait returns 200 with a 20 s margin; a 50 s answer times out at 45 s.
  Probe `timeoutMs` is capped at 30 s for the same reason. Evidence:
  `.scratch/research/gateway-longpoll-probe.md`.
- **Official manager watch as wake-only.** The host half structurally uses
  `ctx.get('mcpManager')?.watch(signal)` when present; each list change wakes
  pending status readers, but no upstream field/text is copied into our wire.
  Absent/broken watch falls back to the status wait timeout.
- **Custom capture cap is configurable.** `maxSyncTools` (hand-edited; preserved by schema decode/draft;
  default 2000, 1..10000) overrides the eager-capture cap per server; the editor
  preserves the value but does not render an input yet. It remains a safety
  bound, not upstream parity.
- **Fresh probe option.** `test` accepts `probe.fresh: true` and the server
  detail's Test options checkbox makes a connected row open a new client
  instead of returning the live count; any explicit probe cap also forces a
  fresh probe (otherwise caps would be silently ignored). Disabled/manual-stopped
  probes were already fresh.
- **Probe detail and options.** The `test` action accepts fixed optional
  `probe: { timeoutMs?, maxPages?, maxToolNames? }` (bounded 30 s / 512 / 4096;
  the server detail exposes a Test options disclosure)
  and reports `durationMs` plus a sanitised `serverInfo {name, version}`;
  raw advertised tool names and upstream messages still never cross the wire.
- **Disabled-row test.** `test` now probes a globally disabled or manually
  stopped server through a temporary seat (official manager parity: test before
  enabling); connect/disconnect/restart keep refusing a disabled row. The
  temporary seat is released after the probe; OAuth rows and an in-flight
  authorization attempt are exempt so a probe cannot abort a browser flow.

### Fixed

- **Probe lifecycle.** The `test` action forwards the request abort signal to the
  probe, and server removal/unmount aborts then drains in-flight probes before
  disposing the seat/host (matching the upstream `allSettled` ordering). A
  successful exchange with unconfirmed cleanup now reports the fixed `cleanup`
  code instead of `ok:true`.
- **Cross-transport fields are host-warned and repaired by a clean edit.** A
  stdio row carrying `url`/`headers`/`oauth`, or an HTTP row carrying
  `command`/`args`/`cwd`/`env`/`envKeys`, is logged once by the host and stripped
  from the canonical row. Opening/saving that row re-submits a clean row and
  repairs it; a caller that submits raw extras is refused with the field names.
  Unrelated add/remove/global toggles stay usable — a whole-document gate would
  deadlock when multiple bad rows exist.
- **Host log redaction.** `safeErrorText` now redacts URL query/fragment values,
  `Bearer`/`Basic` credentials and credential-shaped key/value assignments
  before the one-line sanitizer. Wire output is unchanged (fixed codes only).
- **Host-tab repaint.** `runtimeSnapshotsEqual` compares the host ledger
  field-by-field (ignoring its `at`), so a changed official fleet repaints and
  an unchanged poll does not; `refreshAll` publishes host, `refreshServer`
  preserves it.

### Changed

- **Probe options are exposed.** The server detail has a `Test options`
  disclosure for the three bounded caps (30 s / 512 / 4096; 30 s keeps the
  probe inside the gateway's 45 s non-long-RPC window); blank fields use the
  upstream 10 s / 16 / 512 defaults. Invalid values are ignored.
- **Docs.** README/acceptance/design state the read-only official-plane bridge,
  the disabled-row probe, probe options/detail and the long-poll fallback; the
  existing limits (web-app global/ACP use the official plane; headless/CLI has
  no official MCP manager; no official fleet actions) are unchanged.

## [0.2.6] - 2026-11-27

The **first stable release of the 0.2.6 line** and the architecture-A landing.
The shipped code is identical to `0.2.6-alpha.0`; this release only removes the
prerelease suffix and records the stable acceptance gates on the release commit,
including the real-browser pass the prerelease left outstanding. The exhaustive
per-feature notes for the line are in the
[0.2.6-alpha.0](https://github.com/panzeyu2013/dsh-chamber-mcp/blob/main/CHANGELOG.md#026-alpha0---2026-11-23)
section below; this section is the stable summary.

**Highlights.**

- **Architecture A.** The plugin's own connection layer is retired into one
  mounted official `@deepseek-ai/dsh-mcp-client` instance per configured
  server: an isolated seat fiber plus four capture-only façades, with
  `src/agents.ts` as the only per-agent fan-out. Transport, the
  `${credential:…}` templates, reconnect/backoff, generation swaps,
  instructions and the resource provider are upstream's; the plugin keeps the
  per-workspace gate, its settings surface, the status/action routes, the OAuth
  actions and the transcript rows.
- **Per-workspace enablement, default OFF.** A server is configured once and
  effective nowhere until a workspace explicitly enables it; tools register per
  agent scope, never globally, a workspace without the record never sees the
  server's tools in its session's model-visible tool set, and subagent
  delegation narrows (never widens) the set.
- **On-demand tool loading.** `toolLoading: 'on-demand'` lists only
  `mcp__<serverName>__load_tools` and renders the catalog into the prompt;
  a loaded tool enters an agent scope only through the fail-closed admission
  (workspace gate + `toolFilter` narrowing, revocable).
- **OAuth browser authorization (O2).** Streamable-HTTP rows can carry an
  `oauth` block; the official browser flow (PKCE S256/DCR, the
  `webserver/request` callback, grant read/refresh/redaction) runs through the
  seat's private isolated `McpClientHost`, the grant lives in the credentials
  domain under a derived key, and sign-out runs retire → disposeOwner → unmount
  → delete record → remount with a cleanup guard.
- **Settings and transcript surfaces.** The official
  `settings.section.icon` seat, server list → detail → editor, the workspace
  view, the runtime status/action/tool routes, the keyed MCP tool-call rows
  ("Load tools" for the loader) and the registered-tools notice.
- **One support line.** dsh `0.2.3-alpha.2` (cordis `4.2.0-alpha.1`) is the
  compile anchor, the dev pin and the only declared peer line
  (`^0.2.3-alpha.2`); the runtime preflight refuses an out-of-range host, so a
  0.2.0/0.2.1/0.2.2 instance must upgrade dsh first. **0.2.5 stays the frozen
  last release of the old line.**

**Acceptance (release commit, 2026-11-27).**

- **Real-browser pass: RECORDED.** A stock Chromium 131 (Playwright build 1148)
  over CDP against a scratch `dsh@0.2.3-alpha.2` instance running the packed
  `0.2.6`: the Factory settings section renders, the same section is reused
  from the shell's Plugins page, the `settings.section.icon` plug mark renders
  in the sidebar, an OAuth popup/callback round-trip (fake authorization server)
  flips the row to authorized and Sign out clears the grant, and an
  official-plane same-name server renders `failed{conflict}` (`名称冲突`)
  instead of shadowing or a second process. Transcript:
  `.scratch/browser-pass/report.md` with screenshots under
  `.scratch/browser-pass/shots/` (local evidence, gitignored).
- `npm run check` — PASS: typecheck (both tsconfigs); **37 spec files / 812
  tests**; coverage statements/lines **93.27 %**, branches **87.27 %**,
  functions **89.22 %** (floors 93 / 85 / 86 / 93); build; `verify:package`
  (65 tarball entries, consumer types, host entry, client-bundle purity,
  `verify-client-artifact`, determinism over 61 files). Log:
  `.scratch/exec/release-0.2.6-check.log` (EXIT 0).
- `node scripts/verify-generation.mjs 0.2.3-alpha.2` — PASS (no `--pin`).
  Log: `.scratch/exec/release-0.2.6-verify-gen.log`.
- Live smoke on an `0.2.3-alpha.2` anchor — M0 PASS (install/boot through the
  anchor CLI, settings write → volatile commit → reconcile → connect, the tools
  route listing both fixture tools before and after a restart, stale-revision
  write refused, workspace flips driven). M1's model-facing capture stays
  `not-captured` on headless anchors (transcript evidence, not a gate). Log:
  `.scratch/exec/release-0.2.6-smoke.log` (EXIT 0).

## [0.2.6-alpha.0] - 2026-11-23

First prerelease of the 0.2.6 line: the plugin moves to dsh `0.2.3-alpha.2` as
its ONE supported generation (single support line, no legacy compatibility) and
lands **architecture A** — the plugin's own connection layer retires into a
mounted official `@deepseek-ai/dsh-mcp-client` instance per configured server,
with capture-only isolated façades and an applier-owned per-agent fan-out. The
same prerelease adds on-demand tool loading, OAuth browser authorization (O2)
and the browser-half surfaces that manage them. **0.2.5 is frozen as the last
release of the old multi-line window**, and a host on 0.2.0/0.2.1/0.2.2 must
upgrade dsh first (the runtime preflight refuses an out-of-range bundle).

**Acceptance status:** the headless gates below are green, but the **manual
real-browser pass is NOT recorded for this prerelease** — it is required before
the stable `0.2.6` tag. The pass covers the Factory settings-section render,
Plugins-page reuse, the `settings.section.icon` seat, the OAuth
popup/callback round-trip and official-plane coexistence; see
`docs/RELEASE.md` §Pre-tag checklist step 3a and `docs/acceptance.md`
§Gate evidence. This prerelease ships with the pass outstanding.

### Added

- **On-demand tool loading.** A server row can set `toolLoading: 'on-demand'`:
  the mounted instance lists only the loader tool
  (`mcp__<serverName>__load_tools`) and renders the per-server catalog into the
  prompt; a loaded tool enters an agent scope only through the applier's
  fail-closed admission (workspace gate + subagent `toolFilter` narrowing,
  revocable), loaded records survive gate flips and same-epoch reconnects and
  are forgotten on a generation change. The editor exposes the mode, the detail
  renders the catalog count/hint, the transcript row titles the loader "Load
  tools", and the registered-tools notice parses the catalog from the rendered
  prompt with the official loader-sentence signature (tool descriptions render
  into the same prompt, so a bare heading is not trusted).
- **OAuth browser authorization (O2).** Streamable-HTTP rows can carry an
  `oauth` block (http only; refused beside an `Authorization` header). The
  official browser flow is reused through the seat's PRIVATE isolated
  `McpClientHost`: PKCE S256/DCR and the `webserver/request` callback listener
  live on the seat fiber, the grant is committed to the credentials domain under
  the derived key `mcp-client/mcp-scope-<sha256(serverName)[:16]>`, and the
  mounted instance owns grant read/refresh/CAS/redaction plus the retry on
  `credentials/record-updated`. Runtime actions `authorize`,
  `cancel-authorization` and `sign-out` (retire → disposeOwner → unmount →
  delete record → mount; an unconfirmed cleanup keeps the grant and reports
  `failed{cleanup}`). The detail shows a status pill, the five reason lines,
  Authorize/Authorize again, Cancel, confirmed Sign out and a copyable URL
  fallback when the popup is blocked. An enabled http+OAuth row keeps its seat/
  host while disabled; a globally disabled one provisions them lazily when the
  authorize action runs, so authorization works before the server is enabled
  without paying the seat cost up front; a composition without `authorization`
  + `webServer` degrades to the fixed `oauth-unavailable` code.
- **Wire v2 runtime surface.** `src/shared/wire.ts` freezes the host↔browser
  contract: nine phases (incl. `waiting-credentials`/`waiting-authorization`),
  fourteen fixed error codes, the token-free authorization attempt view (seven
  phases, five reasons, a fixed failure enum), tool-list mode
  `definitions|catalog`, and seven actions. The status view gains
  `configured`/`syncedAt`/`authReason`/`authorization`; a removed row whose
  cleanup is unconfirmed is retained as a `configured:false` orphan row; an
  unknown upstream variant degrades to a fixed `failed{load}` instead of a
  healthy phase.
- **Config surface.** Document rows now carry the upstream-named connection
  knobs (`toolCallTimeoutMs` with the legacy `timeoutMs` read-compat alias,
  `startupTimeoutMs`, `closeTimeoutMs`, `toolLoading`), the
  `env`/`headers` credential-template maps (the editor writes them; the old
  `envKeys`/`{name,ref}` rows remain read-compat) and the HTTP `oauth` block.
  The editor exposes the three timeouts, the loading mode and OAuth
  enable/clientId/scope in its advanced disclosure; import normalizes once
  through `canonicalDoc` and strips the unexposed fields
  (`maxInstructionBytes`/`catalogDescriptionMaxLength`/`failOnStartupError`/
  `expandTemplates`) with a warning.
- **Browser half.** The official `settings.section.icon` seat replaces the DOM
  patch: the nav row's plug mark is now a real slot contribution
  (`{name:'settings.section.icon', id:'mcp-scope'}`), verified by
  `verify-client-artifact`; in the shell's Plugins page the section is claimed
  by the Loader row page. The OAuth panel, the catalog view and the
  "Load tools" transcript row; Restart joins Connect/Disconnect; the runtime
  store speaks wire v2 (phase pills, attempt view, catalog marker) and refreshes
  OAuth state from the forwarded `credentials/record-updated` event.
- **Host modules.** NEW `src/facade.ts` (capture-only
  `tools`/`systemPrompt`/`mcpResources`/`credentials` façades +
  `CaptureStore`), `src/host-config.ts` (document row → upstream
  `ConfigInput`, the one template parser and the derived OAuth key),
  `src/upstream.ts` (lazy official-host acquisition; a failed load is not
  cached), `src/server-fiber.ts` (per-definition seat child fiber + private
  `McpClientHost`), `src/oauth-authorization.ts` (owner/registry),
  `src/status.ts` (pure status classifier/projection + wire mapping),
  `src/log.ts` (the one logger surface + control-character sanitizer),
  `src/shared/{wire,defaults,oauth}.ts`; `manager.ts`/`agents.ts`/
  `index.ts`/`routes.ts`/`schema.ts`/`shared/model.ts` rewritten around
  them.

### Changed

- **The compile-time and declared generation moves to dsh `0.2.3-alpha.2`, and
  the support window is now ONE line.** All 28 `@deepseek-ai/dsh-*`
  devDependencies pin `0.2.3-alpha.2`, with `@deepseek-ai/cordis`
  `4.2.0-alpha.1`, `@deepseek-ai/cordis-plugin-loader` `1.2.0-alpha.1` and
  `@deepseek-ai/schemastery` `~3.20.0-alpha.1` (a single range; the old
  `^3.18.4 || ~3.18.6-alpha.2` union is gone). The peer range becomes the single
  line `^0.2.3-alpha.2` (cordis `~4.2.0-alpha.1`): the 0.2.0/0.2.1/0.2.2
  lines are no longer declared, compiled or smoke-verified.
  `@deepseek-ai/dsh-mcp-client` becomes a REQUIRED peer (it was optional), and
  `@deepseek-ai/dsh-scope`, `@deepseek-ai/dsh-client-ui-slots` and
  `@deepseek-ai/dsh-api-workspace-controller` join it as required peers (a
  shipped value import for the capture façades, and the browser half's
  slot/workspace-controller type + service surface). `@deepseek-ai/dsh-mcp-resources` and
  `@deepseek-ai/dsh-system-prompt` remain the ONLY optional peers. The
  `@deepseek-ai/dsh-attachment` peer is GONE — attachment is not a peer at all
  any more (devDependency only) — and the required `-subprocess` and
  `-timeout` peers are REMOVED too (both remain devDependencies). The runtime
  dependency surface is
  `@deepseek-ai/schemastery` alone: `@modelcontextprotocol/client` and
  `zod` are no longer runtime dependencies (`zod` and
  `@modelcontextprotocol/server` are devDependencies used by the test
  fixtures, and `@modelcontextprotocol/client` is not declared at all — the
  mounted official instance brings its own SDK copy).
  `@deepseek-ai/dsh-session-projection` and
  `@deepseek-ai/dsh-authorization` join the devDependencies. The lockfile was
  re-resolved in a clean tree — an in-place refresh cannot cross a generation
  move, because the old lock's peers conflict with the new framework pins —
  `npm ci` installs it without rewriting, and every non-root entry carries
  `integrity`.
- **The connection layer is retired into the official instance.** Every
  configured server is a SEAT: one child fiber that isolates
  `tools`/`systemPrompt`/`mcpResources`/`credentials`/`mcpClientHost`,
  installs four capture-only façades and constructs ONE private
  `McpClientHost`; the mounted instance now owns the transport,
  `${credential:…}` templates, reconnect/backoff, generation swap,
  instructions and the resource provider. The plugin no longer opens a
  connection, builds a tool definition or registers a tool globally: captures
  are coalesced by the manager and fanned out by `src/agents.ts` into live
  agent scopes only, with idempotence `(epoch, capture.version)`.
  `src/host-config.ts` performs the ONE `host.validate` resolution shared by
  mount/probe/authorization; the manager keeps document→lifecycle reconcile,
  the status projection, the conflict/cleanup guards, the seven actions and the
  OAuth lifecycle port. Client identity on the wire is the official
  `dsh-mcp-client`; connection-layer log lines are upstream's
  `mcp-client(<server>):`, plugin lines stay `mcp-scope(…)`.
- **Behaviour changes from 0.2.5 (ledger; full text `docs/design.md` §5(g)).**
  A same-name server in the official manager plane is a hard
  `failed{conflict}` (read-only pre-check + mount-race classification), not
  shadowing/two processes; a missing credential ref reports
  `waiting-credentials` instead of silently skipping the key; the tool-list
  wire entry has no `rawName` field at all — it carries `publicName` plus the
  capped description, and the raw MCP name only ever goes to the server — and
  on-demand servers are marked `mode:'catalog'`; `DEFAULT_MAX_SYNC_TOOLS`
  (2000) is an eager-capture truncate-and-flag (the seam canary is exempt,
  on-demand is not forced);
  reconnect becomes a document pass-through with upstream defaults; a
  tool-less server still publishes its instruction section/resources
  (enablement-only gate); a gate flip no longer replays context sections (only
  an epoch change does); an unconfirmed teardown retains a
  `configured:false` orphan row and blocks remount (`failed{cleanup}`) until
  the plugin/Host restarts; the editor writes the upstream credential-template
  maps instead of the legacy containers; settings-document downgrade is not
  promised.
- **Source adaptation, no compatibility shim.** dsh 0.2.3-alpha.2 removed the
  `ctx.root` property, so the three reads in `src/index.ts` are written directly
  as `ctx[Context.root]` (a VALUE import of `Context` replaces the type-only
  one). No feature-detected accessor or old-line path is kept: the plugin
  declares one line.
- **Test recipe: the real-service mount now needs session projections first.**
  `@deepseek-ai/dsh-system-prompt` on this line injects `sessionProjections`,
  and `fiber.await()` resolves for a PENDING fiber, so a bare
  `ctx.plugin(SystemPrompt)` left the tools-injecting factory ctx `undefined`
  (25 suite failures in the unpatched derived tree). The shared recipe
  `tests/support/mount-real.ts` mounts `SessionProjectionRegistry` →
  `SystemPrompt` → `ToolRuntime` → the factory ctx;
  `tests/host/agents.spec.ts` and `tests/host/applier-admission.spec.ts` use
  it.
- **Adapter output-schema assertion widened.** The official
  `createMcpToolDefinition` canonical output now carries a `description` on
  `content.items`; `tests/tools.spec.ts` asserts it instead of the previous
  exact shape.
- **CI: single line, no compat matrix.** `.github/workflows/ci.yml` drops the
  cross-line `compat` job (and the per-line framework pins it carried) and runs
  `npm ci` + `npm run check` against the one dev generation. The manual smoke
  job now REQUIRES `DSH_SMOKE_ANCHORS` — a comma-separated list of anchor CLI
  paths inside `^0.2.3-alpha.2` — and hard-fails when the variable is empty
  instead of silently falling back to the chamber gateway anchor, which is
  outside the declared range. `scripts/verify-generation.mjs` gained the
  `cordis.patch.yml`/`vitest.config.ts`/`LICENSE` copy entries for the scratch
  tree, and its peer diagnostic now uses npm semantics (no
  `includePrerelease`).
- **Release flow: prereleases are marked as such.**
  `.github/workflows/release.yml` sets `prerelease: contains(version, '-')`, so
  the `0.2.6-alpha.N` series publishes as GitHub prereleases; only the stable
  `0.2.6` (after upstream 0.2.3 stabilises) becomes the normal Release.
  Tagging/publishing remain maintainer actions.
- **Docs refreshed to the landed reality.** `docs/design.md` §5(g) is now the
  LANDED architecture A (module responsibilities, seat lifecycle sequence,
  capture/applier split, OAuth O2 data flow, frozen wire vocabulary, the
  16-item behaviour-change ledger and the deferred register); the module/file
  map, §4 runtime behaviour, §5 deviations, §6 browser overview, §9.4 (official
  `settings.section.icon` seat; the DOM patch is deleted) and §10 are updated
  to the shipped tree. `docs/acceptance.md` carries the shipped-line known
  limitations, E12 (on-demand) / E13 (OAuth), the updated evidence matrix and
  the gate-evidence section. The READMEs state the mounted-official-instance
  architecture, add on-demand and OAuth features/limits and the single-line
  support window; `AGENTS.md` maps the landed modules and adds the
  architecture/wire/OAuth invariants; `docs/RELEASE.md` records the
  dynamic-import rule for the HOST (not the old adapter) and the single-line
  smoke. The release-notes flow is unchanged; the release workflow now gates the
  GitHub-Release mutation to TAG PUSHES (with an explicit `tag_name`, so a manual
  dispatch can never create a branch-named release) and marks `-alpha` versions
  as GitHub prereleases, described above.
- **Tests and gates.** The suite is now 37 spec files / 812 tests (host, client
  and acceptance) with coverage statements 93.27 %, branches 87.27 % and
  functions 89.22 % (floors 93/85/86/93). Measured on the landed tree
  (2026-11-23): `npm run check` green (typecheck, coverage, build,
  `verify:package` incl. 65 tarball entries, consumer types, client-bundle
  purity, `verify-client-artifact` and determinism over 61 files);
  `verify-generation 0.2.3-alpha.2` PASS with NO `--pin`; alpha.2 M0 live
  smoke PASS (install/boot, settings write → volatile commit → reconcile →
  connect, the tools route before and after a restart; the workspace gate is
  asserted by the real-mount seam spec and the applier suites, not this smoke).
  Evidence: `.scratch/exec/{check-ship5,verify-gen-ship4,m0-ship4}.log`.

### Removed

- The plugin's own connection layer: `src/server.ts`, `src/transport.ts`,
  `src/server-context.ts` and `src/tools.ts` (transport factory, connection
  supervision, instruction/resource publication, definition builder), together with their
  suites (`server-*`, `transport`, `http`, `manager-*` groups) — replaced by
  the architecture-A suites (`server-seat`, `upstream-mount-gate`,
  `facade`, `facade-integration`, `upstream-lifecycle`, `status-mapping`,
  `host-config`, `config-parity`, `applier-admission`, `oauth-*`).
- The `src/client/nav-icon.ts` settings-sidebar DOM patch, its spec and its
  `verify-client-artifact` nav seed — replaced by the official
  `settings.section.icon` seat.
- The multi-line peer range `^0.2.0-rc.1 || ^0.2.1-rc.1 || ^0.2.2-alpha.3`,
  the cross-line CI `compat` matrix, and the optional
  `@deepseek-ai/dsh-mcp-client` peer declaration.

## [0.2.5] - 2026-11-14

A maintenance/build-compatibility release: the compile-time dsh generation
moves to `0.2.2-rc.3`; the declared peer range, runtime dependencies and
plugin behaviour are unchanged, so it is a drop-in upgrade with no action
required.

### Changed

- **The compile-time generation moves to dsh `0.2.2-rc.3`.** The 26
  `@deepseek-ai/dsh-*` devDependencies move from `0.2.2-alpha.3` to
  `0.2.2-rc.3`, with `@deepseek-ai/cordis` 4.1.0 and
  `@deepseek-ai/cordis-plugin-loader` 1.1.0; schemastery keeps the
  `^3.18.4 || ~3.18.6-alpha.2` union (the rc.3 line peers on `~3.19.0`, which
  `^3.18.4` reaches, while the alpha branch keeps an alpha.3 host installable
  from the same range — simplify it only if alpha.3 ever leaves the peer
  range). The peer range is UNCHANGED: `^0.2.2-alpha.3` already admits every
  0.2.2 prerelease (the runtime preflight is prerelease-inclusive), so
  rc.1–rc.3 install from the same declared window. CI's compat matrix gains
  the peer range's literal floor `0.2.2-alpha.3` (cordis 4.0.6-alpha.2,
  loader 1.0.7-alpha.2, schemastery ~3.18.6-alpha.2) so "a peer claim is never
  wider than an actual compile" also holds at the bottom of the window. The
  lockfile was fully re-resolved against `registry.npmjs.org` — an in-place
  refresh cannot work across a generation move, because the old lock's alpha.3
  peers conflict with the new framework pins: the 46 existing
  `@deepseek-ai/dsh-*` entries move to rc.3 and `@deepseek-ai/dsh-error` is
  added (47 total), the framework packages move to 4.1.0 / 1.1.0 / 3.19.0 with their
  cordis-family siblings, the nested `zod` copies move 4.4.3 → 4.6.6
  (top-level stays 4.6.7), and the non-generation dev transitives move within
  their ranges — mostly patch-level, but `rollup` (and its platform packages)
  4.67.4 → 4.68.3, `ws` 8.22.1 → 8.23.0 and `ansi-regex` 6.5.0 → 6.6.0 are
  minor bumps, and the optional `@napi-rs/lzma-linux-x64-gnu` drops out with
  rollup 4.68.3. Every `resolved` URL in the tracked lock is
  `registry.npmjs.org` and every non-root entry carries `integrity`; `npm ci`
  on a clean copy passes and does not rewrite the lock.
- **`AgentRegistry.roots()` is gone; the manager adapter reads `list()`.**
  `@deepseek-ai/dsh-agent` 0.2.2-rc.3 removed `roots()` (and `isOwnedBy()`)
  from both types and runtime — no declared generation ever exposed a
  `roots()`-without-`list()` registry — so `src/manager.ts` now wires
  `list: () => [...ctx.agents.list()]`, `src/agents.ts` requires `list()` on
  its registry projection, the optional legacy `roots()` fallback and its
  synthetic test are gone (a list-only boot-scan test remains), and the dead
  `Agent` type import/`roots` fixtures were removed. This is a compile-surface
  adaptation, not a runtime fix: the previous build already worked on rc.3
  because `list()` exists and the fallback was unreachable, but the compile
  gate failed with exactly two `TS2339`s on `src/manager.ts`. Verified:
  `npm run check` green on the rc.3 tree (575 tests, coverage thresholds met,
  packed artifact + determinism), `verify-generation` PASS on rc.3, rc.1,
  alpha.3, 0.2.1-rc.5 and 0.2.0-rc.1, and live smoke M0 PASS on one
  final-tree anchor per declared line — `0.2.0-rc.1`, `0.2.1-rc.5` and
  `0.2.2-rc.3` (one identical pre-tag packed tarball; the release's
  `.sha256` sidecar is the authoritative published digest), plus the
  chamber's `0.2.2-rc.1` baseline (M1's model-facing capture stays
  `not-captured` headlessly, as on every 0.2.x anchor).
- **Consumed-contract notes for the rc.3 line.** `createMcpToolDefinition` /
  `McpToolDefinitionOptions` and the `mcpResources` provider shape are stable;
  rc.3 DOES mark the three shared resource tools (`list_mcp_resources`,
  `list_mcp_resource_templates`, `read_mcp_resource`) concurrency-safe, so one
  provider may receive overlapping requests — this plugin's provider resolves
  the live generation per call and holds no shared state, now covered by a
  concurrent read/list test. `dsh-tools`' new `ToolContextUnavailableError` /
  `ToolGuardDenial` additions are additive while `ToolDefinition` /
  `register()` (including the pre-existing per-step `when`) are unchanged;
  cordis/loader/schemastery differ only in their manifests; the four client
  slot keys this plugin occupies are unchanged (rc.3 adds new keys and a
  `hoc` SlotKind additively). `docs/design.md` §5(a) item 9 carries the
  detailed audit.
- **Upstream's new global-plane MCP manager is documented as a separate
  plane.** dsh 0.2.2-rc.2 added `@deepseek-ai/dsh-mcp-manager` (mounted
  through `dsh-web-app`'s `mcp-manager` row; settings-driven fleet,
  `${credential:…}` templates, status/restart/probe, plugin registration) —
  it manages the whole Host and maps no workspace, so this plugin remains the
  per-workspace layer. The READMEs and `docs/acceptance.md` now say so and flag
  that the same `serverName` must not be configured in both planes: the
  agent-scoped registration shadows the global copy **name-for-name** for
  enabled agents, while other sessions still see the global one, and the
  duplicated name means two independent server processes/connections (a
  side-effectful server would run twice). The plugin's keyed tool-card row
  keys on the exact wire name, so it also renders those official-manager
  calls. The M0 smoke on rc.3 boots with the official manager mounted and the
  plugin's own namespace/row healthy.
- **Release runbook and docs refreshed.** `docs/RELEASE.md` now separates the
  ordinary in-place lock refresh from the clean-room generation-move
  procedure (no `node_modules`, explicit `--registry=https://registry.npmjs.org`
  so the tracked lock keeps canonical URLs), runs the live smoke on one anchor
  per declared line, and records the alpha.3 compat row; the READMEs'
  compatibility table names the final-tree smoke anchors.

## [0.2.4] - 2026-11-04

### Added

- **Settings IA: servers list → server detail → editor, plus a Workspaces view.**
  The list owns scanning (status, scope summary, tool count, name/state
  filters); the detail owns scope, tools, configuration/credentials,
  availability and the danger zone; the Workspaces tab answers the mirror
  question and batches one workspace through the new controller method
  `toggleWorkspaceServers`. Add/Edit is an independent view, so editing no
  longer freezes the list.
- **Optimistic, serialized writes.** Scope/allow switches update immediately,
  roll back on failure, and offer Undo. Every document mutation shares one
  serial queue; runtime actions stay independent.
- **Editor rework.** Import-first quick start, multi-server JSON candidate
  selection, submitted validation summary with focus, show/hide secrets,
  advanced disclosure, sticky footer, save-and-test, and sessionStorage draft
  persistence that never stores secret values.
- **Destructive-action clarity.** Removal names the server, enabled-workspace
  count and orphaned refs; clearing a credential names every server sharing the
  ref. Both use a focus-trapped confirmation.
- **Persistent feedback and diagnostics.** Failures stay inline with Retry;
  status pills, stale-view banner, diagnostic copy, tool search/copy and
  accessible tabs/disclosures.

### Changed

- **The compile-time generation moves to dsh `0.2.2-alpha.3`.** The 26
  `@deepseek-ai/dsh-*` devDependencies, `@deepseek-ai/cordis`
  (4.0.6-alpha.2) and `@deepseek-ai/cordis-plugin-loader` (1.0.7-alpha.2) now
  pin that generation, and `@deepseek-ai/schemastery` widens to
  `^3.18.4 || ~3.18.6-alpha.2` — `dsh-settings` on that line peers on the
  prerelease, which `^3.18.4` cannot reach (the dev install failed ERESOLVE
  without it), and the other packages only depend on it,
  while npm on a 0.2.1 host still resolves 3.18.5 from the same range. The peer
  range becomes `^0.2.0-rc.1 || ^0.2.1-rc.1 || ^0.2.2-alpha.3` — **the 0.1.7 line is dropped**
  in the same change: it shares the same Config/volatile model and adapter, but
  a third declared line owes a third compile gate and a third live smoke run,
  and the runtime preflight now refuses a 0.1.7 install — and the
  `@deepseek-ai/cordis` peer gains `~4.0.6-alpha.2` (plain semver does not let
  `^4.0.4` match a prerelease, even though the runtime gate is
  prerelease-inclusive). CI's `compat` job now compiles the declared older
  lines (`0.2.0-rc.1`, `0.2.1-rc.5`) with their own framework pins, because the
  dev tree's framework no longer satisfies them. Measured before the move
  (2026-11-04): rc.5 → 0.2.2-alpha.3 changed 266 of 306 shared packages, yet
  `dsh-mcp-client` and `dsh-mcp-resources` ship byte-identical `lib/index.js`;
  `ToolRuntime` became `ToolsService` with dispatch delegated to executor
  providers while `register()` kept its disposer ownership and single-argument
  call shape (0.2.2 adds an optional second argument); the
  settings, slot, `dsh.client` and `loader/volatile-update` contracts this
  plugin occupies are unchanged. `npm run check` is green on the new tree
  (574 tests, packed artifact, determinism), the smoke booted on a 0.2.2-alpha.3
  anchor and on the chamber's 0.2.1-rc.2 anchor, each listing the fixture's two
  tools, and the 0.2.0 line still typechecks under its pins. No source change.
  The lockfile was fully re-resolved, so two runtime dependencies moved inside
  their existing ranges — `@modelcontextprotocol/client` 2.3.1 → 2.4.0
  (`^2.2.0`) and `zod` 4.6.5 → 4.6.7 (`^4.4.3`) — and both smoke anchors
  exercised that client against the fixture stdio server.
- **The old card and staged-form components are gone** (`server-card.tsx`,
  `add-form.tsx`); the pure draft model moved to `draft.ts`, status/scope
  helpers to `view-model.ts`, and the views to `src/client/views/`.
- **Runtime polling is 10 s while visible, backing off to 30 s after a failed
  pass** (was 5 s); Test remains reachable without a current runtime view.
- The server section no longer renders per-card workspace blocks; per-server
  refresh lives in the detail and the stale banner owns the full-table retry.
  (The section header has carried no refresh control since 0.1.0.)
- **A wire `unknown` runtime state reads "Status unknown"** (never "Not
  started"), and a server the snapshot has no row for yet reads as unknown
  instead of a fabricated "Stopped".
- **The workspace name filter stays on screen while it narrows the list**, so a
  workspace disappearing under the five-workspace threshold cannot strand rows
  behind a filter nobody can clear.
- **The vitest suite is split into per-area files and gated on coverage.** The
  `server` (689 lines), `manager` (592) and `section-render` (1736) monoliths are
  cut into focused suites, and the `copy` / `styles` acceptance files folded into
  their owner suites: 39 files (18 host, 16 client, 3 acceptance) over shared
  fixtures in `tests/support/`, run under a forks pool, so the heavy
  server/manager groups really occupy separate workers. `npm run test:coverage`
  (v8, statements 93 / branches 85 / functions 86 / lines 93) replaces bare
  `npm test` in `npm run check` and CI, which also uploads
  `coverage-summary.json`. No behaviour change.

### Fixed

- **Bulk Undo restores the pre-batch scope of every row in ONE mutation.** A
  mixed "all on" followed by Undo no longer flips originally-on rows off; both
  server→workspaces and workspace→servers batches write the captured mix back
  through a single revision-fenced save (`restoreScopeValues`), so a failure
  cannot leave the document half restored.
- **A document that finishes loading no longer breaks the panel.** The status
  early returns used to sit above a `useMemo`, so `loading → ready` (or a
  dropped namespace) changed the hook count and React threw.
- **A failed bulk scope write reverts the rows it still owns and reports once.**
  Rows superseded by a newer click keep their newer value; a batch whose rows
  were all superseded stays silent instead of offering a Retry that replays the
  stale targets, and an Undo with nothing left to restore says so.
- **Copy JSON and import agree on credential references.** The plugin's
  `envKeys` shape is read back as reference-only env rows, so a copied server
  no longer loses its environment keys on import.
- **Unknown credential state is never cleaned up as "unset".** A refused save
  re-describes the dirty refs first and only unsets refs confirmed unset; a
  failed describe leaves the literal in place and reports it as kept.
- **Editing a definition cannot resurrect a disabled server.** Availability is
  preserved unless the caller explicitly stages it; the editor strips its
  stale draft flag.
- **Stale optimistic entries clear once the committed document reflects them**,
  and entries for removed servers/workspaces are pruned.
- **Dialog focus and keyboard trap are reliable**: auto-opened import modals
  own focus, a trap recovers focus from outside, and a pending confirmation
  keeps an enabled Dismiss control (plus `aria-busy`). View focus now has
  fallbacks after removal/cancel.
- **Writes stay serialized across section mounts.** The controller now owns a
  shared write tail in addition to the section queue, so closing Settings
  during a write and reopening it cannot read a stale revision and produce a
  spurious conflict.
- **Runtime/config polish**: refresh failures show the real message; success
  test notes retire; Tools refetch on a new sync generation; workspace/server
  scope counts use the same stored-override definition; runtime polling backs
  off for `unavailable` too; unchanged polls do not re-render the section.
- **A workspace literally named `__proto__` keeps its scope row.**
  `removeServerOverrides` rebuilds through `Object.fromEntries`, so clearing one
  server no longer turns that workspace row into the object's prototype (which
  dropped it from the list and every empty-row prune).

## [0.2.3] - 2026-10-28

### Changed

- **README restructured around positioning.** The root `README.md` is now
  Chinese and reader-first: what the plugin is, why the official MCP client is
  not enough, six core advantages, a 30-second quick start, and a compact
  reference for session behaviour, context cost, configuration and
  troubleshooting. `docs/README.en.md` is the English mirror and
  `docs/README.md` links both. No code or behaviour change.
- **MCP resource listing follows the declared capability.** A server that does
  not advertise the `resources` capability now answers `resources/list` and
  `resources/templates/list` with an empty page without asking the client at
  all, matching `@deepseek-ai/dsh-mcp-client` 0.2.1-rc.4+. The shared list
  tools already returned an empty page, but only because the MCP SDK client
  fell back on its own and logged on every call. `resources/read` keeps its
  normal error path.

### Security

- **The MCP protocol library moves to its patched line.** The runtime
  dependency `@modelcontextprotocol/client` goes from the exact `2.0.0` to
  `^2.2.0`: `2.0.0` falls inside GHSA-6qxp-vccf-f47h / CVE-2026-104850
  (`>=2.0.0, <2.2.0`, high — the OAuth client could send credentials to an
  authorization server the MCP server names). This plugin configures no OAuth
  provider (stdio and Streamable HTTP with explicit headers only), so no shipped
  path reaches the flaw — 2.2.0's only new public names are DPoP helpers, and the
  advisory fix itself touches the OAuth provider paths this plugin does not
  configure. The lock resolves `2.3.1`; the surface this plugin calls
  (`Client`, the transports, `Tool`) is unchanged. No API or behaviour change.

## [0.2.2] - 2026-09-28

### Added

- **dsh 0.2.0-generation support.** Peer ranges are now
  `^0.1.7-rc.2 || ^0.2.0-rc.1`, so both the 0.1.7 line and the 0.2.0 line
  install; the dev tree and the CI guard move to the resolved `0.2.0-rc.1`
  generation (cordis 4.0.4; `schemastery` `^3.18.4` unchanged). The blocker
  was never the API: the runtime has compared every `@deepseek-ai/dsh-*` peer
  of a profile bundle against its own version since the 0.1.7 line
  (`evaluatePluginCompatibility`, prerelease-inclusive, byte-identical in both
  lines), so the previous `^0.1.7-rc.2` range was refused purely by version —
  on a real `dsh@0.2.0-rc.1` instance, `dsh plugin --profile web add` exited 1
  with `installation rejected: Plugin dsh-chamber-mcp@0.2.1 is incompatible
  with dsh 0.2.0-rc.1: peerDependencies {… "^0.1.7-rc.2" …}`, and the
  boot-time preflight denies the row the same way. The consumed surface is
  unchanged: 24 of the 35 packages this plugin touches ship byte-identical
  `lib/` code, the slot/service key catalog is identical, `dsh-client-ui-tool`
  differs only in the generic row's shimmer, and `dsh-config-editor`'s
  rewritten `configuration()` was proven equivalent — the tree-wide diff (59
  packages with code changes) touches no contract this plugin calls. No
  production code changed (one stale comment synced). The live smoke driver's
  generation gate now evaluates the DECLARED peer range with `semver` rather
  than a version prefix, so `0.2.1`/`0.1.8` anchors pass while
  `0.1.7-alpha.2`/`0.2.0-beta.1` fail exactly as the runtime decides; the
  M1 + M0 pair runs green on a `0.2.0-rc.1` anchor and on the chamber's
  `0.1.7-rc.2` anchor.

### Fixed

- **The MCP tool-row lane can no longer throw into a framework publish path.**
  It borrowed the staged session's event window by calling `sessions.binding(id)`
  directly, but the 0.1.5/0.1.6 line's session service has no such accessor — on
  such a runtime that call threw inside the session-list publish (where this
  lane's subscriptions run) instead of degrading to the shipped generic row.
  Every seam the lane touches (`list.getSnapshot`, `list.subscribe`,
  `binding(id)`, `retainInfo`, `eventSource`) is now probed, and a service shape
  the lane cannot use is reported ONCE through a new `onUnsupported` hook, so an
  unsupported runtime shows up in the browser console instead of silently
  rendering every MCP call as the generic row.

## [0.2.1] - 2026-09-27

### Fixed

- **Settings: the ON-state switch knob is clickable again.** A checked switch
  moves its thumb with `transform: translateX(16px)`, and the transform
  promotes the thumb into the positioned paint layer *after* the absolutely
  positioned checkbox in DOM order, so a real browser hit-tested the knob to
  the decoration and the click did nothing: the switch could be turned ON from
  its knob but not OFF, at all three sites (card head, workspace row, staged
  form). The decorative track is now `pointer-events: none`, so every pixel of
  the 44x28 target reaches the input. Alongside it: the focus ring's outer edge
  now traces that hit box (`outline-offset: 2px`), and both switch labels reach
  4px back over the gap between the hit box and the label text (`margin-left:
  -4px; padding-left: 4px`), closing a 4x28 dead column that swallowed clicks.

- **The MCP transcript row is back on the pinned generation.** dsh 0.1.7 moved
  the staged-session selection out of the session list's `current` scalar and
  into each catalog row's `retainedBy` counts, while this lane still read only
  `current`: it discovered no MCP names at all, registered no keyed
  `tool.call.toolview` views, and every `mcp__…` call silently fell back to the
  shipped generic row (no plug glyph, no server·tool title, no argument
  summary). The observer now selects the staged session the way the shipped UI
  does — the catalog row with `retainedBy.mainView > 0`, preferring the id it
  already bound — and watches that session's `retainInfo` for the switch. The
  legacy `current` scalar still works, and a catalog id holding a live binding
  is the last-resort fallback. The session fakes in the unit test and in the
  `verify:package` artifact gate now encode the 0.1.7 shape, so this class of
  drift cannot stay silent again.

## [0.2.0] - 2026-09-25

### Changed (breaking)

- **dsh 0.1.7 generation only.** Peer ranges are now `^0.1.7-rc.2`; the
  0.1.5/0.1.6 generation is no longer supported. The dev tree pins
  `0.1.7-rc.2` with cordis 4.0.4 and schemastery `^3.18.4` (the first line
  with `.volatile()`), and the plugin's verbatim port of the official tool
  adapter was removed: the host now requires `@deepseek-ai/dsh-mcp-client`'s
  `createMcpToolDefinition`, whose 0.1.7 projection hook is `projectContent`
  (it was `finalizeContent` in 0.1.6).
- **Settings moved from the shared settings namespace onto the plugin's own
  Loader entry Config.** 0.1.7 replaced `dsh-settings`'s
  `installSection`/`settingsScope` seams with schema-derived forms
  (`SettingsForms` / `ctx.configForms`) persisted to the profile's
  `cordis.patch.yml`. The host half now exports `Config` = the `mcp-scope`
  document (`servers`/`overrides`/`disabled`, every field `.volatile()`),
  reads the resolved volatile references per operation, reconciles on the
  loader's `loader/volatile-update` event (no remount, so untouched servers
  keep their connection), and suppresses the schema-derived auto page with
  `settings.configure({ auto: false }, ctx.fiber)` so the custom
  `settings.section` page stays the entry's only editor. The browser half
  binds `ctx.configForms.get('mcp-scope')` instead of `ctx.settingsScope`.
  Existing `settings.yaml` sections are imported once by `SettingsForms` into
  the same-id profile entry, so configured servers and overrides survive the
  upgrade. The bridge also runs an activation-time reconcile: 0.1.7 applies an
  entry's Config by CREATING its fiber, so a boot, profile reload or HMR with
  servers already in the patch emits no `loader/volatile-update` — without that
  first pass the configured servers would stay unstarted until a later settings
  write. The M0 smoke now restarts the instance after configuring and re-asserts
  the tool listing with no write in between.

### Removed

- `npm run verify:low-generation` and `scripts/smoke/low-generation-fallback.mjs`
  (the low generation is no longer supported).
- The duplicate `WorkspaceOverridesAlias` type export (it aliased
  `WorkspaceOverrides`), and devDependencies left behind by the removed
  `dsh-settings-file` provider (`dsh-atomic-write`, `dsh-home-paths`,
  `dsh-http-proxy`, `dsh-llm`, `@modelcontextprotocol/node`).

## [0.1.1] - 2026-09-16

### Added

- **MCP tools now reach delegation/subagent children.** A child inherits its parent's
  cwd, so the workspace that enabled a server decides for it too — but a child's scope
  never chains through its parent's agent scope: the harness composes a child by joining
  it to the parent's PRESET *mount* (`dsh-subagent` `applyChildComposition` →
  `agent-presets.composeFrom` → `bindScopeParent(agentKey, standing.key)`), so a
  registration made through the parent's `agent.ctx` is invisible to it ("a child that
  joins no preset sees an empty tool registry"). Every live agent whose workspace
  resolves is now adopted — the boot scan also reads `agents.list()` so a child running
  through an HMR reload keeps its tools — and a child receives the same tools, the same
  `mcp:<server>` prompt section and the same resource operations as its parent.
- **The delegation's own narrowing is mirrored.** `dsh-tools` filters only INHERITED
  names through a scope's masks and keeps own-scope registrations visible on purpose (a
  `ptc` preset relies on that to expose MCP tools through `run_code`), so a child's
  injection would otherwise widen what its delegator asked for. The durable, model-hidden
  `subagent/descriptor` event — written into the CHILD's own log; only a `continuable`
  child carries a `toolFilter` — is folded from the child's own event window (a seeded
  fork's inherited prefix is skipped) into an admission predicate over public tool names
  (`src/delegation.ts`, the same `allow`/`deny` math `dsh-tools` `admits()` applies). A
  server whose names are all filtered out publishes neither tools nor context; a
  descriptor that cannot be folded (newer version, malformed payload, a missing
  inherited-event boundary, a generation without the read API) fails open with a
  warning, because the workspace's own explicit enablement stays the gate.
  **Scope of the mirror:** only a `continuable` child persists a filter (upstream
  writes `version/mode/provider/label` alone for one-shot children, and appends even
  that one at the child's first `agent/pre-step`, i.e. after adoption), so a
  `toolFilter` configured on a one-shot delegation is not observable to any plugin
  and stays unmirrored (an info line at adoption time) — a limitation of the
  upstream descriptor, not of this plugin. The deployment's shipped presets configure none.

### Changed

- The per-agent injection gate adopts every live agent whose session cwd canonicalizes
  to a registered workspace, delegation children included; the previous "children are
  preset-governed, never adopted" deviation is gone (`docs/design.md` §4,
  `docs/acceptance.md`, `docs/status.md`, `README.md`).

### Fixed

- **The runtime panel was blind again in the chamber desktop — every server read
  "状态未知" and the header's Refresh did nothing.** The shell mounts this UI into
  its OWN document: it injects no base global, its asset URLs are root-relative
  (`/plugins/…` behind `<base href="/">`) and this plugin's bundle is not served
  under the instance prefix either, so all three signals the 0.1.0 fix relied on
  (global, `location.pathname`, resource timeline) were empty there. The prefix
  resolved to nothing, the status/action/tools requests hit the shell's static
  layer, and it answered `404 {"error":"not_found"}` — so the store never got a
  snapshot and every card fell back to an unknown state. The client now reads the
  instance prefix from the shell's own `chamberBasePath` service, read through
  cordis's **non-throwing** accessor (`ctx.get(name)`: a bare property read of a
  service no fiber provided THROWS, so it would have taken the panel down in a
  plain `dsh web` deployment instead of fixing it) and validated as an instance
  proxy path with a plain token id. When nothing in the document names the
  instance it recovers the prefix from the shell's same-origin `GET
  /api/connections` projection — bounded (two probes per store, re-armed by an
  explicit refresh and by `connection/reset`, which also drops bases the previous
  connection generation proved dead), never for a cross-origin or origin-less
  document, and only after every candidate failed with a route-missing 404, so no
  request is ever delivered twice. The live shell answer always outranks a
  recovered prefix (a page showing instance B must never keep reading — or
  acting on — instance A). A plain `dsh web` deployment that serves the routes
  answers on its first candidate (one root-relative request); one that does not
  degrades through the same bounded probe.

## [0.1.0] - 2026-09-16

### Added

- **Workspace switching panel (browser half).** A card lists only the
  workspaces whose state differs from the default — under the default-OFF
  contract below that is the ENABLED set, and nothing stands in for it when there
  are none — and a **Manage workspaces (N on)** toggle reveals every row plus
  **All on / All off** (once more than one workspace exists). The block renders no
  default-off copy at all: the switches are the state. The toggle is local UI
  state and never writes the settings document, and a single-workspace dsh
  reaches its only row through it instead of having it hidden.
- **Per-server runtime refresh.** `GET /api/mcp-scope.status?server=NAME`
  projects a single server (an invalid name keeps the existing `400`
  `bad-request` envelope, an unknown name answers `ok:true` with an empty list,
  and omitting the parameter keeps the full view), and the browser store's
  `refresh({ server })` merges that one entry and rejects on failure without
  touching the snapshot. A failed full refresh now retains the last good views
  (stale-while-revalidate) instead of blanking the panel.

- **MCP tool rows under a `ptc` agent preset (client half).** The transcript
  lane discovered MCP names from `request/header` tools and `tool/call` names
  only. Under a `ptc` agent preset both carry just `run_code` — the model
  sees the MCP tools as programmatic bindings, and an MCP call is dispatched
  from inside the program — so the plugin's row was never registered and every
  MCP call rendered with the generic row. The window scan now also reads the
  inner names of `tool/ptc-dispatch-start` / `tool/ptc-dispatch` events, which
  is where those names actually appear. (The model context itself was never
  missing them: the session's system message carries all `mcp__…` bindings.)

- **Registered-tools notice in the conversation (one row per changed set).** A
  session now shows which MCP tools were registered without the user having to
  call one first — the collapsed row reads `MCP registered` with the shipped plug
  glyph, expanding it leads with ONE line of every source and its count and then
  gives each source its own disclosure (the names appear only once a source is
  opened). The row is DERIVED client-side (see
  the Changed entry below for the two sources it unions: the request's tool array
  and the names the rendered system prompt declares), so it reports what the
  request exposed, survives a reload and writes nothing into the session.
  `src/client/injection-row.tsx` rides the official seams the shipped lanes
  use — `ctx.uiConversation.events.register` (the seam the Chat lane's own
  `request-prompt` definition uses for the same event type) and the keyed
  `conversation.chat.node` seat — with one Context per header, so an unchanged
  set renders no row and a real change adds one line where it took effect. Both
  are optional and additive: a deployment without the conversation service
  keeps working and simply shows no row (a malformed payload renders nothing).

### Changed

- **The workspace block scales: a responsive grid, a name filter, a frozen
  order.** With a dozen workspaces the expanded block was a long stack whose bulk
  pair sat past the fold. The rows are now an `auto-fill / minmax(200px, 1fr)`
  grid (one column in a narrow panel, more as it widens); past five workspaces a
  filter narrows the list by name, says so when nothing matches, and scopes the
  bulk pair to what is shown (`All on (N shown)`) instead of silently touching
  every workspace on the machine; the row order is computed ONCE when the list
  opens (enabled first, the rest in host order) so a toggle never moves a row out
  from under the pointer. A row renders NO state word at all: the switch carries
  on/off by itself (a column of identical "On"/"Off" labels was noise), and the
  inline filter drops the official field fill — `bg-layer-1` read as a white slab
  against the card's `bg-layer-3`, so it takes a transparent fill with the same
  `border-l3` hairline the outline buttons use.
- **The workspace card's bulk pair leads the list.** `All on`/`All off` sat
  after the rows, so a long workspace list pushed them past the fold; they now sit
  directly under the manage control, and the manage control keeps the on-count
  while the list is open (`Hide workspaces (N on)`) — with a long list that is
  exactly when the count would otherwise disappear. What the per-workspace switch
  covers is unchanged: that workspace's existing and new sessions alike (the host
  applies the pair per agent, and a live flip pushes to the agents already
  running), which the switch now states without a sentence beside it.
- **The client layer moved to the v2 model: `@modelcontextprotocol/client@2.0.0`
  — the same dependency on every supported host generation.** The 1.x SDK is gone
  from the tree, and the code that existed only to compensate for it was DELETED
  rather than ported: hand-rolled `tools/list` pagination, its repeated-cursor
  and page caps, and the legacy `toolResult` normalization. `MAX_SYNC_TOOLS`
  (2000) stays — the client's `listMaxPages` bounds pages, not listed tools, and
  per-agent registration fan-out still needs a total cap (SEC-05). The aggregated
  listing carries the server's configured `timeoutMs`, so an operator deadline
  still bounds a handshake-then-stall server instead of the SDK's 60 s default.
- **Two host generations, one package.** Peers are
  `^0.1.5-rc.2 || ^0.1.6-alpha.1`, and the definition builder is SELECTED at
  runtime: on 0.1.6+ the official `createMcpToolDefinition` adapter (canonical
  result validation plus durable image admission), on 0.1.5 a verbatim port of
  that same adapter — same projection strings and empty-value semantics, same
  `CallToolResult` validation, same image admission and `finalizeContent`
  hook, held to the adapter's exact output by a parity suite — so an older host
  behaves like the official plugin instead of failing to load. The adapter is read off a NAMESPACE
  import precisely because a STATIC import of the 0.1.6-only export is an ESM
  link-time error that takes the whole plugin tree (and the host) down.
  `@deepseek-ai/dsh-mcp-client` and `@deepseek-ai/dsh-mcp-resources` are
  OPTIONAL peers for the same reason: a host without the first still runs on the
  fallback, and one without the second simply gets no shared resource tools.
- **Tool definitions are built by the official `createMcpToolDefinition`
  adapter wherever the host provides it.** On that path canonical result
  validation, `taskRequired` refusal and durable image admission are upstream
  behavior; the 0.1.5 fallback is a verbatim port of it rather than the
  historical placeholder projection (see `docs/design.md` §5(c)). A host
  that silently loses the adapter switches to the fallback ONCE, and the reason
  is logged. The listing is capability-gated (`getServerCapabilities()?.tools`)
  and aggregated by the client in one
  `listTools(undefined, { cacheMode: 'refresh', timeout })` call; calls go
  through `callTool({ name, arguments }, { signal, timeout, toolDefinition })`,
  and the generation is negotiated with `versionNegotiation: { mode: 'auto' }`.
- **Server instructions and MCP resources are published for the first time.**
  Every established connection contributes a literal `mcp:<serverName>`
  system-prompt section at the allocated `MCP_SERVERS` order (interpolation
  off; bounded by `MAX_INSTRUCTION_BYTES` = 32768 over the complete attributed
  value, and an oversized block fails that attempt) plus an `mcpResources`
  provider, so the service-owned `list_mcp_resources` /
  `list_mcp_resource_templates` / `read_mcp_resource` tools reach this
  plugin's servers. Both contributions are optional by construction: a
  composition that mounts neither degrades to no contribution. The prompt section
  is 0.1.6+ ONLY — 0.1.5 has no literal-section rendering (its renderer
  interpolates every section, so remote prose containing `{{...}}` could abort a
  turn or be substituted with a host variable), and that host never published one.
- **A failed attempt no longer has to prove a close event it never owed.**
  Only an ATTACHED generation (the client actually bound its transport) holds
  the 5 s close barrier; an unattached failure closes through its transport and
  retries on the normal budget. Previously a plain "command not found" burned
  the barrier and stopped reconnection for good with `failed generation did not
  close within 5000ms`.


- **MCP is now OFF by default in every session.** Enablement used to be
  default-ON: every workspace had every configured server until it was switched
  off there. The contract is inverted — `overrides[workspaceId][serverName]`
  now records an explicit ENABLE (presence = on, absence = off) — so a new
  server, a new workspace and a fresh session register no tools until the user
  turns the pair on. The global switch stays a hard kill
  (`disabled[serverName]`, unoverridable by any workspace enable), the per-card
  bulk actions stay one mutation for all workspaces, and the browser half
  follows: the collapsed card lists the ENABLED workspaces (and nothing at all
  when there are none), the manage toggle is **Manage
  workspaces (N on)**, and the OFF switches inside the list are the only
  statement of the default — the note line and the collapsed summary sentence
  this entry originally described were removed later in the same release (see
  **Removed**).
- **BREAKING: a pre-0.1.0 document's records change meaning — deliberately,
  with no migration.** Under the released contract `overrides[w][s] = true`
  meant "off in w"; it now means "on in w", and absence (previously on) is the
  new off. Compatibility is explicitly NOT preserved: the maintainer accepts the
  one-time inversion, so no marker, decoder migration or one-time write ships.
  Consequence for anyone upgrading: pairs that were explicitly switched OFF in
  v0.0.1–v0.0.3 are now ENABLED, and everything else goes off — re-check every
  workspace switch after upgrading. A document with no `overrides` rows, or an
  empty one, needs nothing (everything simply starts off).
- **The injected-tools notice is now a registered-tools row above the system
  prompt.** The conversation-lane notice reported "tools in context" from the
  request header alone, so it said nothing under a `ptc` agent preset (whose
  header carries only `run_code`) and rendered as a standalone r12 pill that
  read as a foreign element next to the system-prompt card. It now reports what
  the request REGISTERED, from both model-facing shapes the harness emits: the
  request tool array (`header.tools`) and the names the rendered system prompt
  declares (the generated SDK section a `ptc` presentation writes them into,
  read through the Chat lane's own `system-message` Context). Extraction uses
  the `mcp__` contract's own `[A-Za-z0-9_-]` alphabet — `-` included, since a
  server or tool name may carry one — and treats the two sources as a set. Only
  DECLARATION positions in the prompt count (the TypeScript `name:` member and
  the Python `async def name(` / `# tools["name"](…)` forms), so a tool
  description that mentions a name is not read as a registration, and a name is
  reported only when a CONFIGURED server owns it. The
  row itself follows the shipped conversation rows rule for rule: one 24px
  disclosure line with the plugin's plug glyph, a hover/open chevron swap, the
  13px secondary title, the server summary and the tool total, expanding by
  click or Enter/Space into the shipped 141px code-block scrollport, which
  lists each owning server's public `mcp__…` names (bounded per server by
  `INJECTION_NAME_LIMIT`, 256, with the remainder reported). Its change
  signature keys on the names, so a same-count tool swap is a real change. It
  is anchored a hair BEFORE the system-prompt card that opens the request's
  step — mirroring the official `requestPromptAnchor` rule for rule, its four
  guards included, so a resumed window or a repeated step cannot send the row to
  the top of the window — so it reads as a
  header for the model-facing input that follows, and the previous
  `header.seq - 0.1` position survives only as the fallback for a window that
  resolves no step. The row's node carries a session-level location on purpose:
  the Chat lane re-anchors any turn/step-located node sitting before the turn's
  opening human input onto that input (which would land it after the user
  message) and folds process-window members away in the compact view, while a
  location that is neither turn nor step short-circuits both rules. Still nothing is written into a session: the row is derived
  client-side, no shipped component is imported (the built client bundle still
  requires only react/react/jsx-runtime), and `verify-client-artifact` drives
  the collapsed row, the click expansion, the named tool list and the PTC
  prompt-only derivation in the packed bundle.

- **Verification hardening (release gates).** `verify:package` now builds
  explicitly before packing (some pack paths skip the `prepack` hook, which
  shipped whatever `lib/` happened to hold and made the determinism check
  compare a stale build against a fresh one), compares the WHOLE built tree
  across two builds instead of two bundles, fails on packed artifacts that have
  no current `src/` counterpart, and enforces package.json ↔ package-lock root
  version identity. `verify:workflows` now requires the refuse-republish step's
  real body (`gh release view` / `gh release delete` / `exit 1`), the
  dry-run skip on both release-mutation steps, a `# vX.Y.Z` comment on every
  SHA pin, and both step names for the gate-before-mutation ordering.
  `verify-client-artifact` drives the registered-tools notice lane in the packed
  bundle (definition, match rule, keyed view and a rendered row), so a dropped
  registration fails the release gate instead of passing silently.

- **The MCP tool row's expand chevron is now the shipped icon geometry.** The
  hover/open affordance was a private 24-unit stroke path whose ink weight did
  not match the official rows; it now inlines `IconChevronDownOutline14` from
  the pinned `ui-primitives` set byte-for-byte (a filled 14-unit path), so the
  row swaps in the same mark the shipped disclosure rows use. No test or packed
  artifact assertion referenced the old geometry (`verify-client-artifact` pins
  the plug path only), and the built bundle carries the new path unchanged.
- **The wireframe and `docs/design.md` are re-aligned.** The figure title now
  carries its version note (0.0.3 baseline; the 0.1.0 increments are not drawn),
  `docs/design.md` gains *Differences from the wireframe* — the seven decided
  figure-vs-code gaps, each resolved in the code's favour — and *The two lanes
  at a glance*, the tool-row and registered-tools-notice anatomy with the rules the
  lane derives. The glyph comment no longer claims the shipped set is authored
  on a 24-unit canvas (its marks are mostly 14/16-unit filled paths) or that the
  chevron already followed the shipped rows.
- **The section header no longer carries a global refresh button.** The runtime
  snapshot already re-reads once per settings-document revision, polls every 5 s
  while the panel is visible, and each card refreshes its own server; a failed
  full refresh surfaces the stale banner, whose Retry is now the only
  whole-table manual refresh. The wireframe keeps drawing the baseline button
  and `docs/design.md` records the removal as a deliberate gap. The acceptance
  suite pins the new header contract (Add/Cancel only), the per-card refresh and
  the banner's single full refresh.
- **The settings sidebar shows the plugin's own plug mark.** The settings shell
  picks a section's nav glyph from a hardcoded map by id and falls back to its
  settings gear for ours — both supported generations do, and the
  `settings.section` registration carries no icon option — so the browser half
  paints the repo's plug glyph into its own nav row: the row is matched by the
  localized `nav` label and accepted only in the shell's own shape, the shell
  glyph's class rides along so sizing and colour stay shell-owned, and a
  re-render or a locale flip repaints. Anywhere the DOM shape differs the patch
  is a no-op and the shipped gear stays.
- **The card's four actions are one capsule again — one frame, and only the
  destructive one is red.** Edit, Remove, Disconnect and Test share the official
  `.sm` outline recipe (h28 / r14 / `0 10px` / 12-18, transparent fill, the
  neutral 0.5px hairline frame, one hover tint); the destructive action differs
  by its LABEL colour alone (`state-error-primary`), so the group reads as one
  control group instead of mixed border weights. The plain danger treatment
  inside the confirm dialog and the staged form is unchanged.

### Removed

- **The card's default-off copy, in both places it appeared.** The expanded
  workspace list ended with a note line (`server.defaultOff`: "Off by default —
  only the workspaces enabled below get the tools…"), and a collapsed card with
  nothing enabled substituted a summary sentence (`row.allOffDefault`:
  "All N workspaces are off by default"). Both said what the OFF switches already
  show, so both are gone from the dictionaries and from the card: the collapsed
  state renders no rows and nothing in their place. The enable switch remains the
  default-off surface.
- The `@modelcontextprotocol/sdk` (1.x) client dependency (replaced by
  `@modelcontextprotocol/client@2.0.0`), and the `0.1.2` generation from the
  claimed support window: this line re-verifies `0.1.5-rc.2` and
  `0.1.6-alpha.1` only.

### Fixed

- **The card-local filter's hint text was hard to read.** Dropping the white
  field fill left the card's own surface showing through, and the official
  placeholder token (`label-dimmed`) is tuned for a WHITE field — the hint read
  as barely there. The inline filter's placeholder now takes the next token up
  (`label-secondary`) with a pinned `opacity: 1`, so the raised fill contrast
  does not cost legibility. Panel-level inputs keep the shipped field look.
- **A switch's hit box no longer spills into the next row.** The 4px slop that
  grew the target to 44×28 was centred in a 20px row, so two neighbouring rows'
  boxes overlapped by 6px — and because the absolutely positioned inputs paint in
  DOM order, the LOWER row won that band: the bottom ~2px of a switch toggled the
  row below, which is exactly what "the bounding box feels off" was. The row is
  now 28px (4+20+4), so the target stays inside its own row; the label stretches to
  the same band (no dead strip beside a live switch), and the keyboard ring draws
  the hit box itself (`outline-offset: 4px` instead of 2px).
- **A workspace switch no longer dims the whole card.** Flipping one workspace
  made every row inert for the duration of the write (the controller judges a
  save against the document it read, so overlapping writes would report a
  spurious conflict) — and inert means `opacity: .5` on every switch plus the
  card's buttons, so each toggle blinked the card. Row toggles are now QUEUED
  behind one another instead: every row stays interactive, a click during a write
  lands right after it, and only the row whose write is running carries
  `data-pending` / `aria-busy`.
- **The workspace card's filter can no longer strand its own query, and the
  dead copy this work left behind is gone.** A query narrowed the list even after
  the filter input disappeared (deleting workspaces down past the five-workspace
  threshold), leaving rows — and the bulk pair's scope — unreachable behind a
  control that was no longer on screen; the query is dropped with the input.
  `row.on`, `row.off` (the switch is the only state carrier now) and
  `state.clearing` were dead labels, and the notice payload's `total` was dead
  state: all four are removed rather than left for the contract to pin.
- **`retires the retained error once a generation is established` is no longer
  load-sensitive.** The test bound the handshake at 100ms while also requiring a
  real `node` spawn + initialize + sync on its second attempt; on a busy machine
  that attempt timed out too, the reconnect budget ran out and the test failed 2
  runs in 3. The bound now covers a real spawn (only the test changed).
- **A workspace row's switch was a 36×20 target and its state word swallowed
  clicks.** The native checkbox fills its box, so the box WAS the hit area, and
  "Off"/"On" sat beside the label as an inert sibling that looked clickable but
  was not — aiming at the row's right edge landed on the dead half. The box now
  carries a 4px slop (with a cancelling negative margin, so nothing moves) for a
  44×28 target, and the state word lives INSIDE the label (\`aria-hidden\`, since
  \`role="switch"\` + \`checked\` already carry it) so the whole text run toggles — and the word was then retired
  outright (see above): the switch is the state carrier.
- **Giving up now retracts the published instructions, not just the tools.** The
  reconnect budget's give-up pushed an empty tool list while the live
  `mcp:<serverName>` section kept returning the last connected generation's
  `initialize` instructions — the model was told to use `mcp__<server>__*`
  names that no longer existed. The field is cleared on give-up and on
  unregister, matching the official supervisor.
- **A generation that disposal superseded mid-connect is now closed.** If
  `dispose()` ran while the transport was still being built, the close was
  confirmed against an unattached client and the attempt that landed afterwards
  attached and returned without closing, leaving a live server process behind.
  The post-connect ownership check closes it (official discipline) and reports if
  the close cannot be confirmed.
- **Lockfile and manifest can no longer drift silently.** `verify:package` now
  compares the lock's root `dependencies`/`devDependencies`/peer surface
  against `package.json`, and refuses a lock whose entries carry a `resolved`
  URL without an `integrity` pin.


- **The injected-tools notice poisoned the session log.** The applier appended a
  private `mcp-scope/injected` / `mcp-scope/injected-updated` session event
  through `agent.session.append`. A third-party event is required-on-read: the
  envelope's `ignorable?: true` marker is the only way a reader may skip a type
  it does not know, and this generation has no write path that can set it
  (`Session.append` composes `type`/`seq`/`time`/`data` plus surface metadata
  only, and `KNOWN_SESSION_EVENT_TYPES` is generated from the harness's own
  `SessionEventMap`, so out-of-repo types are never in it). `validateStoredEvents`
  therefore refused the whole stored session — for every reader, the harness that
  wrote the event included, so affected sessions could not be opened at all. The
  applier is now a pure tool-scope writer (`tests/host/agents.spec.ts` asserts
  that every push, reconcile and revoke path appends nothing) and the notice is
  derived client-side from `request/header` events.
- **Workspace switches serialize per card.** Two quick toggles on different
  workspaces of the same server could report a bogus `conflict`: each save is
  judged by comparing the landed document against the expectation built from the
  revision it read, so the second one no longer matched. Every workspace row is
  now inert while one toggle is in flight (the clicked row included), and a
  regression test pins the disabled state of both rows.
- **Reconnect budget is no longer laundered by a successful connect.**
  `connectGeneration` reset the consecutive-failure counter on every connect, so
  a server that connected and immediately crashed was respawned forever at the
  initial delay: `maxAttempts` could never be reached, the tools were never
  unregistered and the card never left `connected`. Only a connection that stays
  up past the stability window (`maxDelayMs`) ends the outage now — upstream
  `dsh-mcp-client` pins that exact case ("a crash loop with briefly successful
  connects still exhausts the cap") — while the wire counter still reads 0 while
  connected. `tests/host/server.spec.ts` covers both directions.
- **Host-side failures can no longer take the process down or masquerade as
  connection failures.** The reconnect give-up continuation pushed the empty
  generation with no rejection handler, so a throwing applier path became an
  UNHANDLED rejection (Node exits 1). The applier push and the
  `agent/created`–adoption path are now contained with a logged error (a
  synchronous listener throw otherwise vetoes the agent's own publication), and a
  fire-and-forget mutation failure is logged instead of silently aborting the
  rest of a reconcile.
- **A queued credential restart starts the live definition.** The restart used
  the definition captured by the caller, so a settings edit racing a credential
  update could spawn the superseded command/URL until the reconcile behind it
  corrected it; the queued work now re-resolves the server from the live
  document.
- **Client devDependencies pinned exactly.** `dsh-client-ui-chat` and
  `dsh-client-ui-conversation` were the only devDeps with a caret range, against
  the repo's "one resolved generation" rule; both now pin `0.1.5-rc.2` like the
  rest of the dev tree.
- **Stale compiled artifacts can no longer ship, and the pack gate now notices.**
  `lib/` is the whole publish surface (`files: ["lib"]`) while every emitter only
  ADDS files, so a deleted or renamed source kept shipping its last compiled
  copy — the removed `mcp-scope/injected` contract stayed in the tarball after
  its source was deleted. `scripts/build.mjs` now wipes `lib/` before emitting,
  and `verify:package` fails when a packed module or declaration has no current
  `src/` counterpart (packed entries: 43 → 42).
- **Release dry-run gate now actually gates.** `.github/workflows/release.yml`
  compared the typed boolean input `dry_run` against the string `'true'`, which
  is never equal, so a manual dispatch with `dry_run: true` still ran the
  stale-draft deletion and the GitHub Release step — a "dry" run could publish.
  Both guards now read `!inputs.dry_run`.
- **Import parser tolerance (client half).** `parseMcpSnippet`
  (`src/client/import.ts`) now reads what real config files produce instead of
  only whole, strict JSON documents: a bare `"mcp": { ... }` section or a bare
  map of named servers with the enclosing braces left behind (trailing
  separators and the parent map's closer included), `//` and block comments,
  trailing commas, fenced blocks and surrounding prose, a server map behind a
  wrapper key, the VS Code `servers` shape, a top-level array of servers, and
  scalar `command`/`args` entries. Parsing is still `JSON.parse`-only — pasted
  text is never evaluated — and the form keeps filling from the first server
  while reporting the others.
- **Import parser hardening pass.** Server discovery is now a bounded,
  iterative walk, so a deeply nested paste can no longer overflow the stack:
  `parseMcpSnippet` keeps its "returns a business failure, never throws"
  contract, with a defensive net as the last resort. Explicit maps
  (`mcpServers` / `servers` / `mcp`) are merged in discovery order and
  de-duplicated by name instead of only the first map being read; a map whose
  first entry is empty prefers a usable entry; quoted server names keep their
  spaces and colons; imported names are trimmed. Field coercion: `env` accepts
  an object map or a `{name,value}` list and serializes structural values (no
  more `[object Object]`), a string `args` splits like a command line, numeric
  `0`/`1`/`"0"` flags and numeric-string `timeout` values are read, and
  null-ish `command` tokens are skipped instead of voiding the list. The import
  dialog now tells "unreadable JSON" apart from "readable, but no server entry"
  and caps the "also found" list at 8 names with a `(+N more)` suffix. The
  pasted-text helpers got the same pass: a quoted Windows command keeps its
  backslashes (`"C:\Program Files\node.exe"`), and an unquoted `.env`
  ` # comment` tail is dropped while a quoted value keeps its `#`.
- **Independent audit round (import parser).** A second, adversarial pass on
  the frozen parser found and fixed: `fencedBody` was super-quadratic on a long
  run of fence marks (4000 backticks: 9.1 s → 1 ms, so the Settings panel can no
  longer freeze) and is now a linear line scan; candidates are tried until one
  RESOLVES a server, so a paste carrying an example snippet (or prose with a
  stray `{`) above the real config still imports the config, and a later named
  map beats an earlier flat object; `balancedRegions` skips an unbalanced
  opener instead of aborting the scan; a torn section (missing or leading
  comma) is read by a last-resort quoted-key reader while YAML/TOML stay
  rejected; `env` also takes `["KEY=value"]` lists, `headers` takes
  `["Name: value"]` strings, a flat entry keeps its `name`, an array-valued
  `mcpServers` behind a wrapper key keeps every named server, `timeoutMs`
  falls back to `timeout` when it is not numeric, a nested `args` entry no
  longer voids the list, wrapper depth 5+ is covered, and `parseMcpSnippet`
  returns `empty` instead of throwing on non-string input. Extraction
  strategies are skipped above 4 MB and the wrapper walks use a head index plus
  a node budget, bounding the work a paste can trigger.
- **Deployment base path (client half).** The runtime panel's three requests
  (`src/client/runtime.ts`) were built as root-relative paths. That is correct
  for a plain `dsh web` document, but the chamber desktop serves the UI from the
  app shell's own origin while the dsh server listens on a different port and is
  reachable only through the per-instance proxy prefix (`/api/i/<instanceId>`):
  the shell's static layer answered the root-relative request with
  `404 {"error":"not_found"}`, so the panel reported a failed refresh and every
  card showed an unknown state. The store now resolves that prefix (same-origin
  path only — absolute or unsafe values are refused), remembers the base that
  answered, and falls back to the root origin when a candidate is not mounted;
  a plain `dsh web` document is untouched (no prefix, one request). Only an
  origin-level 404 that carries no plugin wire envelope triggers the fallback,
  so a POST is never delivered twice and a business failure is never retried.
  Runtime failures now name the HTTP status in the diagnostic text.
- **A failing connection no longer reads as a bare "connecting…".** The MCP
  handshake ran on the SDK's silent 60 s default, and every retry erased the
  failure reason at its start, so a server that spawned (or accepted HTTP) but
  never answered `initialize` left the card saying only that word for minutes.
  The handshake — and the Test probe — is now bounded by that server's own
  `timeoutMs`, and the reason is retired only once a generation is actually
  established: a retrying card shows "connecting… / attempt N of M" together
  with the localized reason (timed out, connection failed, spawn failed, …),
  and the counter stays off a given-up card whose copy line already names the
  exhausted budget. Regression: `tests/host/server.spec.ts` drives a transport
  that never answers the handshake (bounded failure, reason kept into the next
  attempt, reason dropped once a later attempt connects);
  `tests/client/section-render.spec.tsx` pins the counter's phases.

## [0.0.3] - 2026-09-15

Runtime-visibility and configuration-completeness line. The original locked
scope cut server status, pause and on-demand connect (`docs/acceptance.md`
C3-C5); on request this line supersedes those cuts using the same framework
seams the shipped features already use - a sparse `disabled` map in the
settings document, per-server timeouts, and three JSON routes on the
Connection carrier. No new remote namespace, no new runtime dependency, no
chamber-side change: the routes ride the same `/api` surface the gateway
already proxies.

### Added

- **Global enable switch.** A sparse `disabled: { [serverName]: true }` map on
  the settings document turns one server off everywhere without deleting it: a
  disabled server is never supervised, its tools are revoked from every live
  agent, and re-enabling starts it fresh. The card header carries the switch
  and the draft form the same flag; because it is a flat sparse map, one toggle
  is ONE atomic path op (`set/unset ['disabled', name]`) that leaves the
  `servers` array and hand-written comments untouched.
- **Per-server timeout (`timeoutMs`).** Bounds 1000-600000 ms, applied to
  `tools/call` and one `tools/list` page; absent = the official 60 s default.
  Validated by the schema and the shared document validator.
- **Runtime status and manual connection control.** The host half now exposes
  `GET /api/mcp-scope.status`, `POST /api/mcp-scope.action` and
  `GET /api/mcp-scope.tools` through `ctx.connection.fetch.register` - the same
  carrier the official `/api/present.host` and `/api/session.export` features
  use - with the Host/Origin fence, browser authentication and the chamber
  gateway proxy applied unchanged. The supervisor reports a bounded snapshot
  (phase, attempts, next retry, timestamps, tool count, sanitized error); the
  response carries only a fixed host-generated code + message (spawn-failed,
  timeout, forbidden, protocol, gave-up, reconnect-disabled, generation-stuck,
  connection-failed) - the raw transport text stays in the host log, because
  remote bodies can echo a credential in an encoding an in-process substring
  pass cannot catch. The settings card shows the status dot/label, a localized
  failure line, Connect/Disconnect and Test; Test is a throwaway probe unless
  the server is already connected, in which case it reports the live generation
  read-only (no second process/connection).
- **Tool list on demand.** `GET /api/mcp-scope.tools?server=NAME` returns the
  synced tool identities (public + raw name, description) capped at 200 entries
  with per-field caps and no schema bodies. The card discloses them under a
  `Tools (N)` button; an unsynced server reports `not-connected` instead of an
  error.
- **Manual-stop latch.** Disconnect is a first-class state (`stopped`): it
  revokes the server's tools immediately and survives settings commits that do
  not change the definition; editing the definition or pressing Connect clears
  it. Reconnect-budget exhaustion surfaces as `failed` with the reason.
- **Configuration completeness.** The draft form gained an enable switch, the
  timeout field, an unsaved-changes guard on every dismissal path, clipboard
  paste for commands / `.env` / header lines, and a single-server JSON import
  (`mcpServers`, opencode and flat shapes; imported secret values land in the
  write-only inputs only). The section gained a name filter and the card
  all-on / all-off workspace switches, all batched into one revision-fenced
  mutation.

### Changed

- `docs/acceptance.md`: C3 (server-status visualization), C4 (on-demand
  connect/reconnect) and C5 (pause key) are superseded by this line and moved
  into an explicitly extended-scope section with their proofs.
- The card header layout now starts with the enable switch; the status row sits
  under the header and the bulk workspace switches sit with the rows.

### Fixed

- `overrideDoc` dropped the `disabled` map, so a per-workspace toggle (single
  or all-on/all-off) silently cleared every global off-switch and reported a
  false conflict. Regression tests cover the combination.
- Connect on a server whose reconnect budget was exhausted was a no-op while
  returning `connecting`; the handle is now disposed and restarted.
- A supervisor whose failed generation did not close within the 5 s bound
  reported `connecting` forever; it now reports `failed` with the
  `generation-stuck` code. `dispose()` also clears the armed retry timestamp,
  and a successful reconnect resets the consecutive-failure counter.
- `toolList` answered `200 {tools: []}` for a never-synced or down server
  instead of `409 not-connected`; the action route echoed the requested server
  name and accepted names outside the documented contract (2 KB reflection).
- `classifySaveError` treated any message containing "expected" as a conflict;
  `splitCommandLine` ate backslashes in unquoted Windows paths; an
  out-of-range timeout left Save dead with no message.
- The card's runtime error line localizes the host code; runtime actions report
  real pending labels and join the card's busy state; Test reports
  "Test OK - N tools"; the tool table refetches per sync generation and shows
  the true total.

### Evidence

- 250 unit/integration tests across 17 files; the supervisor snapshot/probe
  suite, the manager runtime-control suite and the route envelope suite are new.
- `npm run check` (typecheck x2, tests, build, `verify:package`) green; the
  artifact gate drives the built `lib/client.js` in jsdom and still asserts
  react-only bundle purity and determinism.
- Live smoke re-run 2026-09-15 on the current anchor (dsh 0.1.5-rc.2):
  `npm run test:smoke` (`M1` + `M0`) exit 0 with `dsh-chamber-mcp@0.0.3`
  installed through the anchor CLI; the M1 run captured the per-workspace
  model-facing tool list — **R3 PASS** (`mcp__fixture__*` on the enabled
  workspace's turn, none on the disabled one).
- Style conformance re-verified against the vendored pinned dsh theme: 368
  declared `--dsw-*`/`--dsh-*`/`--ds-*` names, 29 referenced by this
  stylesheet, 0 undeclared; S2–S7 and the class-map/CSS coverage gates green;
  the new 8 px status dot matches chamber's dot geometry.

## [0.0.2] - 2026-09-14

Upstream compatibility release. The plugin was migrated to the **dsh 0.1.5**
generation (npm `latest`) and audited end-to-end against it — host half and
browser half — with no API adaptation required beyond the client type surface;
the line then grew the 0.0.2 documentation/UX work, the MCP transcript lane, and
the verification hardening that followed two adversarial review rounds.

### Added

- **MCP calls get their own transcript row.** The browser half now owns how MCP
  tool calls render, through one keyed `tool.call.toolview` registration per
  discovered tool name: a plug mark, a `serverName · toolName` title with a
  `stdio` / `http` transport tag, and an expandable body with the raw arguments
  and the rendered result. Running and settled calls are deliberately different
  — running carries the sweep treatment, a primary title and `aria-busy`;
  settled drops the animation and shows its duration; a failure takes the error
  token on icon, title and summary; an interrupted call is marked as stopped.
  The name set is discovered from the staged session's own event window — every
  `request/header` (the model-facing tool array) **and** every `tool/call`
  (its own wire name). Both sources are load-bearing: the window is a bounded
  tail page of the session log while headers are emitted at loop boundaries
  rather than per turn, so a call can outlive its describing header and still be
  registered. The lane therefore needs **no host API**, adds **no runtime
  dependency** (both glyphs are inline SVG and the built bundle still requires
  only react/react/jsx-runtime), and degrades to the shipped generic row
  whenever a name is unregistered or past the 256-entry registration cap. Every colour is a `--dsw-*` alias token and every size
  mirrors the shipped row metrics. Evidence: `tests/client/tool-card.spec.tsx`
  and `tests/client/tool-register.spec.ts`, plus
  `scripts/verify-client-artifact.mjs` — run by `verify:package`, it drives the
  BUILT `lib/client.js` through the loader wrapper in jsdom and asserts the
  registrations, both state treatments and the click-to-expand interaction; that
  gate now also asserts client-bundle purity on the packed build. The live
  M0/M1 smoke re-run at HEAD against the scratch 0.1.2-rc.1 anchor (with freshly
  wiped scratch homes, see Fixed) confirms the boot graph still accepts the
  plugin — install `exit=0`, the profile gains `dsh-chamber-mcp`, its inventory
  row reads `enabled:true, fiberPhase:"active"` — and that the model-facing tool
  list carries `mcp__fixture__echo` / `mcp__fixture__env_report` in the enabled
  workspace while the disabled workspace's turn carries none.
- **Concurrency, hot-reload and hand-editing coverage.** New regression tests
  pin what was previously design-level only: several servers running at once
  (one supervisor each, a server joining while others are live, removal
  touching only the removed one) and two servers' tools coexisting in one
  workspace scope — including the same raw tool name — with per-(workspace,
  server) gating; plus the settings document's hand-editing contract (a
  hand-written document loads at boot, an external edit is published live, an
  edit that breaks the cross-field rules is not published and the last good
  document stays in effect). README gains a "Where the configuration lives"
  section: document path and YAML shape, credential refs vs values, and the
  hand-editing rules.

### Changed

- **Toolchain migrated to the dsh 0.1.5 line.** Every `@deepseek-ai/dsh-*`
  devDependency moves from `0.1.2-rc.1` to **`0.1.5-rc.2`** — deliberately the
  *resolved internal generation*, not the umbrella's own `0.1.5-rc.1`: a
  `dsh@0.1.5-rc.1` install resolves its internal caret ranges to `0.1.5-rc.2`
  (230 of 231 packages), and pinning the umbrella's literal version is
  internally inconsistent because upstream's own rc.1 peers pull rc.2
  artifacts. That set is now the compile-time API surface and the CI guard;
  rc.1 and rc.2 were both verified.
- **`--legacy-peer-deps` is gone.** With the whole `@deepseek-ai/*` devDep set
  on one generation the peer graph is self-consistent, so `npm install` and
  `npm ci` resolve unaided and CI dropped the flag. It had been needed first
  for the `dsh-client-runtime@0.1.1-rc.2` ↔ `dsh-agent` cross-line conflict and
  then for the rc.1-pin conflict above. The single-generation pin resolves
  both at the source.
- **Client half re-pointed at the 0.1.5 client contracts.** `ClientContext`
  (`dsh-client-runtime`) → `Context` from `@deepseek-ai/cordis`, which is the
  client context type upstream client plugins use; the local `FiberAwareContext`
  structural patch for `ctx.effect` is gone (cordis declares it). The workspace
  list type moves from `WorkspaceListState` to `WorkspaceSnapshot`
  (`@deepseek-ai/dsh-api-workspace-controller/client`), and `ctx.slots` is now
  merged from `@deepseek-ai/dsh-client-ui-renderer/client` — the package that
  owns the slot registry in 0.1.5. `WorkspaceView` structurally satisfies the
  narrow row type, so a cast went away with it.
- **Three off-train devDependencies dropped.** `dsh-client-runtime`,
  `dsh-client-schema-form` and `dsh-client-web-react` stopped publishing at
  `0.1.1-rc.2` / `0.1.0-rc.7` and never had a 0.1.2 or 0.1.5 release; only the
  first was still referenced (for types, now replaced). Removing them deleted
  101 packages from the lockfile — almost entirely the unused
  `dsh-client-web-react` markdown/katex/shiki tree. `dsh-http-proxy` (a new
  0.1.5 peer of `dsh-subprocess`, imported by its `lib/index.js` at load) and
  `dsh-api-workspace-controller` were added.
- **`dsh.client.inject` completed.** The browser half calls `ctx.slots` and
  `ctx.workspaces`, so `dsh-client-ui-renderer` and `dsh-api-workspace-controller`
  are now named there alongside the three existing edges. In 0.1.2 both
  services came from the client runtime and had no row of their own; in 0.1.5
  each has an explicit client package, and upstream's own convention (e.g.
  `dsh-client-locale` injecting the four packages whose services it uses) is to
  name them.
- **Client bundle externals re-derived from the 0.1.5 frozen platform table**
  (`PLATFORM_MODULES`). The previous list named four packages that are not
  platform modules in 0.1.5 and were never imported; the list now mirrors the
  table verbatim, so an accidental import of a non-platform module fails the
  build instead of producing a bundle the loader cannot resolve.
- **Peer window widened** to `^0.1.2-rc.1 || ^0.1.5-rc.1` for the eight
  `@deepseek-ai/dsh-*` peers. The previous `^0.1.2-rc.1` cannot match the
  0.1.5 line: semver's prerelease rule only lets a prerelease version satisfy a
  comparator with the *same* `major.minor.patch`, so `0.1.5-rc.2` failed it and
  pnpm printed "Issues with peer dependencies found" on every install. The
  range is purely declarative — dsh profiles install with
  `autoInstallPeers: false` and resolve plugin peers by NAME from the dsh
  install's module-fallback farm (`$DSH_HOME/profiles/node_modules/@deepseek-ai/*`),
  so nothing was broken by the old range; the install log now matches the
  documented support window.

- **Settings-page styling aligned with the dsh design system.** The MCP section
  no longer renders raw controls with inline styles and literal colours: it
  ships one token-only stylesheet (`src/client/styles.ts`, injected under the
  official `style[data-plugin-css]` convention) whose values mirror the pinned
  design system — `ui-primitives` Button/Tag/Pill/Switch geometry, the
  settings-panel card and editing-surface fills, the official field
  vocabulary — so the section reads as part of the panel in both themes
  (mapping table in `docs/design.md` §9).
- **Workflow actions are pinned to commit SHAs.** Every `uses:` in `ci.yml` and
  `release.yml` now names a 40-hex commit (`actions/checkout@v5.1.0`,
  `actions/setup-node@v5.0.0`, `actions/upload-artifact@v6.0.0`,
  `softprops/action-gh-release@v3.0.3`) instead of a moving major, and the
  temporary allowlist in `scripts/verify-workflow-action-pins.mjs` is empty —
  the condition that script documented ("replace it once SHA resolution is
  possible") is met. Pins are bumped by hand (Dependabot stays disabled).
- **Documentation consolidation.** The root `README.md` is restructured around
  the reader's path — install, use, what the model sees (injection semantics,
  tool naming, context-meter footprint), document format and hand-editing,
  uninstall, the official-client comparison, compatibility, security/trust
  model, troubleshooting and development — and `docs/README.md` becomes a
  linked index. Release and install examples are
  version-generic, `docs/RELEASE.md` gains a runnable pre-tag checklist and the
  list of version-bearing docs to update with a release, and
  `.github/workflows/release.yml` drops `--legacy-peer-deps`, so the release gate
  resolves exactly like CI.

### Fixed

- **`tools/list` pagination could spin forever.** A server repeating a
  `nextCursor` made the sync loop re-fetch the same page indefinitely, so the
  server never committed a tool generation. Every followed cursor is now
  recorded and a repeat rejects the sync as an invalid tool list (the previous
  generation stays registered), matching the guard the official
  `dsh-mcp-client` bridge added in the same upstream release.
- **A server could still stall the sync with unlimited FRESH cursors.** The
  duplicate-cursor guard does not bound pages that carry no tools while minting
  a new cursor each time: no name repeats and no tool accumulates, so neither
  the duplicate guard nor `MAX_SYNC_TOOLS` ever trips. One sync is now capped at
  `MAX_SYNC_PAGES` (= `MAX_SYNC_TOOLS`) `tools/list` requests. One page per tool
  is already pathological, so no legitimate server is restricted by this — the
  regression test without the cap exhausts the V8 heap.

- **The MCP row now follows the Settings font-size axis.** Its title, summary and
  duration read the shipped `--dsh-content-font-size-secondary` /
  `--dsh-content-font-delta` tokens (with the shipped defaults as fallbacks)
  exactly as the shipped tool rows do; the previous fixed `13px/24px` froze the
  row at the default size. The style-token whitelist test knows both tokens.
- **The live-smoke drivers were reusing their scratch homes.** `scripts/smoke/m0.mjs`
  and `m1.mjs` created their scratch `$DSH_HOME` but never wiped it, so a run
  inherited the previous run's profile: once the package rename and version bump
  moved the packed tarball, the stale profile dependency pointed at a file that
  no longer existed, the install phase failed with ENOENT — and the M0 driver,
  which only *logged* the exit status, carried on against the OLD installed
  package (so its "after install" evidence proved nothing). Both drivers now
  delete their scratch home and workspace dirs before booting, M0 fails the run
  on a non-zero install or a profile that did not gain the bundle, and both hand
  `dsh plugin add` a controlled environment (PATH, the DSH home contract and
  proxy/CA settings) instead of inheriting the invoking npm's config channel:
  the run that failed had inherited it, and a wiped scratch home is exactly the
  case where the profile's pnpm must fill its store from scratch. Every run
  since — through `npm run test:smoke`, the documented entry point — passes.
  The same class of failure survived in the *tarball*: the drivers packed only
  `if (!existsSync(TGZ))`, so a `.smoke/*.tgz` left by an earlier revision (same
  name, same version) was installed and the run reported green against old code.
  Both drivers now pack from the working tree on **every** run, install and boot
  through the **anchor CLI** (so the run is one generation — the chamber's, read
  at run time rather than assumed), assert the installed package version equals
  the working tree's, and record the anchor version, tarball path and installed
  artifact in the transcript.
- Credential pills, cards and the form no longer widen the settings column when
  a header name, credential ref or working directory is long: the pill shrinks
  and ellipsizes (with `title` fallbacks) and path-like copy wraps.
- Row-level validation now marks the offending input (error border +
  `aria-invalid`), not just the problem list under it.
- **The live-smoke driver works end to end again.** `scripts/smoke/m0.mjs`
  referenced an undeclared `PKG_NAME` (the M0 driver died at startup) and now
  derives name/version from `package.json`; `scripts/smoke/m1.mjs` recorded the
  plugin install as `exit=undefined` because it read `.status` off an
  `execFileSync` stdout string — it now uses `spawnSync`, records a real exit
  status, and fails the run when it is non-zero; the stdio fixture
  (`scripts/smoke/fixture/echo-server.mjs`) no longer hard-codes the authoring
  box's absolute SDK path, so `npm run test:smoke` is runnable outside that one
  checkout.
- `scripts/release-notes.mjs` tracks fenced code blocks, so a `## ` line inside a
  fence can no longer truncate the composed release body, and `--out` creates
  missing parent directories instead of failing with a raw ENOENT.

### Security

- Pagination is now bounded in both dimensions: a repeated cursor and an
  unbounded page count each fail the sync. A hostile MCP server could
  previously hold a supervisor in an endless `tools/list` request loop with
  either trick, driving unbounded network work and memory growth.

- **Smoke transcripts can no longer capture a dsh launch token.**
  `scripts/smoke/instance.mjs` masks `token=…` where child output is echoed or
  logged (`dsh web` prints a fresh per-process token on every boot, and that
  token authenticates the instance's whole Host API and WebSocket surface). The
  two values that had reached the repository are fully purged: the committed
  transcript is redacted, the 23 gitignored `.smoke/**/*.log` transcripts were
  scrubbed, and history was rewritten so no commit or object in this clone still
  contains them, and the rewritten history was force-pushed so the public remote
  serves the purged history — verified from a fresh clone.

### Compatibility

- Peer ranges stay `^0.1.2-rc.1 || ^0.1.5-rc.1`: the surface this plugin calls
  is byte-identical or additively changed across the two generations, and the
  migrated build was live-verified on **both** (the 0.1.5 line and the
  0.1.2-rc.1 anchor, which was the chamber's generation at recon and first
  release). CI guards the 0.1.5 set only.
- Verification for this release: `npm run check` PASS (typecheck, **185 tests /
  14 files**, build, package verification — 36 packed entries, consumer d.ts
  check, client-bundle purity, the jsdom artifact check of the shipped browser
  half, deterministic rebuild) plus a live smoke run that **packs from the
  working tree, installs and boots through the chamber anchor CLI** (`dsh
  0.1.5-rc.2` — the gateway moved to 0.3.0 during this line, so the anchor and
  the pinned generation now coincide) —
  per-workspace `mcp__<server>__*` injection captured from the model-facing tool
  list (R3 PASS), and the browser half fetched from `/plugins/`, evaluated under
  the frozen platform table, and driven through `apply()` against the real
  service contracts (dictionaries, settings scope, `settings.section`
  registration, both remote subscriptions all reached). Both checks were run
  again after the `dsh.client.inject` change, which alters the boot graph row.
- The live smoke itself is now trustworthy: the drivers wipe their scratch homes,
  pack from the working tree on every run, install and boot through one anchor
  generation, and fail the run if the install exits non-zero, the profile misses
  the bundle, or the installed version differs from `package.json` — and each
  transcript records the anchor version, tarball and installed artifact.

## [0.0.1] - 2026-09-06

First functional release of `dsh-chamber-mcp`, a standalone third-party dsh
plugin: MCP servers managed per workspace from the dsh Settings UI, with tools
injected into the tool scopes of enabled workspaces only.

### Added

- **Repo conventions** (aligned with dsh-chamber norms): workflow action-pin & release-structure
  verification (`npm run verify:workflows`), tag pushes run the same CI
  chain, serialized publication with a refuse-existing-release guard,
  dry-run dispatch mode, tgz `.sha256` sidecar, PR template, AGENTS.md,
  built-entry import probe in `verify:package`. Dependabot is disabled by
  maintainer choice.
- **Release mechanics**: tag-driven GitHub Release shipping the packed
  `dsh-chamber-mcp-<version>.tgz` as its asset, release notes composed from this
  changelog (`scripts/release-notes.mjs`); npm publishing temporarily disabled
  — `dsh plugin add <asset-url>` is the install path.
- **Package & installation**: one npm package (`dsh-chamber-mcp`) as a dsh
  bundle + dual-face plugin — `dsh plugin --profile web add dsh-chamber-mcp`
  (or `file:<tgz>`); single loader row `mcp-scope`; zh/en locales; MIT with
  upstream attribution.
- **Host half**: settings-namespace document (`mcp-scope`: `servers` +
  per-workspace `overrides`, default-on semantics, revision-fenced writes);
  per-server supervisors mirroring the official `dsh-mcp-client` contract
  (mcp__ naming with collision hash, generation-swap sync, `tools/list_changed`
  re-sync, scrubbed child env, backoff reconnect, 5 s close discipline);
  stdio and streamable-http transports; credential refs resolved per connect
  from the write-only credentials domain.
- **Per-workspace injection gate**: tools are registered per agent scope
  (never globally) for live agents whose session cwd belongs to an enabled
  workspace; new servers and workspaces default to on; delegation children
  (`origin: 'subagent'`) are excluded by design (preset-governed).
- **Browser half**: Settings "MCP 服务器 / MCP servers" section (nav order
  25): server cards with definition details and per-workspace on/off rows,
  staged add/edit forms with write-only secret rows, removal cascade for
  orphaned credentials and override rows, tri-state credential badges,
  workspace-list loading/error phases, role=alert/status outcome feedback.
- **Operational evidence**: hermetic unit/integration suite (real ToolRuntime +
  real dsh-scope contexts, real settings-file provider, real stdio MCP
  fixtures), CI workflows (Node 24 gate + package verification), live M0/M1
  smoke drivers incl. the remote-mux session activation that captures the
  assembled model tool list per workspace (R3 PASS).

### Changed

- Toolchain target moved to **Node ≥ 24** (engines, CI matrix, `.nvmrc`).
- Client entry inject surface aligned with the rc.1 runtime
  (`remote.credentials`); error classification is typed-code first; document
  writes are verified by read-back (a refused write is reported as a conflict,
  never as success).
- Host entry re-exports the public model types for typed consumers.

### Fixed

- Plugin teardown never stopped live supervisors (dispose deleted bookkeeping
  before stopping); teardown now stops and revokes everything.
- A restarted server's first sync could be absorbed by the old handle's
  idempotence key — dedupe now keys on (epoch, syncId).
- Reconcile performed a blanket re-registration on every settings change —
  now a diffed pass (no-op reconciles register nothing).
- Workspace membership was frozen at agent adoption — now re-derived per
  push/reconcile and on durable workspace-domain change events, so deleted
  workspaces/directories revoke promptly.
- A credential restart queued while the server was removed from the document
  could strand live tools — restarts judge presence live and revoke.
- Removing a server left orphaned per-workspace off-switch rows (re-add
  resurrected as off) — removal now prunes them.
- Refused saves could silently report success and orphan newly written
  secrets — landed-write verification + new-ref-only cleanup with a
  concurrent-writer guard.
- `__proto__`-style server names could break the off-switch semantics —
  reserved override keys are rejected everywhere.

### Security

- Header/env credential values containing CR/LF/NUL are rejected at the
  transport boundary (no header injection, no secret echo in logs); log sinks
  sanitize error text.
- HTTP header names and env-key elements are validated at schema, document
  and UI level (RFC 9110 field-name tokens).
- `tools/list` pagination is bounded (`MAX_SYNC_TOOLS = 2000`); a server
  exceeding the cap fails the sync while the previous generation stays.

<!--
Release notes are composed from the section of the released version, so each
release must add a dated section here before tagging (scripts/release-notes.mjs).
Once a public repository URL exists, append comparison links, e.g.:
[<next-version>]: https://github.com/<owner>/dsh-chamber-mcp/compare/v<previous>...v<next-version>
-->
