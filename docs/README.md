# dsh-chamber-mcp — docs index

Design, status, decisions and process for this repository. Start with the root
[`README.md`](../README.md) (Chinese) for what the plugin is and how to install
and use it; [`README.en.md`](README.en.md) is the English mirror.

| Doc | Contents |
|---|---|
| [`README.en.md`](README.en.md) | English README: positioning, core advantages, quick start, configuration, compatibility, troubleshooting |
| [`design.md`](design.md) | Architecture: host/browser halves, the landed architecture A (mounted official `McpClientHost` instance + per-workspace injection, §5(g)), settings document, seat lifecycle, OAuth O2 data flow, the frozen wire vocabulary, the behaviour-change ledger, upstream contracts, deliberate deviations, the style seat and the UI layout reference (wireframe: [`mcp-desktop-layout.svg`](mcp-desktop-layout.svg)) |
| [`acceptance.md`](acceptance.md) | Requirement/cut matrix: the locked scope, the extended line (E1–E15, re-based on 0.1.0 by the default flip, on 0.2.6 by the architecture landing and on 0.2.7 by the official-plane ledger), the cut list, the shipped line's known limitations, and the 0.2.7/0.2.8 gate evidence |
| [`RELEASE.md`](RELEASE.md) | Release & CI runbook: pre-tag checklist, tag-driven publication, rollback |

These pages describe the repository itself. Audits, reconnaissance reports and
milestone captures from earlier lines are deliberately not kept here; they
remain in git history.
