# omp-rex

A Rex terminal multiplexer harness integration for [OMP (`oh-my-pi`)](https://github.com/can1357/oh-my-pi) v19.3.0+.

- **Managed companion panes (`rex_pane`):** Let the agent spawn, inspect, read (whole buffer, only new output, or regex-filtered), send input/keys to, wait on (exit, OSC 7501 status, a listening port, or an output pattern, for one pane or several at once), hand off interactive floating TUIs in, and close visible Rex splits, tabs, or floating panes instead of hidden background shells.
- **Agent Radar & visible `omp` workers (`rex_pane` `agents`/`worker`, `/rex agents`, `/rex focus`):** Scan live OSC 7501 program-status reports across the current session or entire Rex server to surface `blocked` and `error` agents without stealing focus, launch visible `omp` workers in interactive or print mode, and jump to any pane with `/rex focus <target>`.
- **Event-driven pane watching (`/rex watch`):** Attach existing sibling panes in your Rex session, stream live exit/process/status/port events over `rex events`, notify the UI immediately, inject unread events into the next turn, and optionally auto-wake the agent on failure (`--wake`).
- **Multi-host panes (`rex_pane` `host`, `session`):** Spawn companion panes and visible `omp` workers, scan agents, and then read, send to, wait on, and close panes on any Rex host configured on your home server (`rex hosts`). Remote panes are tracked and persisted per host and session, and watched over lazy per-session event streams like local ones.
- **Remote hosts, client open, forwards, and file copy (`rex_remote`):** A second tool with four actions: list and check configured Rex hosts (`hosts`), open a URL or file on your Rex client or forward a pane's listening port to a local URL (`open`), start, list, and close supervised TCP port forwards (`forward`), and copy files or directories to and from a host (`cp`). `/rex hosts`, `/rex open`, and `/rex forward` give you the same reach from the command line.
- **Managed port forwards:** Forwards started by the agent or `/rex open` are supervised processes tied to your OMP session: `/rex forward close` and `/rex clean` close them, and OMP shutdown always does (whatever `closeOwnedOnExit` says), so none is left running.
- **Live terminal events:** Panes report their working directory (`pwd_changed`), title (`title_changed`), progress (`progress_report`), bells, and desktop notifications over the same event stream. The registry tracks them, tracked-pane summaries show title and progress, the status bar shows busy or percentage progress, and bells and notifications reach the agent as unread events (notifications also raise a rate-limited UI toast).
- **Child agent status in Agent Radar:** OSC 7501 child records (sub-agents a program reports under its pane) are listed under their pane in `rex_pane` `agents` and `/rex agents`, and returned as `children` (with `rootless` for a pane that reports only children) in the tool's `details`.
- **Client-platform awareness:** omp-rex reads which Rex clients are attached to your session (`rex client ls`). When only iOS apps are attached, `rex_pane` `spawn` and `worker` open a `window` instead of a split when you do not pass `placement`; `handoff` refuses to open a floating pane nobody can see when no interactive Rex app is attached (pass `allowDetached: true` to wait for one anyway). The attached clients appear in the injected context and in `/rex status`.
- **Workspace & OMP lifecycle bridges:** Automatically renames your Rex pane (or optionally session) from OMP's session title or active `/goal` objective (`goal: <objective>`, restoring the session name when the goal ends), isolates subagent contexts (`ctx.agent.kind === "sub"`) from parent pane/UI side effects, adds a non-blocking note on `before_subagent_spawn` only when a tracked pane is `blocked`, injects compact session topology, and persists tracked panes across restarts (`omp-rex:panes`).
- **Interactive `/rex` pickers:** Run `/rex focus`, `/rex focus --all`, `/rex watch`, `/rex unwatch`, or `/rex open` without a target in the OMP UI to choose a pane from a list (tracked panes, sibling terminals, or agents across all Rex sessions; `/rex open` lists tracked panes, those with listening ports first).
- **Workspace layout & project presets (`rex_pane` `layout`, `/rex layout`):** Zoom, resize, float, dock, move, swap, and park panes in the Rex layout, and launch a whole multi-pane window (with optional port or output ready checks) from `.omp/omp-rex.json`.
- **Live status bar, opt-in Ambient Agent Radar, and wake cards:** A compact `rex: N panes · …` indicator in OMP's status line shows tracked pane counts and flags blocked, errored, or working panes (`statusBar`); opt-in `ambientRadar` (`"session"` or `"server"`) watches untracked panes for `blocked`/`error` agents in the status bar with one deduplicated toast per newly blocked agent; opt-in failure wakes render as collapsible cards that expand to show the pane's output tail.
- **Guided diagnostics & setup (`/rex doctor`, `/rex setup`, `/rex lua`):** `/rex doctor` checks your Rex server, config syntax, terminfo, Lua rule, Command Palette actions, resume records, and `.omp/omp-rex.json`; `/rex setup` interactively (or via `--dry-run` / `--apply`) writes `~/.config/rex/omp.lua`, wires `require("omp")` into `~/.config/rex/init.lua`, validates and reloads Rex config, and runs `rex terminfo setup` when needed.
- **`omp >= 19.3.0` trust rule helper (`/rex rule`, `/rex lua` & `/rex status`):** Generates and drift-checks a `resume.trust.omp` rule matching `omp`'s native OSC 7577 Program Resume reports (`<abs-omp-path> --restore <session.jsonl>`), with automatic Rex Server `>= 0.1.0-preview.27` `env` keep-rule detection.

Requires OMP v19.3.0+ (which handles OSC 7577 Program Resume and OSC 7501 Program Status natively) and Rex Server `0.1.0-preview.25` or newer. Outside Rex (`REX_BLOCK` unset), `rex_pane` and `rex_remote` are not registered and the extension stays inert. Opening a URL or file on the Rex client (`rex open`) needs Rex CLI `0.1.0-preview.27` or newer; older CLIs get an upgrade message, and forwarding a pane port still works. The `rex_remote` `url` accepts absolute `http:` and `https:` URLs only (use `path` for a file), and `host` accepts a configured host label (from `rex_remote` `hosts`) or a server address.

## Install

From the `trozzelle/omp-plugins` marketplace:

```bash
omp plugin marketplace add trozzelle/omp-plugins
omp plugin install omp-rex@trozzelle
```

Or link/load a local checkout directly (no build step, zero runtime dependencies):

```bash
omp plugin link /path/to/omp-rex
# or for one session:
omp -e /path/to/omp-rex
```

## Managed Companion Panes (`rex_pane`)

When running inside Rex, `omp-rex` registers a `rex_pane` tool with thirteen actions (and the `rex_remote` tool described below):

| Action | Allowed targets | What it does |
| --- | --- | --- |
| `spawn` | *(creates new)* | Opens a labeled split (`split-right`, `split-below`, `split-left`, `split-above`), new `window`, or `float` pane anchored to your OMP pane (`keepOpen: true` by default so output stays readable). Tracks it as `owned`. With `wait: true` it also blocks until the pane is ready or done, using the same options as `wait` (`waitFor`, `port`, `pattern`, `ignoreCase`, `timeoutSeconds`, `stopOnBlocked`, `closeOnExit`, `includeOutput`, `lines`); those options are rejected without `wait: true` (except at their default values), and wait arguments are validated before the pane is created. |
| `worker` | *(creates owned `omp` pane)* | **Visible `omp` Pane Worker:** Spawns a visible `omp` pane through your login shell's environment (so `PATH` and provider credentials from your profile apply; the argv is passed unchanged) with `prompt`, `mode` (`"interactive"` default, stays open for follow-ups and status waits; or `"print"`, runs `omp -p` and exits), optional `model`, `thinking`, `approvalMode`, `noSession`, `maxTime`, `maxCost`, `placement` (default from `defaultPlacement`), `ratio`, `focus`, and `wakeOnFail`. On Rex Server `>= 0.1.0-preview.26`, `OMP_PROFILE`, `PI_PROFILE`, and `PI_CODING_AGENT_DIR` are forwarded with `--env` so the worker uses the same omp profile; older servers do not support `--env`, so the worker starts without them and the result includes a warning. Set `wait: true` (with optional `waitFor`, `port`, `pattern`, `ignoreCase`, `stopOnBlocked`, `closeOnExit`, `timeoutSeconds`, `includeOutput`, `lines`) to block until completion while surfacing blocked alerts without stealing focus; like `spawn`, those options are rejected without `wait: true` (except at their default values). |
| `agents` | *(session or server scan)* | **Agent Radar:** Queries Rex OSC 7501 `program_status` across terminal panes (`scope`: `"session"` default or `"server"`; `state`: `"all"` default, `"blocked"`, `"working"`, `"done"`, `"error"`, `"idle"`; `includeSelf`: `false` default). Sorts `blocked` and `error` agents first with `/rex focus` hints and never steals focus. Any program can set status text (including one on a remote host over SSH), so the tool omits the title and message of every untracked pane; `/rex agents` and `/rex agents --all` show them to you. |
| `handoff` | *(spawns temporary floating pane)* | Opens a focused floating Rex pane for human-in-the-loop tasks (`git rebase -i`, MFA/Duo SSH, interactive debugger/TUI), notifies the UI with an optional `prompt`, waits via `rex wait --for --json`, captures trailing output (`includeOutput: false` skips it), auto-closes on exit `0` by default (keeping open for inspection on non-zero exit or timeout; `closeOnExit: true` closes after any exit, `false` never), and refocuses OMP on exit or close (leaving focus on the floating pane on timeout/abort). Handoffs always wait for exit, so `waitFor`, `stopOnBlocked`, `port`, `pattern`, `ignoreCase`, and `sinceLastRead` are rejected. When Rex reports that no interactive Rex app client is attached to the session, the handoff fails fast with `no_interactive_client` instead of waiting for a pane nobody can see; `allowDetached: true` opens it anyway, and a client list that cannot be read never blocks. |
| `wait` | `owned` or `watched` | Status-aware wait (`waitFor`: `"auto"` [default: `"port"` when `port` is set, `"pattern"` when `pattern` is set, else `"status"` for interactive workers and `"exit"` otherwise], `"exit"`, `"status"`, `"port"`, or `"pattern"`). Exit waits block via `rex wait --for --json` and leave blocked/error alerts on; status waits stream live OSC 7501 `program_status` transitions (`stopOnBlocked: true` returns early on `blocked`; `closeOnExit: true` auto-closes owned panes on exit `0` or `status=done`) and return `status_idle` when a pane that was working goes idle or drops its status for 15 seconds (for example after an interrupt). Timeouts report the last status. Pass `targets` (1-16 panes) instead of `target` to wait on several panes at once with `returnWhen`. Returns outcome plus optional trailing output. See Ready waits and fan-in below. |
| `list` | Tracked panes | Lists owned and watched panes with live foreground process, exit code, and listening ports. Pass `includeSessionBlocks: true` to discover untracked sibling terminal panes in the same Rex session. |
| `read` | `owned` or `watched` | Captures clean wrapped-and-trimmed output (`rex capture --trim --unwrap`), sliced to the trailing N lines (default `200`, max `2000`), with live process/cwd/ports metadata. `sinceLastRead: true` returns only output added since the pane's read cursor; `pattern` (a JavaScript regex, optional `ignoreCase: true`) returns only matching lines. See Incremental and filtered reads below. |
| `send` | `owned`, or `watched` with `--writable` | Sends literal `text` (`rex send`) and/or `keys` (`rex send-key`, e.g. `["ctrl+c"]`, `["enter"]`). Refuses read-only watched panes with a hint to run `/rex watch <id> --writable`. Probes terminal `input_mode` and `modes` before sending `text`: blocks text sends when canonical echo is off (password/passphrase prompts) unless `allowHiddenInput: true` (keys like `["ctrl+c"]` stay allowed; fails open if `input_mode` is unsupported), and appends a non-blocking advisory note when the pane is in alternate-screen mode. |
| `inspect` | `owned` or `watched` | Refreshes process/ports/OSC 7501 status and queries Rex terminal `input_mode` (`canonical`, `echo`, `signals`, password-prompt detection) and `modes` (`primary` vs `alternate` screen, active non-default terminal modes) without capturing scrollback or advancing the read cursor. |
| `reset` | `owned`, or `watched` with `--writable` | Clears screen and scrollback (`com.superlogical.terminal.reset`) without stopping the running program and clears the pane's in-memory read cursor so the next `sinceLastRead` read starts fresh. |
| `clipboard` | `owned` or `watched` | Reads bounded text a program in the pane copied via OSC 52 (`com.superlogical.terminal.clipboard_read`, optional `clipboardId`, `offset`, `maxBytes`, default 48 KiB / max 960 KiB). |
| `close` | `owned` only | Closes a companion pane the agent spawned. Never closes watched user panes or the OMP pane itself. |
| `layout` | Tracked panes, or `self` | Rearranges the Rex layout with `op`: `zoom` (toggle, or force with `zoom: true/false`; `target` defaults to `self`), `resize` (`target`, `anchor`, `direction`, `ratio` `10..90`), `float` (lifts a pane into a floating layer), `dock` (brings a floating or parked pane back beside `anchor`, default `self`; optional `direction`, `side`, `ratio`), `move` (`target` beside `anchor`), `swap` (`target` and `anchor` trade places), `park` (detaches a tracked pane from its window without closing it; it is shown as `parked` until docked or floated), and `presets` (read-only: lists the project presets in `.omp/omp-rex.json`). `target` and `anchor` are tracked panes (or `self`, except for `park`) in the same session on the same host. Presets are never launched by the tool: only you launch one, with `/rex layout`. |

### Ready waits and fan-in

`wait` (and `spawn`/`worker` with `wait: true`) can wait for a pane to become ready instead of waiting for it to exit:

- **Port ready:** `port: 3000` (or `waitFor: "port"` to accept any listening port) settles with `outcome: "port_ready"` as soon as the pane listens on that TCP port. `port` is an integer from 1 to 65535.
- **Output pattern:** `pattern: "ready on :\\d+"` (a JavaScript regular expression of at most 512 characters, case-sensitive unless `ignoreCase: true`) settles with `outcome: "pattern_matched"` when a captured output line matches, including a line printed just before the pane exits. Patterns compile in Unicode mode (so `\p{L}` works) when they are valid there, and in legacy mode otherwise. Without `sinceLastRead`, a line already in the scrollback when the wait starts can match.
- **Only new output:** with `sinceLastRead: true` (`wait` only), only output after the pane's read cursor can match, and a match moves the cursor past the matched line, so the next such wait cannot match the same line again (even with `includeOutput: false`). The result's `details.cursor` says where the search started: `"found"` (after the cursor), `"none"` (the pane had no cursor, for example after a restart or a `spawn` without `wait`, so the whole buffer was searched), or `"reset"` (the cursor was not found because the screen was cleared or redrawn, so output already on screen was treated as read). In the `reset` case a ready line printed together with the redraw can be missed; `read` the pane first to set a fresh cursor.
- `port` and `pattern` cannot be combined, and each conflicts with an explicit `waitFor` that names a different mode. A pane that exits or closes first ends the wait with that outcome, including an exit that happened before the wait started or while the Rex event stream was reconnecting. A ready match never auto-closes the pane, even with `closeOnExit: true`, and an exit right after a ready result is reported like any other exit.
- **Fan-in:** `targets: ["api", "web"]` waits on up to 16 distinct panes with one shared `waitFor`, timeout, and options. `returnWhen: "all"` (default) waits for every pane to settle or time out and reports each outcome (settled, failed, and timed out are counted separately); `returnWhen: "any"` returns once the first pane settles, aborts the other waits, reports every pane that had already settled, and summarizes the rest. `closeOnExit: true` requires every target to be an owned pane, and eligible panes are closed in one batch. Pass either `target` or `targets`, and `returnWhen` only with `targets`; other actions reject `targets` and `returnWhen`.
- `handoff` always waits for exit, so it rejects `waitFor`, `stopOnBlocked`, `port`, `pattern`, `ignoreCase`, and `sinceLastRead`.

### Incremental and filtered reads

Each tracked pane keeps an in-memory read cursor (never persisted across restarts) that advances on a plain `read`, any `read` with `sinceLastRead: true`, on the output a `wait` returns, and past the matched line of a `sinceLastRead` pattern wait.

- `read` with `sinceLastRead: true` returns only lines added since the cursor (`(no new output since last read)` when nothing changed) and says so when the screen was cleared or scrolled past it. The cursor always moves past every new line: when there are more new lines than `lines`, the earlier ones are skipped for good and the banner says how many.
- `read` with `pattern` and no `sinceLastRead` searches the full buffer and leaves the cursor untouched; with `sinceLastRead: true` it filters only the new lines and advances the cursor.

### Client awareness

omp-rex asks Rex which clients are attached to your session at startup, again whenever one attaches or detaches, and (always freshly) before a `handoff` and for `/rex status`.

- **Mobile-only sessions:** when every interactive Rex app attached is an iOS one, `spawn` and `worker` with no `placement` open a `window` rather than the configured `defaultPlacement`, since a split is cramped on a phone. An explicit `placement` always wins, and a spawn on a remote host keeps its own `window` default. Desktop apps, mixed sessions, no apps, or an unreadable client list leave `defaultPlacement` alone.
- **Detached handoff guard:** `handoff` needs a person to interact, so it fails fast with `details.error: "no_interactive_client"` when only CLI or agent clients (or none) are attached. Pass `allowDetached: true` (handoff only; other actions reject it) to open the pane and wait for a client to attach.
- **Visibility:** the injected context carries an `Attached Rex clients: ...` line (`none (detached)` when no interactive app is attached), and `/rex status` shows `Attached clients: ...`.

### Remote hosts (`host` and `session`)

`spawn`, `worker`, and `agents` accept `host`, a label from `rex_remote` `hosts`, to work on that Rex host instead of your OMP session's server. Hosts are configured with `rex hosts`; omp-rex never adds or edits them.

- **Placement:** `session` (a session ID or label on that host; it requires `host`) says where a new pane goes. By default the host's first session is used, and a session named `omp-remote` is created when it has none. A pane on a host defaults to `placement: "window"` and starts in the host's default directory unless `cwd` (a path on that host) is set.
- **Workers:** a `worker` on a host runs `omp` from that host's `PATH`, never this machine's binary path. It gets this machine's `OMP_PROFILE` and `PI_PROFILE` (when set) through `--env` when the host's Rex Server supports it (`>= 0.1.0-preview.26`; otherwise the result warns), and never `PI_CODING_AGENT_DIR`, which is a path on this machine.
- **Agents:** `agents` with `host` scans that host's whole server by default; `scope: "session"` with `session` scans just that session.
- **Tracked like local panes:** a remote pane is an `owned` companion pane like any other, so `list`, `read`, `send`, `wait`, and `close` follow it to its own host and session without a `host` argument. `handoff` always runs in your local session and rejects `host` and `session`.
- **Persistence and events:** remote panes are saved in `omp-rex:panes` with their host and session. When a session starts, each host and session is listed concurrently, and a pane is dropped only when its host lists that session's blocks and the pane is gone. A host that does not answer keeps its panes tracked (OMP warns which host), and the watcher reconciles them once its event stream connects. The watcher opens one event stream per host and session, and only while a live pane there (or a status wait) needs it.

## Remote Hosts, Client Open, Forwards, and File Copy (`rex_remote`)

When running inside Rex, `omp-rex` also registers `rex_remote`, a tool with four actions that reach beyond your own session:

| Action | What it does |
| --- | --- |
| `hosts` | Lists the Rex home server and the hosts configured on it. `check: true` also tests whether each host is reachable; `host` narrows the list to one label. |
| `open` | Opens a `url` or `path` on the Rex client (`rex open`; needs Rex CLI `>= 0.1.0-preview.27`, older CLIs get an upgrade hint). With `target` (a tracked pane) it forwards that pane's listening port (its first one, or `port`) on the pane's own host to a local URL and opens it; with `host` plus `url` or `port` it does the same for that host's service. `bind`, `localPort`, and `urlOnly` (only print the local URL) tune the forward. |
| `forward` | `op: "start"` runs a supervised forward: a `-L`/`-R` tunnel (`local`/`remote` specs) or an open-style forward of a pane `target`, a `url`, or a `port`. `op: "list"` shows the managed forwards plus the server's own. `op: "close"` closes one managed forward (`forwardId`), every managed forward (`all: true`), or the server's orphaned ones (`orphaned: true`). `host` and `session` scope a forward to a host and session. |
| `cp` | Copies files or directories between this machine and a host with `rex cp`: `direction` (`"to-host"` or `"from-host"`), `source`, `destination`, `recursive`, and an optional `session`. Paths are validated, and a local path with a `:` before its first `/` is refused because `rex cp` would read it as `host:path`. |

### Managed forwards

Every forward the agent starts (and every `/rex open <pane>`) is a managed forward: a supervised `rex forward open` or `rex forward new` process that omp-rex registers as `fwd-N` once it is listening, and drops, with a notification, if it later exits. Managed forwards belong to your live OMP session and are not persisted across restarts. `rex_remote` `forward` `close`, `/rex forward close`, and `/rex clean` close them (and the server-side forward each one created); OMP shutdown always closes them, even with `closeOwnedOnExit: false`, bounded by a short timeout so an unresponsive host cannot stall exit.

## Watching Existing Panes (`/rex watch`)

Run `/rex panes` (or `/rex panes --host <host> [--session <session>]` for a remote Rex host) to see tracked panes and untracked terminal blocks, then attach one:

```text
/rex watch [--host <host> [--session <session>]] <block-id-or-label> [--writable|--readonly] [--wake|--no-wake]
```

- **Read-only by default:** The agent can read output and inspect process/ports metadata, but cannot send input or close the pane unless you pass `--writable` (closing is always forbidden on watched panes).
- **Local and remote hosts:** Local watches attach sibling terminal blocks in the current session. Remote watches (`--host <host>`) attach existing terminal blocks on any configured Rex host (optionally narrowed with `--session <id-or-label>`) and start a lazy `rex -S <host> events -s <session> --json` stream without colliding with local block IDs.
- **Passive by default:** `omp-rex` starts a single lazy `rex events -s <session> --json` watcher per tracked session only while at least one pane is tracked. Exits and status failures trigger an immediate UI notification and appear in the agent's next-turn context.
- **Opt-in active wake (`--wake` / `wakeOnFail`):** When enabled on a pane, a non-zero `child_exited` or `program_status` transition to `failed` captures the last 40 lines and wakes the agent with a follow-up turn (rate-limited by `wakeCooldownMs`).

## Workspace Layout and Project Presets (`/rex layout`)

`rex_pane` `layout` rearranges panes you already track (see the table above). A **project preset** is a named, multi-pane window described in `.omp/omp-rex.json` in your project directory. Presets run commands from your repository, so only you launch them: `/rex layout` is a slash command and `rex_pane` can only list presets (`op: "presets"`), never start one.

```json
{
  "version": 1,
  "presets": {
    "dev": {
      "description": "API server, frontend, and test watcher",
      "windowLabel": "Dev Stack",
      "focus": true,
      "layout": {
        "split": {
          "direction": "horizontal",
          "ratio": 0.5,
          "before": {
            "pane": {
              "label": "api",
              "command": ["bun", "run", "api"],
              "cwd": "services/api",
              "ready": { "port": 3000, "timeoutSeconds": 60 }
            }
          },
          "after": {
            "split": {
              "direction": "vertical",
              "before": { "pane": { "label": "web", "command": ["bun", "run", "web"], "ready": { "pattern": "ready in", "ignoreCase": true } } },
              "after": { "pane": { "label": "tests", "command": ["bun", "test", "--watch"], "wakeOnFail": true } }
            }
          }
        }
      }
    }
  }
}
```

- **Layout:** a tree of `split` (`direction`, optional `ratio` `0.1..0.9`, `before`, `after`) and `pane` nodes, at most 8 levels deep, 16 panes, and 32 presets. Panes are created in `before`-then-`after` order in one Rex window, so the window appears whole or not at all.
- **Panes:** `label` (required), optional `command` (an argv array, never a shell string), `cwd` (relative to the project directory), `shell` (`login` default, `interactive`, or `none`, which needs a `command`), `keepOpen` (default `true`), `wakeOnFail`, and `ready`. Every pane is tracked as an owned companion pane.
- **The file:** `.omp/omp-rex.json` is read only as a regular file of at most 256 KiB, and is refused when it or the `.omp` directory is a symlink. A preset's `windowLabel` must be plain text: control characters are rejected rather than cleaned.
- **Ready checks:** `ready` takes either a `port` (waits until it listens) or a `pattern` (waits until the pane prints a matching line; `ignoreCase` optional), never both, and waits up to `timeoutSeconds` (default 60). Checks run side by side. A pane that is not ready in time, exits, or closes is reported and stays open and tracked; the command result is then a warning.
- **Commands:** `/rex layout` opens a picker over the presets in the OMP UI (without the UI it lists them), `/rex layout list` lists them, and `/rex layout <name>` launches one. Names match exactly first, then without case when that is unambiguous. Tab completion offers `list` and the preset names. Switching or ending the OMP session cancels a launch that is still running: its ready checks stop (panes already created stay open), and a window Rex finishes creating afterwards is not tracked in the new session.

## Commands

All `/rex` commands notify the UI only and are never written to the conversation transcript. Tab completion is supported for subcommands, flags, tracked and watched panes, managed forward IDs, and layout preset names.

| Command | What it does |
| --- | --- |
| `/rex` or `/rex status` | Shows `REX_BLOCK`, Rex session ID, Rex server version, watcher state, tracked pane counts (and how many run on each remote host), the managed port forward count, the attached Rex clients, config summary (including `statusBar` and `ambientRadar`), `resume.trust.omp` rule + kept env + drift check, whether the `omp_*` Command Palette actions are loaded in Rex, and live Rex server resume trust status. |
| `/rex doctor` | Runs read-only health checks across Rex environment, server version, attached clients, `omp-rex` config, Lua rule & `init.lua` wiring, Command Palette actions, PID resume record, `rex config check`, `rex terminfo status`, and `.omp/omp-rex.json`, reporting `PASS`/`WARN`/`FAIL` with exact fixes. |
| `/rex setup [--dry-run\|--apply]` | Guided setup that computes only missing/drifted steps: writes `~/.config/rex/omp.lua`, adds or upgrades `require("omp")` in `~/.config/rex/init.lua` (refusing symlinks), validates via `rex config check` before calling `rex config reload`, and runs `rex terminfo setup` if `xterm-rex` is not ready. Interactive mode confirms before mutating; `--dry-run` previews without changes; `--apply` executes non-interactively. |
| `/rex panes [--host <host> [--session <session>]]` | Lists tracked owned/watched panes and untracked sibling terminal blocks in the current Rex session, or lists tracked and untracked terminal blocks on a remote Rex host (works outside `REX_BLOCK` when `--host` is given). |
| `/rex agents [--all] [--blocked] [--self] [--host <host> [--session <session>]]` | Scans agents reporting OSC 7501 status in the current session, across all local Rex sessions (`--all`), or on a remote Rex host (`--host <host>`, optionally narrowed with `--session <session>`; works outside `REX_BLOCK`), optionally filtered to `--blocked` or including the current pane (`--self`, local only). Warns when any agent is `blocked` or `error` without stealing focus. |
| `/rex focus [<target>\|--all]` | Focuses a tracked pane, or any Rex block by label, short ID, or full ID: the current session is searched first, then the other sessions (so IDs shown by `/rex agents --all` work). A tracked pane on a remote host is focused on that host. With no target in the OMP UI it opens a picker over tracked panes and untracked sibling terminals; `--all` opens a picker over agents and panes across every Rex session. Without the OMP UI, pass a target. |
| `/rex watch [--host <host> [--session <session>]] [<target>] [--writable\|--readonly] [--wake\|--no-wake]` | Attaches a local sibling terminal block or an existing remote terminal block (`--host <host> [--session <session>]`), updates flags on an already-watched pane, or toggles `--wake`/`--no-wake` on an owned pane. Omitted flags preserve existing settings. With no target in the OMP UI it opens a picker over untracked terminal blocks (or over watched panes when none are untracked) on the local session or chosen remote host. A local block whose ID a pane tracked on another Rex host already holds is refused instead of replacing that pane. |
| `/rex unwatch [<target>]` | Detaches a watched pane without closing it. With no target in the OMP UI it opens a picker over watched panes. |
| `/rex clean` | Closes all live **owned** companion panes (one close per Rex host; a host that fails to close keeps its panes tracked) and all managed port forwards, while leaving watched panes untouched. |
| `/rex hosts [--check]` | Lists the Rex home server and the hosts configured on it; `--check` also tests whether each host is reachable. |
| `/rex open [<target>] [--url-only]` | With a tracked pane (label, short ID, or block ID) it forwards the pane's first listening port on the pane's own host and opens the local URL on your Rex client as a managed forward; `--url-only` only prints the URL. Any other target is a URL or file path for the Rex client to open (`rex open`; needs Rex CLI `>= 0.1.0-preview.27`). With no target in the OMP UI it opens a picker over tracked panes, those with listening ports first. |
| `/rex forward [ls\|close [<id>\|--all\|--orphaned]]` | `ls` (the default) lists managed forwards and the local Rex server's forwards. `close <id>` closes a managed forward (by its `fwd-N` ID or any of its local server forward IDs), or else a server forward; `close --all` closes every managed forward and every forward in this Rex session; `close --orphaned` closes this session's orphaned server forwards. |
| `/rex layout [list\|<preset>]` | Launches a project layout preset from `.omp/omp-rex.json` (`<preset>`), lists the presets (`list`), or with no argument opens a picker in the OMP UI. The panes of a launched preset open in one new Rex window, are tracked as companion panes, and their `ready` checks are reported; a check that fails makes the result a warning without closing anything. See [Workspace Layout and Project Presets](#workspace-layout-and-project-presets-rex-layout). |
| `/rex rule [full\|minimal] [--write] [--env\|--no-env]` | Prints or atomically writes (`0600`) `~/.config/rex/omp-resume.lua` for `omp >= 19.3.0`. Automatically includes `PI_CODING_AGENT_DIR` / `OMP_PROFILE` env keep rules on Rex Server `>= 0.1.0-preview.27` (or override with `--env` / `--no-env`). |
| `/rex lua [full\|minimal] [--write] [--env\|--no-env] [--no-actions]` | Prints or atomically writes (`0600`) `~/.config/rex/omp.lua`: the same trust rule as `/rex rule` plus the Rex Command Palette actions below (`--no-actions` emits the rule only). Env keep-rule detection works like `/rex rule`. |

## Guided Setup & Diagnostics (`/rex doctor`, `/rex setup`)

After installing `omp-rex`, run `/rex doctor` to inspect your Rex integration or `/rex setup` to configure it automatically:

```text
/rex doctor
/rex setup [--dry-run | --apply]
```

- **`/rex doctor`:** Runs read-only health checks across `REX_BLOCK`/session resolution, Rex server version, attached clients, `omp-rex` config, Rex Lua trust rule and `init.lua` wiring, Command Palette actions (`omp_agents`, `omp_launch`, `omp_send_tail`), PID resume trust records, `rex config check --json`, `rex terminfo status --json`, and `.omp/omp-rex.json` presets. Each `WARN` or `FAIL` includes the exact fix.
- **`/rex setup`:** Computes only the missing or drifted steps from `/rex doctor`:
  1. Writes `omp.lua` (full trust rule + Command Palette actions, including kept-env rules on Rex Server `>= 0.1.0-preview.27`).
  2. Wires `require("omp")` into `init.lua` (creating it if absent, upgrading an active `require("omp-resume")` while preserving comments/formatting, or appending `require("omp")`; skips strings/comments and refuses symlinked config directories or files).
  3. Validates with `rex config check --json` and applies with `rex config reload` (never reloads if validation fails).
  4. Runs `rex terminfo setup` when `xterm-rex` is not ready.
- **Modes & paths:** Interactive mode asks whether to apply all steps, confirm each step individually, or cancel. Use `/rex setup --dry-run` to preview planned steps without modifying anything, or `/rex setup --apply` for headless/non-interactive execution. Config paths follow `REX_CONFIG` when set to an absolute path, otherwise `$XDG_CONFIG_HOME/rex/` or `~/.config/rex/`.

## OMP Lifecycle Bridges & Ambient Agent Radar

- **Subagent isolation:** Hooks ignore subagent contexts (`ctx.agent.kind === "sub"`), so subagents running inside the same `REX_BLOCK` never overwrite the parent session's status bar, pane label, unread event queue, or watcher lifecycle.
- **`/goal` auto-rename (`goal_updated`):** When `autoRename` is `"block"` or `"session"` and a `/goal` is active, `omp-rex` renames the Rex pane or session to `goal: <objective>`, restoring OMP's session name once the goal finishes or clears.
- **Subagent spawn awareness (`before_subagent_spawn`):** Strictly non-blocking. When one or more tracked Rex panes are in OSC 7501 `blocked` state, returns a concise note naming up to three blocked panes and their `/rex focus <id>` commands; otherwise stays silent.
- **Opt-in Ambient Agent Radar (`ambientRadar`):** Disabled by default (`"off"`). Set `"ambientRadar": "session"` or `"server"` in `~/.omp/agent/omp-rex/config.json` to follow untracked local panes over a live Rex event stream (`rex events -s <session> --json` or `rex events --all --json`) with a single baseline scan on connect/reconnect, zero periodic polling while connected, automatic fallback to polling at `ambientRadarIntervalMs` if streaming is unsupported or drops repeatedly, immediate status bar updates (`rex: 1 other blocked!`), and one deduplicated warning toast per newly blocked agent.

## Rex Command Palette Actions (`/rex lua`)

`/rex setup` (or `/rex lua --write` manually) writes `~/.config/rex/omp.lua` (or sibling to `REX_CONFIG` / under `$XDG_CONFIG_HOME/rex/`), which bundles the `resume.trust.omp` rule with three Command Palette actions:

| Action | What it does |
| --- | --- |
| `omp_agents` | **OMP: Jump to Agent…** lists terminal panes with their reported agent status (blocked and error first) and focuses the one you pick. |
| `omp_launch` | **OMP: Launch Here…** opens `omp` in a split, new window, or floating pane in the focused pane's directory. |
| `omp_send_tail` | **OMP: Send Pane Tail to OMP…** pastes the tail of a pane's output, with an optional note, into an `omp` pane. |

Running `/rex setup` writes `omp.lua`, replaces `require("omp-resume")` with `require("omp")` (or appends it) in `init.lua`, checks config syntax, and reloads Rex. To wire it manually, load `require("omp")` in `init.lua` and run `rex config check && rex config reload`. Both `/rex status` and `/rex doctor` verify whether the actions are loaded. `/rex rule` and `omp-resume.lua` keep working unchanged for setups that only want the trust rule.

## Rex Trust Rule Setup (`omp >= 19.3.0`)

`omp >= 19.3.0` sends OSC 7577 Program Resume reports natively using its absolute executable path and session `.jsonl` file path:

```text
/path/to/omp [kept flags] --restore /path/to/.omp/agent/sessions/.../*.jsonl
```

The fastest way is `/rex setup`, which installs `omp.lua` (including the trust rule and Command Palette actions), wires `init.lua`, and validates/reloads Rex. To install **only** the trust rule manually:

1. Inside OMP, run:
   ```text
   /rex rule --write
   ```
   This writes `~/.config/rex/omp-resume.lua` (or sibling to `REX_CONFIG` / under `$XDG_CONFIG_HOME/rex/`) with your resolved `omp` path and `rex.match.under("~/.omp/agent/sessions")`. On Rex Server `>= 0.1.0-preview.27`, it also keeps `PI_CODING_AGENT_DIR` and `OMP_PROFILE`.
2. Load it from `init.lua` (or `$REX_CONFIG`):
   ```lua
   require("omp-resume")
   ```
3. Validate and reload Rex:
   ```bash
   rex config check && rex config reload
   ```

Put customizations in `init.lua` **after** `require("omp")` / `require("omp-resume")` so `/rex setup` and `/rex rule --write` don't overwrite them:

```lua
rex.set("resume.trust.omp.dir", { "~/code", "~/Development" })
rex.set("resume.trust.omp.flags.--yolo", "drop")
```

### Upgrading from `omp-rex` v0.1.x

`omp-rex` v0.1.x generated `command = { "omp", { "--resume", "--restore" }, rex.match.uuid }` for plugin-side reporting. On `omp >= 19.3.0`, `/rex status` and `/rex doctor` detect this as rule drift—run `/rex setup` (or `/rex rule --write` followed by `rex config check && rex config reload`) to update your rule. Legacy config keys `resumeMode` and `allowEnvVars` are ignored with a deprecation notice in `/rex status` and `/rex doctor`.

## Configuration

Optional config at `~/.omp/agent/omp-rex/config.json` (or `$PI_CODING_AGENT_DIR/omp-rex/config.json`):

```json
{
  "sessionContext": true,
  "closeOwnedOnExit": false,
  "defaultPlacement": "split-right",
  "captureMaxLines": 200,
  "wakeCooldownMs": 3000,
  "autoRename": "block",
  "statusBar": true,
  "ambientRadar": "off",
  "ambientRadarIntervalMs": 30000
}
```

| Field | Default | Description |
| --- | --- | --- |
| `sessionContext` | `true` | Injects `REX_BLOCK`, session topology, attached Rex clients, tracked panes, untracked siblings, and unread pane events into interactive turns. |
| `closeOwnedOnExit` | `false` | When `true`, closes live `owned` companion panes on clean OMP shutdown, on every Rex host (never closes watched panes). Managed port forwards are always closed on shutdown. |
| `defaultPlacement` | `"split-right"` | Default placement for `rex_pane` `spawn` and `worker`: `split-right`, `split-below`, `split-left`, `split-above`, `window`, or `float`. A session with only iOS apps attached uses `window` instead when `placement` is omitted. |
| `captureMaxLines` | `200` | Default trailing line limit for `rex_pane` `read`/`handoff`/`wait`/`worker` (clamped `1..2000`). |
| `wakeCooldownMs` | `3000` | Per-pane minimum interval in ms between opt-in failure wake messages (clamped `0..300000`). |
| `autoRename` | `"block"` | Syncs OMP's session title (or active `/goal` objective as `goal: <objective>`) to Rex: `"block"` renames only this OMP pane (`rex block rename`), `"session"` renames the Rex session (`rex session rename`), and `"off"` disables auto-renaming. |
| `statusBar` | `true` | Shows the live `rex: N panes` indicator in OMP's status line while at least one pane is tracked (or while `ambientRadar` sees blocked/errored agents); set to `false` to hide it. |
| `ambientRadar` | `"off"` | Optional background Agent Radar for untracked local panes: `"off"`, `"session"`, or `"server"`. Streams live Rex events (`-s <session>` or `--all`) with automatic polling fallback, surfaces other blocked/errored agents in the status bar, and fires one deduplicated warning toast per newly blocked agent. |
| `ambientRadarIntervalMs` | `30000` | Fallback poll interval in ms when `ambientRadar` event streaming is unavailable (clamped `10000..300000`). |

## Development

```bash
bun install
bun run typecheck
bun test
bun run smoke:omp
```

## License

MIT
