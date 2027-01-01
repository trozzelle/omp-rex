# omp-rex

An OMP (`oh-my-pi >= 19.3.0`) extension integrating interactive sessions with the Rex terminal multiplexer via managed companion panes (`rex_pane`) on the local session or any configured Rex host, workspace layout operations and `.omp/omp-rex.json` project presets, interactive floating handoff, Agent Radar (including OSC 7501 child records and opt-in Ambient Agent Radar) and visible `omp` pane workers, event-driven `/rex watch` with live terminal events (working directory, title, progress, bell, desktop notification), client-platform awareness (mobile-only default placement, detached-handoff guard), the `rex_remote` tool (Rex hosts, client open, supervised port forwards, and `rex cp`), OMP lifecycle bridges (subagent isolation, `/goal` auto-rename, non-blocking `before_subagent_spawn` blocked-pane note), session-persisted pane state, guided `/rex doctor` & `/rex setup`, and `omp >= 19.3.0` trust-rule management.

> Note: `omp >= 19.3.0` handles OSC 7577 Program Resume and OSC 7501 Program Status natively. `omp-rex` does not emit terminal escape sequences or read `OSC7577_TOKEN`.

## Language

**Companion Pane**:
A visible Rex terminal block (`role: "owned"`) spawned by the current OMP session via `rex_pane` (`spawn`, `handoff`, or `worker`; `spawn` and `worker` may target a **Rex Host**), tracked in the **Pane Registry** with read, write, wait, and close permissions.
_Avoid_: Background job, child pane, sub-terminal

**Interactive Handoff**:
The blocking `rex_pane` `handoff` workflow that opens a focused floating **Companion Pane** for human interaction, runs an exit wait through the same `runPaneWait` flow as `wait` and `worker` (`src/pane-wait.ts`, abortable via `AbortSignal`), captures trailing output unless `includeOutput: false`, auto-closes on exit `0` by default (`"on_success"`, keeping the pane open for inspection on non-zero exit or timeout; `closeOnExit: "always"` or `true` closes after any exit, `"never"` or `false` keeps it open), and refocuses `REX_BLOCK` on exit or close (leaving focus on the floating pane on timeout/abort). Before opening anything it asks Rex afresh (never from cache) which clients are attached to the session and fails fast with `no_interactive_client` when no interactive Rex app is attached, as nobody could see the pane; `allowDetached: true` skips that check and waits for a client to attach, and clients that cannot be determined fail open (**Client Awareness**).
_Avoid_: Interactive prompt, modal shell

**Agent Radar**:
The bounded, on-demand scanner (`scanAgents` and `formatAgentRadar` in `src/rex-agents.ts`) exposed through `rex_pane` `agents` and `/rex agents` that queries Rex OSC 7501 `program_status` across terminal blocks in the current session or entire server, ranks `blocked` and `error` agents first with `/rex focus` hints, and never steals Rex focus. Programs may also report OSC 7501 child records (those with an `id`, such as sub-agents of one pane): the scan lists them under their pane in server order, returns them as `children` in the tool's `details.agents`, and when a pane has children but no root record marks it `rootless` and ranks it by its most urgent child.
_Avoid_: Agent monitor, status poller, process scanner

**Pane Worker**:
A visible `omp` **Companion Pane** spawned via `rex_pane` `worker` (`parseOmpWorkerOptions` and `buildOmpWorkerCommand` in `src/omp-worker.ts`) in `"interactive"` mode (stays open for follow-ups and **Status Waits**) or `"print"` mode (`omp -p`, exits on completion), tracked in the **Pane Registry** with `workerMode` and observed over the **Pane Watcher**'s single session event stream. The omp profile variables are passed with `--env` only on Rex `>= 0.1.0-preview.26`.
_Avoid_: Subagent pane, background worker, headless agent

**Watched Pane**:
An existing sibling Rex terminal block (`role: "watched"`) attached by the user via `/rex watch`. Read- and wait-only by default (opt-in `--writable` for `send`), never closed by the agent or `/rex clean`.
_Avoid_: Monitored pane, attached block

