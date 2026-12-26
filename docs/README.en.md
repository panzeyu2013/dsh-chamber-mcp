# @dsh-chamber/mcp

[![CI](https://github.com/panzeyu2013/dsh-chamber-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/panzeyu2013/dsh-chamber-mcp/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/panzeyu2013/dsh-chamber-mcp?display_name=tag)](https://github.com/panzeyu2013/dsh-chamber-mcp/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](../LICENSE)

[简体中文](../README.md) ｜ **English**

> **MCP servers, per workspace, managed from the dsh Settings UI.**
> Declare a server once (stdio or Streamable HTTP), then use a switch to decide **which workspaces** may see its tools. By default: none of them.

A standalone third-party [dsh](https://github.com/deepseek-ai/deepseek-harness) plugin, installed as an ordinary `dsh plugin` — dsh-chamber neither seeds, bundles nor special-cases it.

## Why it exists

dsh ships `@deepseek-ai/dsh-mcp-client`, which **bridges** MCP into the model; this plugin no longer maintains a connection layer of its own. **Every configured server is mounted as an official `McpClientHost` instance** — one isolated seat child fiber per definition (isolating `tools`/`systemPrompt`/`mcpResources`/`credentials`/`mcpClientHost` and installing four capture-only façades). Connection, `${credential:…}` templates, reconnect backoff, generation swap, instructions and the resource provider, plus OAuth grant read/refresh/redaction, all belong to the mounted official instance. The plugin keeps the **per-workspace injection gate**, the settings UI, status/action routes, the OAuth *attempt* flow and the transcript lanes.

The dsh 0.4.0-alpha.1 Web profile still mounts the official `@deepseek-ai/dsh-mcp-manager` for host-wide servers.

- an official-manager server applies to the whole Host: once enabled, **every** session carries all of its MCP tools — context cost plus misfire risk;
- the official manager covers Settings edits, `${credential:…}` templates and status/restart/probe, but it has **no "workspace" dimension**;
- `dsh-workspace` is a project-grouping registry that registers no tools — **nothing upstream maps a workspace to a set of tools**.

This plugin supplies that missing piece: a **per-workspace injection gate** on top of the official bridge contract, plus its own **management surface** (server list / server detail / workspaces view in Settings). Both planes can coexist on one Host — global scope to the official manager, workspace granularity to this plugin. But **the same `serverName` must not be configured in both planes**: the official host reserves each name per application root, and this plugin maps a duplicate to the hard `failed{conflict}` error (read-only pre-check plus a mount-race code fallback) — not "two independent registrations".

## Core advantages

| Advantage | What it means |
| --- | --- |
| **Settings-native management** | Add, edit and remove servers in *Settings → MCP servers*, never touching `cordis.patch.yml`. UI writes commit into the **running** plugin and only cycle the affected servers — no instance restart |
| **Batch MCP import** | Scan eight user configurations, review commands, and choose workspace access. Future workspaces remain off. |
| **Per-workspace injection, off by default** | Individually added servers start with no workspaces enabled. Switching a workspace off revokes `mcp__<serverName>__*` from its tool list. |
| **Credential refs, not secrets** | The settings document stores `${credential:REF}` template strings only — the mounted official instance resolves them at connect time and never writes a value back; values live in the dsh credentials domain, are **write-only**, and never ride an API response or a log line |
| **An MCP-specific transcript row** | A call renders as an MCP row registered through the keyed `tool.call.toolview` slot: plug mark, `server · tool` title, transport tag, running/settled/failed/interrupted states, expandable arguments and result — not the shipped generic card |
| **Official connection layer** | Connection, `${credential:…}` templates, reconnect backoff, `tools/list_changed` generation swap, `instructions` prompt sections and the `mcpResources` provider are **executed by the mounted official `McpClientHost` instance**; this plugin only captures and replays them per agent — the naming/result/image contract is upstream code again |
| **On-demand tool loading** | Per server, `toolLoading: on-demand` keeps the tool list down to the loader `mcp__<serverName>__load_tools` and renders the catalog from the mounted client; a tool enters that agent's scope only after the model loads it (still gated by workspace enablement and the subagent `toolFilter`, and revocable) |
| **OAuth browser authorization** | An HTTP server can enable the official browser-authorization flow (OAuth O2): PKCE/DCR/callback are the official flow's, the grant lives in the credentials domain under the row's persisted key (legacy rows derive it from the server name), never shown in the UI, and the detail offers Authorize / Cancel authorization / Sign out, the five authorization-reason hints and a copyable authorization link. Available on this declared line only, and the browser must reach the host origin directly |
| **A clear split between UI and hand edits** | UI writes are live leaf-level YAML diffs (comments, anchors and formatting survive); a hand-edited patch row applies at the next boot, after the loader validates it |

## Quick start

### Plugin 0.4.0 · dsh 0.4.0-alpha.1 (local candidate)

Use Node.js `^24.22.3 || >=26.13.1`, pnpm and `dsh` on your PATH. Run these commands from the repository root and restart dsh. Existing `mcp-scope` switches remain keyed by workspace ID. Workspaces sharing a directory remain independent. Changing directories does not change membership.

```sh
npm ci
npm run pack:tgz
dsh plugin --profile web add "file:$PWD/.smoke/dsh-chamber-mcp-0.4.0.tgz"
```

### dsh 0.3.0-alpha.1 (previous release)

**v0.3.2 targets dsh 0.3.0-alpha.1**. Use Node.js `^24.22.3 || >=26.13.1`, pnpm and `dsh` on your PATH. For dsh 0.2.3-alpha.4 use [v0.2.9](https://github.com/panzeyu2013/dsh-chamber-mcp/releases/tag/v0.2.9).

Starting with v0.3.1 the package is `@dsh-chamber/mcp`. The GitHub Release asset keeps npm's flattened scoped-tarball filename pattern `dsh-chamber-mcp-<version>.tgz` (for v0.3.2: `dsh-chamber-mcp-0.3.2.tgz`); install it with the URL below:

```sh
dsh plugin --profile web add https://github.com/panzeyu2013/dsh-chamber-mcp/releases/download/v0.3.2/dsh-chamber-mcp-0.3.2.tgz
# Restart dsh after installation, then open Settings.
```

**Migrating from the old `dsh-chamber-mcp` package** (same profile already has it installed):

- Remove the old package, then install the v0.3.2 asset above: `dsh plugin --profile web remove dsh-chamber-mcp`. The configuration entry id remains `mcp-scope`.
- Edit the `id: mcp-scope` row in `$DSH_HOME/profiles/<profile>/cordis.patch.yml`: change `name: dsh-chamber-mcp` to the quoted `name: '@dsh-chamber/mcp'` (YAML requires quotes for a value starting with `@`), or delete the row's `name` key and keep only `id` and `config`.
- Restart dsh. Without this edit the loader skips the whole row as a name mismatch (the default `dsh web` output does not surface that diagnostic), so the existing `servers` / `overrides` do not take effect (Settings shows an empty document while the data stays in the file). Do not save through Settings before fixing the row: the empty document would be written while the old configuration remains in the file.

1. Open *Settings → MCP servers*. Choose **Import from Codex and other apps…** for a batch import or **Add server** to load a file, paste a configuration or fill in the form. Saving and testing runs the command or connects to the remote endpoint.
2. Open a server to review its status, scope and tools. Changes under **Workspaces** take effect immediately and can be undone. Turning off **Availability → Allow to run** stops the server and revokes its tools across workspaces while preserving its configuration.
3. The **Workspaces** tab answers the mirror question — which servers a workspace can use — and batches servers on or off. The detail also carries **Tools** (search and copy), **Configuration** (definition, credential references, copy JSON), live status / diagnostics, and a **Danger zone** removal that names the affected workspaces and credentials. The list supports name and state filters.

### Import existing configurations

| Configuration location | Where to start | Effect |
| --- | --- | --- |
| Host running dsh | MCP servers or Add server → **Import from Codex and other apps…** | By default enable the selected servers in **all currently registered workspaces**, including those with no sessions |
| Browser device | Add server → **Import JSON or TOML…** → **Choose a local file…** | Choose one entry, review the form and save. All workspaces start off |

**Host scan** reads Codex `${CODEX_HOME:-~/.codex}/config.toml` and Claude Code `${CLAUDE_CONFIG_DIR:-~}/.claude.json`. It also checks Kimi Code `${KIMI_CODE_HOME:-~/.kimi-code}/mcp.json`, ZCode `~/.zcode/cli/config.json`, Antigravity `~/.gemini/config/mcp_config.json`, Cursor `~/.cursor/mcp.json`, VS Code `Code/User/mcp.json` under the platform configuration directory, and OpenCode `${XDG_CONFIG_HOME:-~/.config}/opencode/opencode.jsonc` (falling back to `opencode.json` only if missing). Blank variables use the defaults. Relative paths resolve from the host working directory. Scanning reads no repository configuration, starts no servers and writes no settings. Review each command, arguments, working directory or endpoint in the preview. Claude Code project paths group entries and set the working directory of local commands. They never determine workspace scope.

Choose all current workspaces, a subset, or save only. The current workspace shortcut appears when the visible session maps to one workspace. Save only keeps the servers stopped until you allow them to run and choose workspaces. Entries matching a saved name and URL or command, arguments and working directory are collapsed, ignoring authentication, headers and environment.

Source-disabled and project entries start unchecked. Pick at most one entry per exact name. Existing servers are never overwritten. Local commands require an extra acknowledgement. A second scan before saving skips changed, missing or newly blocked entries and new name conflicts. The results list imported and skipped entries. With zero workspaces you can still choose whether to allow servers to run. Future workspaces stay off, and sessions outside all workspaces receive no tools.

**Local files** are parsed in the browser. Supported files include Codex TOML, Claude Code project settings, Kimi Code, ZCode, Antigravity, Cursor `mcpServers`, VS Code `servers` and OpenCode `mcp`. JSON comments are supported. The limits are 4 MiB and 256 selectable entries. Disabled entries stay disabled. The paste option still accepts snippets.

Neither host scans nor local files copy environment variables, headers, OAuth credentials or tool policies. Configure authentication separately and check commands, arguments and URLs for secrets.

## What one session receives

| Session | Gets MCP tools? |
| --- | --- |
| Workspace-root session, pair switched on | Yes — `mcp__<serverName>__<rawName>` |
| Server in on-demand mode | Only `mcp__<serverName>__load_tools` is in the tool list; a tool becomes visible in that agent's scope after the model loads it |
| Workspace-root session, pair switched off | No — the definitions are revoked from that agent's scope |
| Ordinary session with no workspace membership | No |
| Delegation / subagent child | Inherits the parent's workspace (a `continuable` child is narrowed by its `toolFilter`) |

- **The tools are ordinary tool schemas on the request**: they appear in the composer's context meter under **Tool definitions** (the meter renders only after the model has reported usage); a server publishing `instructions` additionally contributes a literal `### MCP server: <name>` prompt section.
- **Names are normalized**: `mcp__<serverName>__<rawName>` is trimmed to ≤ 64 chars of `[A-Za-z0-9_-]`; when normalization is lossy a 12-hex SHA-256 identity suffix is appended so two distinct MCP tools can never collapse into one name; `tools/call` sends the raw MCP name.
- **Listing is bounded**: the official `listMaxPages` (64) owns pagination; the plugin caps one server's captured EAGER generation at 2000 tools — over the cap it trims and flags `truncated` (the sync is not refused, the seam canary is exempt for that generation, and on-demand mode is not forced through the cap). Calls time out after 60 s by default and are aborted with the run's signal.
- **On-demand mode**: the catalog text is rendered by the mounted official instance; it may name tools a subagent's `toolFilter` excludes (the eager fan-out is filtered and `admit()` refuses the load, but the catalog is upstream-formatted). The tool-list route answers `mode: 'catalog'` with the offered count only — no definitions.

## Where the configuration lives

The configuration *is* the plugin's own Loader-entry Config — one row in the profile's user patch, `$DSH_HOME/profiles/<profile>/cordis.patch.yml`:

```yaml
- id: mcp-scope
  name: '@dsh-chamber/mcp'
  config:
    servers:                        # serverName is the identity
      - serverName: github
        transport: streamable-http  # or stdio: command/args/cwd/env
        url: https://mcp.example.com/x
        toolLoading: eager          # or on-demand (eager is the default)
        headers:
          Authorization: ${credential:GITHUB_TOKEN}   # a credential TEMPLATE; values live in the credentials domain
    overrides:                      # presence = that workspace is ON (default off)
      ws-2f1c:
        github: true
```

- **Server identity** is `serverName`; `overrides` values must be exactly `true`; cross-field uniqueness (duplicate servers / env keys / header names) is rejected by the editor before a write, while the schema owns shape and the naming contracts.
- **Connection/tool-loading fields:** a server row also carries `startupTimeoutMs`, `closeTimeoutMs`, `toolCallTimeoutMs` (legacy `timeoutMs` read-compat only) and `toolLoading: eager / on-demand`; an HTTP row carries an optional `oauth` block (`clientId`/`scope` optional, `credentialKey` persisted by the plugin inside this plugin's `mcp-client/mcp-scope-*` namespace (legacy rows derive it)). `reconnect` is import pass-through (the schema stores it and the mounted official host resolves it at connect; the editor does not expose it). `maxInstructionBytes`, `catalogDescriptionMaxLength`, `failOnStartupError` and `expandTemplates` are not schema-declared; schemastery passes unknown keys through and the normalizer preserves the known ones for hand-edited documents, but the editor import strips them with a warning — they are not import pass-through.
- **Credential values** live only in the credentials domain (default `$DSH_HOME/.credentials.yaml`); the settings document stores the `${credential:REF}` template string, which the mounted official instance resolves at connect and never persists the value of.
- A legacy `settings.yaml` `mcp-scope:` section is imported once by the loader at first boot (the file is renamed `settings.yaml.imported`) — that is the upstream loader's old-config migration, unrelated to this plugin's generation support.
- A hand edit that breaks the schema keeps the entry from activating at boot: the log names the error and the settings section reports unavailable (there is no in-place repair form).

## Compatibility

| | Version |
| --- | --- |
| Compile-time anchor / dev pin | dsh **0.4.0-alpha.1** (cordis **4.2.2-alpha.4**, `cordis-plugin-loader` **1.2.2-alpha.4**, schemastery **~3.20.2-alpha.4**) |
| Declared line (peer range) | `^0.4.0-alpha.1`; cordis `~4.2.2-alpha.4` (`dsh-mcp-client` is a required peer) |
| Live-verification anchor | that line only: `DSH_ANCHOR_CLI` / CI's `DSH_SMOKE_ANCHORS` must name a **0.4.0-alpha.1** CLI (one M0/M1 run per declared line) |

This checkout verifies one dsh line. M0 checks installation, settings and tool synchronization across a restart. M1 inspects requests to a local model fixture in two workspaces and fails on a missing request or incorrect tool visibility. See the [acceptance matrix](acceptance.md) for previous releases and the [changelog](../CHANGELOG.md) for version history.

## Development and tests

Use the Node.js version in `.nvmrc` and run `npm ci` first.

| Task | Command |
| --- | --- |
| Run the suite or one directory | `npm test` or `npm test -- tests/host` |
| List the check plan and expected test files | `npm run check -- --list` |
| Check workflows, types or coverage separately | `npm run check:static`, `npm run check:typecheck`, `npm run check:tests` |
| Run the full gate with phase and file timings | `npm run check -- --profile` |
| Run the live dsh smoke | Set `DSH_ANCHOR_CLI` as described in the [release guide](RELEASE.md#smoke--what-the-self-hosted-job-runs) and run `npm run test:smoke` |

Temporary files, the Node compile cache and intermediate coverage reports live in RAM and are removed on exit. Linux uses `/dev/shm` or another tmpfs specified by `DSH_TEST_RAM_DIR`. macOS uses a 256 MiB temporary APFS RAM disk (512 MiB for the separate generation check). Set `DSH_TEST_RAM_MIB` to resize it. If RAM storage is unavailable the command fails. Set `DSH_TEST_RAM=0` to select the system temp directory explicitly.

The job limit defaults to the smaller of 14 and the available CPU count. Set `DSH_TEST_JOBS` or override it with `--jobs 4`. The coverage summary is in `.coverage/coverage-summary.json` and profiles are under `.scratch/check-profiles/`. The full gate retains `lib/` and `.smoke/verify/dist/*.tgz`.

The GitHub Release asset is the install entry point (see the [release guide](RELEASE.md)). To build a local candidate from the repository root, `npm run pack:tgz` writes `.smoke/dsh-chamber-mcp-<version>.tgz`, installable with `dsh plugin --profile web add ./.smoke/dsh-chamber-mcp-<version>.tgz`.

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| No *MCP servers* section in Settings | The post-install client-module scan raced — restart the instance once |
| Section present but reports settings unavailable | The host half did not load (the `mcp-scope` row in the profile patch) or the connection is read-only; check the row, then restart the profile |
| A tool never appears | Check, in order: the session belongs to a **registered workspace**; the server is **on** for it; the server is connected and has listed tools (connection log line comes from the mounted official instance as `mcp-client(<server>):`; plugin-owned lines stay `mcp-scope(...)`) |
| A hand-edited patch had no effect | An invalid schema keeps the whole entry from activating (section unavailable + log names the error); edit through the UI, or fix the row |
| A server stopped working after a crash | The mounted official instance backs off 500 ms→30 s, 10 attempts per outage; after giving up, reload the plugin or restart the instance |
| A server shows "Name conflict" | The same `serverName` is also configured on the official manager plane: keep it in one plane. The plugin reports `failed{conflict}` and does not start |
| The authorization page does not open / the callback fails | The OAuth callback needs the browser to reach the host origin directly (HTTPS or loopback HTTP); a reverse proxy normally breaks it. Also check the composition mounts `authorization` + `webServer` — otherwise the action answers `oauth-unavailable` |
| Status stays on "Waiting for authorization" | Click Authorize and finish the browser flow; the grant-commit event refreshes the status, or Sign out and retry |
| "Cleanup pending" after a disconnect | The cleanup guard (not a configuration error): the previous connection could not confirm its close, or the teardown overran its snapshotted budget. Only a **Host process** restart recovers the former; the latter is released when the definition changed and every abandoned teardown confirmed quiescence. A plugin fiber reload does **not** clear the latch |
| Secret input looks empty after saving | By design: values are write-only. The badge shows *Configured* / *Not configured* / *Status unknown* |
| Switch the plugin off without uninstalling | Compose a patch over the profile (`dsh web --patch <file>`) that sets `disabled: true` under `- id: mcp-scope` |

## Uninstall

```sh
dsh plugin --profile web remove @dsh-chamber/mcp   # then restart the instance
```

Removing the package stops the servers and drops the settings section; the data remains in the profile patch row `- id: mcp-scope` (delete that row to remove it) and the related refs must be deleted from `$DSH_HOME/.credentials.yaml` by hand (values are write-only, so the UI cannot read them back). OAuth grants live in the same credentials domain (`mcp-client/` namespace) and must be deleted by hand too.

## Documentation

| Doc | Contents |
| --- | --- |
| [`../README.md`](../README.md) | The Chinese README (primary) |
| [`design.md`](design.md) | Architecture: host/browser halves, mounted-official-instance + per-workspace injection model, settings document, seat lifecycle, OAuth O2, wire vocabulary, behaviour-change ledger, UI layout reference |
| [`acceptance.md`](acceptance.md) | Requirement/cut matrix (R1–R4 / E1–E16 / C1–C6), known limitations and verification for 0.2.7–0.4.0 |
| [`RELEASE.md`](RELEASE.md) | Release & CI runbook |

## License

[MIT](../LICENSE). Adopted from the reference implementation `@deepseek-ai/dsh-mcp-client` (Copyright © 2026 DeepSeek, MIT) are the capture-façade/applier glue, the `mcp__` tool-naming contract and the OAuth credential-key / sign-out semantics; transport and sync/generation-swap are owned by the mounted official instance and are no longer mirrored here. See `LICENSE` for the attribution notice.

The host runtime (`dependencies`, emitted un-bundled by tsc) and the browser bundle both use `smol-toml` under BSD-3-Clause. See [LICENSE](../LICENSE) for the notice.
