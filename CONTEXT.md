# omp-rex

An OMP (`oh-my-pi >= 19.3.0`) extension integrating interactive sessions with the Rex terminal multiplexer via managed companion panes (`rex_pane`), interactive floating handoff, Agent Radar and visible `omp` pane workers, event-driven `/rex watch`, session-persisted pane state, workspace topology & auto-naming, and `omp >= 19.3.0` trust-rule management.

> Note: `omp >= 19.3.0` handles OSC 7577 Program Resume and OSC 7501 Program Status natively. `omp-rex` does not emit terminal escape sequences or read `OSC7577_TOKEN`.

## Language

**Companion Pane**:
A visible Rex terminal block (`role: "owned"`) spawned by the current OMP session via `rex_pane` (`spawn`, `handoff`, or `worker`), tracked in the **Pane Registry** with read, write, wait, and close permissions.
_Avoid_: Background job, child pane, sub-terminal

**Interactive Handoff**:
The blocking `rex_pane` `handoff` workflow that opens a focused floating **Companion Pane** for human interaction, waits via `rex wait --for --json` (abortable via `AbortSignal`), captures trailing output, auto-closes on exit `0` by default (keeping the pane open for inspection on non-zero exit or timeout), and refocuses `REX_BLOCK` on exit or close (leaving focus on the floating pane on timeout/abort).
_Avoid_: Interactive prompt, modal shell

**Agent Radar**:
The bounded, on-demand scanner (`scanAgents` and `formatAgentRadar` in `src/rex-agents.ts`) exposed through `rex_pane` `agents` and `/rex agents` that queries Rex OSC 7501 `program_status` across terminal blocks in the current session or entire server, ranks `blocked` and `error` agents first with `/rex focus` hints, and never steals Rex focus.
_Avoid_: Agent monitor, status poller, process scanner

**Pane Worker**:
A visible `omp` **Companion Pane** spawned via `rex_pane` `worker` (`buildOmpWorkerCommand` in `src/rex-agents.ts`) in `"interactive"` mode (stays open for follow-ups and OSC 7501 status waits) or `"print"` mode (`omp -p`, exits on completion), tracked in the **Pane Registry** with `workerMode` and observed over the **Pane Watcher**'s single session event stream.
_Avoid_: Subagent pane, background worker, headless agent

**Watched Pane**:
An existing sibling Rex terminal block (`role: "watched"`) attached by the user via `/rex watch`. Read- and wait-only by default (opt-in `--writable` for `send`), never closed by the agent or `/rex clean`.
_Avoid_: Monitored pane, attached block

**Pane Registry**:
The session-scoped state machine (`PaneRegistry` in `src/pane-registry.ts`) tracking **Companion Panes** and **Watched Panes**, enforcing the permission boundary, resolving targets (block ID, short suffix, unique label), buffering unread pane events, and persisting/reconciling snapshots via `omp-rex:panes` custom session entries.
_Avoid_: Pane store, global state

**Pane Watcher**:
The lazy event-stream supervisor (`PaneWatcher` in `src/pane-watcher.ts`) over `rex events -s <sessionId> --json` that runs only while live panes are tracked, updates the **Pane Registry**, emits UI notifications, and dispatches cooldown-throttled opt-in failure wakes.
_Avoid_: Poller, event loop

**Rex Client**:
The boundary client (`RexClient` in `src/rex.ts`) wrapping the `rex` CLI behind `RexProcessPort` (`exec` + streaming `spawnEvents`) for pane/block operations, waiting, focusing, renaming, session inspection, server status queries, session event streaming, trust-rule queries, drift detection, and atomic `omp-resume.lua` writes.
_Avoid_: Rex CLI wrapper, Rex helper

**Rex Trust Rule**:
A `resume.trust.omp` rule (`RexTrustRule` in `src/rex.ts`) in Rex's Lua configuration matching `omp >= 19.3.0`'s native `<abs-omp-path> --restore <session-jsonl>` OSC 7577 reports, launch flags, and (on Rex Server `>= 0.1.0-preview.27`) kept environment variables (`PI_CODING_AGENT_DIR`, `OMP_PROFILE`).
_Avoid_: Resume config, Lua snippet

**Rex Context**:
The paired-marker system-prompt block (`src/rex-context.ts`, `<!-- omp-rex:context --> ... <!-- /omp-rex:context -->`) injected on interactive turns with `REX_BLOCK`, session topology (session label, window count, capped untracked sibling summary), tracked pane summaries, and drained unread pane events.
_Avoid_: Prompt injection, pane metadata

**Rex Commands**:
The UI-only `/rex` slash-command surface (`src/rex-commands.ts`: `status`, `panes`, `agents`, `focus`, `watch`, `unwatch`, `clean`, `rule`) and argument completions.
_Avoid_: Debug command

**Flag Catalog**:
The single-source OMP CLI flag specification (`OMP_FLAG_SPECS` in `src/cli-flags.ts`) used to generate and drift-check `resume.trust.omp` and detect `--no-tools`.
_Avoid_: Arg parser, flag map

**Boundary Ports**:
Narrow effect interfaces isolating `rex` subprocess execution and NDJSON event streaming (`RexProcessPort`) so every module runs against in-memory adapters in tests without mocks.
_Avoid_: Mocks, fakes