**Rex Host**:
A remote Rex server configured on the home server (`rex hosts`) and addressed by its label (or a server address) with `-S <host>` (`RexServerScope` and `isValidRexHost` in `src/rex.ts`: 1-128 characters, no whitespace or control characters, never starting with `-`). omp-rex lists and checks hosts but never adds, edits, or removes them.
_Avoid_: Remote machine, server alias

**Remote Pane**:
A **Companion Pane** or **Watched Pane** that runs on a **Rex Host**. Its **Pane Registry** entry carries `host` and `sessionId` (local panes carry neither, so their persisted shape never changes); every call about it (capture, send, wait, close, ports, program status, focus) is scoped with `-S <host>` and its own session, and it is persisted in `omp-rex:panes` with both. Block IDs are only unique within one Rex server, so panes are tracked by `(host, blockId)` and a remote pane never counts as the OMP pane itself or as a local block's tracked twin: sibling lists, the focus pickers, `/rex watch`, and sibling-topology pruning all ignore a remote pane that happens to share a local block's ID.
_Avoid_: Remote session, SSH pane

**Pane Registry**:
The session-scoped state machine (`PaneRegistry` in `src/pane-registry.ts`) tracking **Companion Panes** and **Watched Panes** (**Remote Panes** with their `host` and `sessionId`), keyed by `(host, blockId)` (`paneKey`; hosts compare without regard to case), so panes on different hosts that share a block ID never replace each other. Each entry may also be `parked` (runtime-only, never persisted: the pane was detached from its window layout by `rex_pane` `layout` `park` and is shown as `parked` until it is docked or floated again, and an exit clears it). Each entry also carries the live terminal state its pane reports: working directory (`cwd`), `title`, and active `progress`. It enforces the permission boundary, resolves targets (block ID, short suffix, unique label; without a host a block ID finds the local pane first, else the only pane with it, and a target that panes on several hosts answer to is ambiguous and names each host), buffers unread pane events, and persists/reconciles snapshots via `omp-rex:panes` custom session entries. A local reconcile (`reconcileFromPersisted`) restores only local panes and returns the persisted remote ones as `pendingRemote`; `reconcileRemoteGroup` then restores or prunes each `(host, sessionId)` against that host's own block listing. On session start the extension brings the local panes up while it reconciles the remote groups concurrently, so a slow host never holds them back, and it prunes only against a listing that really came back: a host that does not answer keeps every pane of its group, and a failed local listing keeps the persisted local panes. The **Pane Watcher** checks such kept panes against a listing the first time their stream opens (`markUnverified`), and until a group is resolved every snapshot still carries its persisted panes.
_Avoid_: Pane store, global state

