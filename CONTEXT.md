# omp-rex

An OMP (`oh-my-pi >= 19.3.0`) extension integrating interactive sessions with the Rex terminal multiplexer via managed companion panes (`rex_pane`), event-driven `/rex watch`, session-persisted pane state, enriched Rex context injection, and `omp >= 19.3.0` trust-rule management.

> Note: `omp >= 19.3.0` handles OSC 7577 Program Resume and OSC 7501 Program Status natively. `omp-rex` does not emit terminal escape sequences or read `OSC7577_TOKEN`.

## Language

**Companion Pane**:
A visible Rex terminal block (`role: "owned"`) spawned by the current OMP session via `rex_pane` (`spawn`), tracked in the **Pane Registry** with read, write, and close permissions.
_Avoid_: Background job, child pane, sub-terminal

**Watched Pane**:
An existing sibling Rex terminal block (`role: "watched"`) attached by the user via `/rex watch`. Read-only by default (opt-in `--writable`), never closed by the agent or `/rex clean`.
_Avoid_: Monitored pane, attached block

**Pane Registry**:
The session-scoped state machine (`PaneRegistry` in `src/pane-registry.ts`) tracking **Companion Panes** and **Watched Panes**, enforcing the permission boundary, resolving targets (block ID, short suffix, unique label), buffering unread pane events, and persisting/reconciling snapshots via `omp-rex:panes` custom session entries.
_Avoid_: Pane store, global state

**Pane Watcher**:
The lazy event-stream supervisor (`PaneWatcher` in `src/pane-watcher.ts`) over `rex events -s <sessionId> --json` that runs only while live panes are tracked, updates the **Pane Registry**, emits UI notifications, and dispatches cooldown-throttled opt-in failure wakes.
_Avoid_: Poller, event loop

**Rex Client**:
The boundary client (`RexClient` in `src/rex.ts`) wrapping the `rex` CLI behind `RexProcessPort` (`exec` + streaming `spawnEvents`) for pane/block operations, session event streaming, trust-rule queries, drift detection, and atomic `omp-resume.lua` writes.
_Avoid_: Rex CLI wrapper, Rex helper

**Rex Trust Rule**:
A `resume.trust.omp` rule (`RexTrustRule` in `src/rex.ts`) in Rex's Lua configuration matching `omp >= 19.3.0`'s native `<abs-omp-path> --restore <session-jsonl>` OSC 7577 reports and launch flags.
_Avoid_: Resume config, Lua snippet

**Rex Context**:
The paired-marker system-prompt block (`src/rex-context.ts`, `<!-- omp-rex:context --> ... <!-- /omp-rex:context -->`) injected on interactive turns with `REX_BLOCK`, session ID, tracked pane summary, and drained unread pane events.
_Avoid_: Prompt injection, pane metadata

**Rex Commands**:
The UI-only `/rex` slash-command surface (`src/rex-commands.ts`: `status`, `panes`, `watch`, `unwatch`, `clean`, `rule`) and argument completions.
_Avoid_: Debug command

**Flag Catalog**:
The single-source OMP CLI flag specification (`OMP_FLAG_SPECS` in `src/cli-flags.ts`) used to generate and drift-check `resume.trust.omp` and detect `--no-tools`.
_Avoid_: Arg parser, flag map

**Boundary Ports**:
Narrow effect interfaces isolating `rex` subprocess execution and NDJSON event streaming (`RexProcessPort`) so every module runs against in-memory adapters in tests without mocks.
_Avoid_: Mocks, fakes
