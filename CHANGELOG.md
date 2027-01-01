# Changelog

All notable changes to `omp-rex` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.5.0] - 2027-01-01

### Added
- Git worktree isolation for local `rex_pane worker` panes (`worktree: true | "<name>"`, optional `worktreeBase`) with spawn-failure rollback, `PaneEntry` persistence, tool-card badges, and user-only `/rex worktrees [ls | rm <name> [--force] | prune]` inspection overlay and protected cleanup (#22).
- Interactive `ctx.ui.custom()` overlays for `/rex agents` (navigate, blocked-only filter toggle, single-flight refresh, inline peek, focus) and `/rex layout` (preset browser with live ASCII split-tree preview), with unmounted/headless text fallbacks (#21).
- `/rex layout save <name> [--force] [--description <text>]` to snapshot the current Rex window's tiled split tree and terminal working directories into `.omp/omp-rex.json` via symlink-safe atomic writes (#21).
- Live above-editor Rex pane widget (`setWidget("omp-rex:panes")`, `paneWidget: "auto" | "always" | "off"` default `"auto"`), `/rex widget [on|off|auto]`, and configurable `shortcuts.widget` (default `"ctrl+alt+w"`) (#20).
- Scrollable, refreshable inline peek overlay (`/rex peek [<target>] [--lines N]` via `ctx.ui.custom`, with headless fallback) for human-only pane inspection without stealing focus or advancing the agent's read cursor (#20).
- Three-state `closeOnExit` (`"on_success" | "always" | "never"`) on `rex_pane` (`spawn`, `wait`, `worker`, `handoff`) with backwards-compatible boolean support (#17).
- Streaming `onUpdate` wait progress reporting elapsed time, live OSC 7501 status or sanitized trailing output lines, and fan-in settled/failed counts (#17).
- Zero-dependency `renderCall` and `renderResult` tool cards for `rex_pane` and `rex_remote` with partial, collapsed, and expanded views (#17).
- Configurable OMP keyboard shortcuts (`shortcuts.focus` and `shortcuts.blocked`) inside Rex sessions, with `/rex status` reporting (#17).
- Cross-platform Rex Command Palette actions `omp_confirm_close` and `omp_quote_clipboard` in `omp.lua`, automatically checked by `/rex doctor` and installed by `/rex setup` (#17).
- Concise `rex_pane` usage and untrusted-output guidance in the injected Rex session context (#17).

### Changed
- Aligned contributor documentation, GitHub templates, and CI hygiene checks (`shellcheck`, `actionlint`, PR hygiene) (#18).
- Restructured `README.md` and moved detailed references into `docs/TOOLS.md`, `docs/LAYOUTS.md`, and `docs/REX-CONFIG.md` (#16).

## [0.4.0] - 2026-12-12

### Added
- Event-driven Ambient Agent Radar (`rex events --all --json` / `rex events -s <session> --json`) with automatic polling fallback (#15).
- Remote `--host` and `--session` support on `/rex watch`, `/rex panes`, and `/rex agents` (#14).
- Terminal introspection (`inspect`), password-prompt send guard (`allowHiddenInput`), screen/scrollback `reset`, and OSC 52 `clipboard` read on `rex_pane` (#13).
- OMP 19.5.1 CLI flags in the resume trust flag catalog.

## [0.3.0] - 2026-12-12

### Added
- OMP lifecycle bridges (subagent isolation, `/goal` auto-rename, non-blocking `before_subagent_spawn` blocked-pane note), opt-in Ambient Agent Radar, and guided `/rex doctor` & `/rex setup` (#12).
- Workspace layout actions (`zoom`, `resize`, `float`, `dock`, `move`, `swap`, `park`, `presets`) and `.omp/omp-rex.json` project presets with `/rex layout` (#11).
- Live terminal event handling (`pwd_changed`, `title_changed`, `progress_report`, `bell`, `desktop_notification`), OSC 7501 child status records in Agent Radar, and Rex client-platform awareness (#10).
- OMP 19.4.10 `--skill` flag in the CLI flag catalog.

## [0.2.0] - 2026-12-04

### Added
- Multi-host remote support (`rex_remote` tool: `hosts`, `open`, supervised `forward`, `cp`; remote `spawn`, `worker`, `agents`) and host-scoped pane registry (#9).
- Rex Command Palette Lua actions (`omp_agents`, `omp_launch`, `omp_send_tail`), `/rex lua`, interactive OMP pickers, live status bar, and collapsible wake cards (#8).
- Agent Radar (`/rex agents`, `rex_pane agents`), visible `omp` pane workers (`rex_pane worker`), `/rex focus`, and ready/fan-in waits.
- Interactive floating handoff (`rex_pane handoff`) and exit waits (#5).
- Managed companion panes (`rex_pane`), `/rex watch`, session-persisted pane state, and OMP `>= 19.3.0` native resume trust-rule management (#4).

## [0.1.3] - 2026-11-28

### Changed
- Stabilized initial `omp-rex` release, packaging, and CI/release automation (`v0.1.0`–`v0.1.3`).