**Pane Watcher**:
The lazy event-stream supervisor (`PaneWatcher` in `src/pane-watcher.ts`) over `rex events -s <sessionId> --json` (one stream for the local session, and one per `(host, sessionId)` of a **Remote Pane** through `rex -S <host> events ...`) that runs while live panes are tracked there or any block subscriber is active, updates the **Pane Registry**, emits UI notifications, and dispatches cooldown-throttled opt-in failure wakes. Block subscribers (`subscribeBlockEvents`) receive every parsed event for their block, a `stream_resumed` event whenever the stream reopens after a reconnect or session reset, and a synthetic `block_closed` for a block that vanished while the stream was down. `recordProbedStatus` applies a probed status exactly like a live one (registry update, toasts, wakes). Muted blocks, wake cooldowns, and block subscribers are keyed by `(host, blockId)` like the panes themselves. It also applies the live terminal events a pane reports: `pwd_changed` (the pane's working directory, normalized from `file://` URLs), `title_changed`, and `progress_report` update the registry and repaint the **Status Bar** only when the value really changed; `bell` becomes a debounced unread event, and `desktop_notification` becomes an unread event plus a rate-limited UI toast unless the pane's events are suppressed. Local `clients_changed` lifecycle events (a client attaching, detaching, connecting, or disconnecting) trigger `onClientsChanged` so **Client Awareness** refreshes; a remote stream's are ignored, as they describe another server's clients.
_Avoid_: Poller, event loop

**Layout Actions**:
The `rex_pane` `layout` action (`op`: `zoom`, `resize`, `float`, `dock`, `move`, `swap`, `park`, `presets`) over the Rex window layout API (`zoomBlock`, `resizePane`, `floatBlock`, `moveBlock`, `swapBlocks`, `detachBlock` in `src/rex.ts`). Targets are tracked panes or `self` and a two-block op needs both on the same Rex host and session. `park` detaches a tracked pane without closing it and marks it `parked` in the **Pane Registry**; `dock`, `move`, and `float` clear the mark. `presets` only lists **Project Presets**.
_Avoid_: Layout manager, window tiling

**Project Presets**:
Named multi-pane windows declared in `.omp/omp-rex.json` (`PROJECT_PRESETS_REL_PATH`; `parseProjectPresets`, `loadProjectPresets`, `snapshotWindowToLayoutPreset`, `saveProjectPreset`, `formatLayoutTreePreview`, and `launchLayoutPreset` in `src/rex-layout.ts`). The file is repository content and so untrusted: it is read only as a regular file of at most 256 KiB (never through a symlink at `.omp` or at the file), written atomically with `O_NOFOLLOW` only by the user via `/rex layout save <name> [--force]` (omitting running command `argv` and reserving `list` and `save`), strictly validated (`version: 1`, at most 32 presets, 16 panes, depth 8), and nothing in it runs until the user launches a preset with `/rex layout`, never from `rex_pane`. A launch creates the whole window in one `session.new_window` call, tracks every pane as a **Companion Pane** (`placement: "window"`), then runs each pane's `ready` check (listening port or output pattern, through the **Status Wait** primitives with the **Pane Watcher** muted for that pane) in parallel. A failed check is reported and leaves the pane open and tracked. Ending or switching the OMP session aborts a launch in flight: panes of a window Rex finishes creating after that are not tracked, and running ready checks end as `aborted`.
_Avoid_: Layout template, workspace file

**Status Wait**:
A `rex_pane` `wait` (or `spawn`/`worker` with `wait: true`) with `waitFor: "status"` (the default for interactive **Pane Workers**) that settles on a root OSC 7501 status of `done` or `error` (or `blocked` with `stopOnBlocked`), an exit, a close, a timeout, or `status_idle` once a working pane stays idle for 15 seconds. It subscribes to the **Pane Watcher** before probing `program_status` and the block's process (an exit the watcher reported before the subscription counts), re-probes both on `stream_resumed`, and mutes the watcher's status toasts for its pane while it runs (blocked toasts stay on unless `stopOnBlocked`).
_Avoid_: Status poll, completion check

**Ready Wait**:
A `rex_pane` `wait` (or `spawn`/`worker` with `wait: true`) with `waitFor: "port"` or `waitFor: "pattern"`, inferred when `port` or `pattern` is passed. A port wait settles with `port_ready` once the pane listens on the requested TCP port (any port when none is given), using Rex `ports` probes plus `ports_changed` events; a pattern wait settles with `pattern_matched` when a captured output line matches a JavaScript regex (at most 512 characters, case-sensitive unless `ignoreCase: true`), including a line printed just before the pane exits, and backs off its capture polling while output is unchanged. With `sinceLastRead`, only output after the **Read Cursor** can match, and a match moves the cursor past the matched line. Both fail fast on exit or close (probing the block's process at start and on `stream_resumed`, so an earlier exit is not missed) and never auto-close a pane. `port` and `pattern` are mutually exclusive and are validated before anything is spawned or waited on.
_Avoid_: Readiness probe, health check

**Fan-In Wait**:
A `rex_pane` `wait` with `targets` (1-16 distinct panes) instead of `target`, run by `runMultiPaneWait` in `src/pane-wait-fanin.ts` with one shared timeout and options. `returnWhen: "all"` (default) waits for every pane to settle or time out and reports each outcome; `returnWhen: "any"` returns once the first pane settles, aborts the other waits, reports every pane that already settled, and lists the rest. Every target is resolved and permission-checked up front, `closeOnExit: "on_success" | "always" | true` requires all of them to be owned (`"never"` / `false` is permitted on watched panes), output captures run at most six at a time, and eligible panes close in one `rex block close`.
_Avoid_: Batch wait, parallel wait

**Read Cursor**:
The in-memory per-pane marker (`PaneReadCursor` in `src/pane-output.ts`, held on the **Pane Registry** entry and never persisted) that lets `rex_pane` `read` with `sinceLastRead: true` return only output added since the last read. It advances on a plain `read`, on any `sinceLastRead: true` read (before pattern filtering, and past new lines cut by `lines`), on the output a `wait` returns, and past the matched line of a `sinceLastRead` pattern wait; a `read` with `pattern` and no `sinceLastRead` filters the full buffer and leaves it untouched. It is located by its trailing anchor lines, tolerating redrawn lines at the end; when it cannot be located unambiguously, reads report a reset and `sinceLastRead` waits treat the current output as read.
_Avoid_: Scroll offset, bookmark

**Terminal Introspection & Send Guard**:
Terminal state queries (`queryBlockInputMode`, `queryBlockModes`, `resetBlock`, `readBlockClipboard` in `src/rex.ts`) and safety helpers (`src/pane-introspection.ts`) exposed through `rex_pane` `inspect`, `reset`, `clipboard`, and `send`. `isPasswordPrompt` detects cooked-mode hidden input (`canonical && !echo`) without misclassifying raw-mode TUIs (`!canonical && !echo`); `send` blocks literal `text` on password prompts unless `allowHiddenInput: true` (always allowing `keys` and failing open when `input_mode` is unsupported) and surfaces `screen: "alternate"` as an advisory warning. `reset` requires write access (`canWrite`) and clears the pane's **Read Cursor** (`clearReadCursor`); `inspect` and `clipboard` work on any readable tracked pane.
_Avoid_: Blind send, screen scraper

**Rex Client**:
The boundary client (`RexClient` in `src/rex.ts`) wrapping the `rex` CLI behind `RexProcessPort` (`exec` + streaming `spawnEvents`) for pane/block operations, waiting, focusing, renaming, session inspection, server status and action queries, session event streaming, trust-rule queries, drift detection, and atomic `omp-resume.lua` writes. Block, session, event, and server calls take an optional `-S <host>` scope; the client also wraps `rex hosts` (list and check), `rex session new`, `rex cp`, `rex open` (an unsupported CLI is reported as `unsupported`), `rex forward ls` and `close`, and the streaming `rex forward open` and `new` processes (`spawnForward`).
_Avoid_: Rex CLI wrapper, Rex helper

**Managed Forward**:
A session-scoped port forward supervised by the `ForwardManager` (`createForwardManager` and `ManagedForward` in `src/rex-forwards.ts`): a `rex forward open` or `rex forward new` child process registered as `fwd-N` once it is listening (a printed URL, or the end of its startup or settle window), with the server-side forward IDs it created (one per `-L`/`-R` spec of a tunnel) and the session the server reports for them tracked best-effort, so a session-scoped close finds it however its session was named. An unexpected exit removes it and notifies the UI. It is closed by `close(id)` (its `fwd-N` ID or any of its server forward IDs), `closeAll()`, `rex_remote` `forward` `close`, `/rex forward close`, and `/rex clean`, and always on `session_shutdown` whatever `closeOwnedOnExit` says; it is never persisted.
_Avoid_: Background tunnel, port mapping

**Rex Remote**:
The `rex_remote` tool (`src/rex-remote-tool.ts`, registered alongside `rex_pane` when `REX_BLOCK` is set) with four actions: `hosts` (list and check **Rex Hosts**), `open` (open a URL or path on the Rex client with `rex open`, or start a **Managed Forward** of a tracked pane's listening port or of a host's `url` or `port`), `forward` (`start`, `list`, or `close` **Managed Forwards** and the server's own forwards), and `cp` (`rex cp` between this machine and a host). Host labels or addresses, paths, and all CLI output are validated or sanitized before they reach CLI arguments or the UI: a `url` must be an absolute `http:` or `https:` URL with a host and a `path` a file path rather than a URI, so no other scheme (`file:`, `smb:`, `vscode:`, `javascript:`) reaches the Rex client.
_Avoid_: Remote shell, SSH tool

**Rex Trust Rule**:
A `resume.trust.omp` rule (`RexTrustRule` in `src/rex.ts`) in Rex's Lua configuration matching `omp >= 19.3.0`'s native `<abs-omp-path> --restore <session-jsonl>` OSC 7577 reports, launch flags, and (on Rex Server `>= 0.1.0-preview.27`) kept environment variables (`PI_CODING_AGENT_DIR`, `OMP_PROFILE`). Config directory resolution (`resolveRexConfigDir`) honors an absolute `REX_CONFIG` path, then `$XDG_CONFIG_HOME/rex`, then `~/.config/rex`, and `writeRexLuaFileAtomic` refuses symlinked parent directories or files.
_Avoid_: Resume config, Lua snippet

**Command Palette Actions**:
The `omp_agents`, `omp_launch`, and `omp_send_tail` Rex Lua actions (`OMP_LUA_ACTION_NAMES` in `src/rex-lua.ts`) emitted alongside the **Rex Trust Rule** into `omp.lua` by `/rex lua` (`renderOmpLua`, `writeOmpLuaFile`). Pane-derived text is sanitized before display or paste, and `/rex status` reports whether Rex has them loaded (`queryServerActions`).
_Avoid_: Palette plugin, Lua helper

**Rex Context**:
The paired-marker system-prompt block (`src/rex-context.ts`, `<!-- omp-rex:context --> ... <!-- /omp-rex:context -->`) injected on interactive turns with `REX_BLOCK`, session topology (session label, window count, capped untracked sibling summary), tracked pane summaries, and drained unread pane events. When **Client Awareness** knows the session's clients it adds one `Attached Rex clients: ...` line after the header, sanitized and bounded like every other line.
_Avoid_: Prompt injection, pane metadata

**Rex Commands**:
The UI-only `/rex` slash-command surface (`src/rex-commands.ts`: `status`, `doctor`, `setup`, `panes`, `agents`, `focus`, `watch`, `unwatch`, `clean`, `rule`, `lua`, `hosts`, `open`, `forward`, `layout`) and argument completions (including tracked panes, the IDs of active **Managed Forwards**, and the names of **Project Presets**). `doctor` runs read-only health checks across Rex environment, server version, attached clients, config, Lua integration (`init.lua` or absolute `REX_CONFIG`), Command Palette actions, resume records, `rex config check --json`, `rex terminfo status --json`, and `.omp/omp-rex.json` (`src/rex-setup.ts`). `setup` (`--dry-run` / `--apply`, or interactive confirmations) writes `omp.lua`, wires or upgrades `require("omp")` in `init.lua` / `REX_CONFIG` (ignoring comments/strings and refusing symlinks), validates via `rex config check --json` before calling `rex config reload`, and installs `xterm-rex` terminfo when missing. `panes`, `agents`, and `watch` accept `--host <host> [--session <session>]` (`src/rex-remote-commands.ts`) to inspect remote sessions/agents and attach existing remote terminal blocks as **Remote Panes** without colliding with local block IDs (`panes --host` and `agents --host` work even outside `REX_BLOCK`). `layout` launches a preset (`/rex layout <name>`), lists them (`list`), or opens a picker when the name is omitted and the UI is available. `focus`, `focus --all`, `watch`, `unwatch`, and `open` open an OMP UI picker (`ctx.ui.select`) only when the target is omitted and the UI is available; explicit targets and headless calls behave as before. A pick names its pane by host and block ID together, and the `watch` picker offers blocks and watched panes of the selected local session or remote host. `open` forwards a tracked pane's first listening port as a **Managed Forward** on the pane's own host (any other target is a URL or path for the Rex client), `clean` closes the owned panes host by host plus every **Managed Forward**, and `focus` runs a **Remote Pane**'s focus on its host. `status` includes an `Attached clients:` line from a fresh client lookup when the session is known.
_Avoid_: Debug command

**Client Awareness**:
The per-session summary of the Rex clients attached to the local session (`createSessionClientCache`, `classifySessionClients`, and `SessionClientSummary` in `src/rex-clients.ts`, parsed from `rex client ls -s <session> --json`). Only *interactive apps* (`kind: "app"`, not `lost`) count: CLI and agent clients cannot show a pane to a person. The cache is cleared and refilled on every session reconcile, refreshed in the background when the **Pane Watcher** sees a client lifecycle event, served within a short TTL to default-placement decisions, and always re-queried by the `handoff` guard and `/rex status`. A session whose interactive apps are all iOS is *mobile-only*: `rex_pane` `spawn` and `worker` then open a `window` instead of the configured `defaultPlacement` when `placement` is omitted (an explicit `placement` and any remote `host` spawn are never changed). A session with no interactive app is *detached*, which the **Interactive Handoff** guard rejects unless `allowDetached: true`. The summary is shown in **Rex Context** and `/rex status`; a lookup that fails yields no summary, and every consumer then proceeds as if clients were unknown.
_Avoid_: Client list, device detection

**Status Bar**:
The live `omp-rex` indicator (`formatRexStatusBar` in `src/rex-ui.ts`) set through `ctx.ui.setStatus("omp-rex", ...)` and refreshed whenever the **Pane Registry**, **Pane Watcher**, or **Ambient Agent Radar** state changes. It is hidden outside Rex, when `statusBar` is `false`, when no panes are tracked and no ambient issues exist, and on shutdown. It reflects live terminal progress as well as program status: a pane reporting `progress_report` counts as busy (one determinate pane shows its percentage), an errored progress report counts as an error, and a paused one shows as paused.
_Avoid_: Footer, HUD

**Pane Widget**:
The live above-editor summary component (`renderRexPaneWidget` in `src/rex-ui.ts`) mounted through `ctx.ui.setWidget("omp-rex:panes", ..., { placement: "aboveEditor" })` and refreshed alongside the **Status Bar**. Controlled by `paneWidget: "auto" | "always" | "off"` (default `"auto"`, session-overridable via `/rex widget [on|off|auto]` and `shortcuts.widget`), it lists up to 5 tracked panes sorted by urgency (`blocked` → `error` → `working` → `idle`), surfaces ambient blocked/errored counts, and stays cleared outside Rex, in subagents, when `"off"`, when `"auto"` has no tracked panes or ambient issues, and on shutdown.
_Avoid_: Sidebar, split drawer

**Interactive Overlays**:
Zero-dependency `ctx.ui.custom(..., { overlay: true })` views in `src/rex-ui.ts` built on shared grapheme/cell-width clipping, surrogate-safe sanitization, Kitty/VT key normalization, and graceful unmounted-host (RPC/headless) fallbacks:
- **Inline Peek Overlay** (`/rex peek [<target>] [--lines N]`, `createPeekOverlay`): human-only scrollable pane output inspection with single-flight refresh (`r`) and explicit focus (`f`), never injecting into context or advancing the agent's **Read Cursor**.
- **Agent Radar Overlay** (`/rex agents`, `createAgentsOverlay`): selectable agent list with blocked-only filter toggle (`b`), single-flight rescan (`r`), inline peek (`p`), and focus (`Enter`/`f`), falling back to `formatAgentRadar` when unmounted.
- **Layout Browser Overlay** (`/rex layout`, `createLayoutOverlay` + `formatLayoutTreePreview` in `src/rex-layout.ts`): preset list paired with a live ASCII split-tree preview, falling back to the picker or `formatPresetsList` when unmounted.
- **Managed Worktrees Overlay** (`/rex worktrees`, `createWorktreesOverlay`): lists `omp-rex`-managed Git worktrees with active/dirty/unmerged protection status, active-pane focus (`Enter`/`f`), safe clean-only removal (`x`), and single-flight refresh (`r`), falling back to `formatManagedWorktreesList` when unmounted.
_Avoid_: Agent read, tail injection, third-party TUI widgets

**Managed Worker Worktrees**:
Isolated local Git worktrees created by `rex_pane worker` when `worktree: true | "<name>"` is set (`src/rex-worktrees.ts`, using an argv-only `GitProcessPort` boundary). Stored strictly under `<agentDir>/omp-rex/worktrees/<repoKey>/` with `omp-rex/<slug>` branches so the parent checkout stays free of untracked noise and `/.git/` ancestor path issues. Rolled back automatically if pane spawn fails, persisted on `PaneEntry.worktree`, and never deleted when a worker pane closes; user-only cleanup via `/rex worktrees [ls | rm <name> [--force] | prune]` protects active-pane, dirty, and unmerged worktrees by default and never touches worktrees outside the managed root.
_Avoid_: Auto-deleting worktrees, raw shell git commands

**Tool Cards & Wait Progress**:
Custom zero-dependency `renderCall` / `renderResult` renderers (`renderRexPaneCall`, `renderRexPaneResult`, `renderRexRemoteCall`, `renderRexRemoteResult` in `src/rex-ui.ts`) attached to `rex_pane` and `rex_remote`, paired with timer-driven streaming progress (`src/pane-wait-progress.ts`, delivered through `onUpdate`) that reports elapsed wait time, live OSC 7501 status or trailing output line for single-pane waits, and settled/total counts for **Fan-In Waits**.
_Avoid_: Progress spinner, raw JSON dump

**OMP Shortcuts**:
Configurable main-session OMP keyboard shortcuts (`shortcuts.focus` default `"ctrl+alt+r"`, `shortcuts.blocked` default `"ctrl+alt+b"`, `shortcuts.widget` default `"ctrl+alt+w"`, disableable via `false` or `"off"` in `src/config.ts`) registered via `pi.registerShortcut` only when `REX_BLOCK` is set and guarded against subagent contexts (`extensions/index.ts`).
_Avoid_: Global hotkeys, Rex bindings

**Ambient Agent Radar**:
The opt-in background monitor (`createAmbientRadar` in `src/rex-ambient-radar.ts`, configured via `ambientRadar: "off" | "session" | "server"` and `ambientRadarIntervalMs`) that streams live Rex events (`rex events -s <session> --json` for `"session"`, `rex events --all --json` for `"server"`) with a single baseline **Agent Radar** hydration (buffering live events arriving during hydration and retrying failed baseline scans with backoff), reacts immediately to root/child OSC 7501 status updates, refreshes labels/new blocks on `session_view_changed` and `block_created`, clears closed state on `block_closed` and `session_destroyed`, syncs in memory when panes are watched or unwatched, reconnects with exponential backoff, and falls back automatically to polling at `ambientRadarIntervalMs` if event streaming is unavailable. It surfaces other blocked or errored agents in the **Status Bar** and fires one deduplicated warning toast per newly blocked agent with a `/rex focus` hint.
_Avoid_: Always-on poller, background daemon

**OMP Lifecycle Bridges**:
Main-session extension hooks in `extensions/index.ts` guarded against subagent contexts (`ctx.agent?.kind === "sub"`): `goal_updated` syncs active `/goal` objectives into the Rex pane/session label as `goal: <objective>` (restoring the session name when the goal ends), and `before_subagent_spawn` returns a non-blocking `note` only when at least one tracked Rex pane is currently in OSC 7501 `blocked` state.
_Avoid_: Subagent interceptor, model override

**Wake Card**:
The collapsible OMP message (`renderPaneEventCard` in `src/rex-ui.ts`, registered for `omp-rex:pane-event`) that renders a failure wake from its structured `details` (pane label, role, reason, output tail) and expands to show the tail.
_Avoid_: Wake banner, alert toast

**Flag Catalog**:
The single-source OMP CLI flag specification (`OMP_FLAG_SPECS` in `src/cli-flags.ts`) used to generate and drift-check `resume.trust.omp` and detect `--no-tools`.
_Avoid_: Arg parser, flag map

**Boundary Ports**:
Narrow effect interfaces isolating `rex` subprocess execution and NDJSON event streaming (`RexProcessPort`) so every module runs against in-memory adapters in tests without mocks.
_Avoid_: Mocks, fakes
