# Tool reference

omp-rex registers two tools when OMP runs inside Rex: `rex_pane` and `rex_remote`. This page lists every action and option, and how watched panes, events and Agent Radar behave.

A tracked pane is either `owned` (the agent opened it with `spawn`, `worker` or `handoff`, or a layout preset opened it) or `watched` (you attached it with `/rex watch`). Tracked panes are saved as `omp-rex:panes` and restored when OMP restarts.

## `rex_pane`

| Action | Allowed targets |
| --- | --- |
| `spawn` | creates an owned pane |
| `worker` | creates an owned `omp` pane |
| `agents` | scans the session or the server |
| `handoff` | creates a temporary floating pane |
| `wait` | `owned` or `watched` |
| `list` | tracked panes |
| `read` | `owned` or `watched` |
| `send` | `owned`, or `watched` with `--writable` |
| `inspect` | `owned` or `watched` |
| `reset` | `owned`, or `watched` with `--writable` |
| `clipboard` | `owned` or `watched` |
| `close` | `owned` only |
| `layout` | tracked panes, or `self` |

### `spawn`

Runs `command` (required non-empty argv array) in a tracked `owned` pane. Options: `label`, `cwd` (defaults to the OMP session working directory locally), `placement` (`split-right`, `split-below`, `split-left`, `split-above`, `window`, or `float`; default from `defaultPlacement`), `ratio` (`10`–`90`, for splits), `focus` (default `false`), `shell` (`"login"` default, `"interactive"`, or `"none"`), `keepOpen` (default `true`, so output stays readable after the command exits), and `wakeOnFail` (default `false`).

With `wait: true` it also blocks until the pane is ready or done, using the same options as `wait` (`waitFor`, `port`, `pattern`, `ignoreCase`, `timeoutSeconds`, `stopOnBlocked`, `closeOnExit`, `includeOutput`, `lines`). Those options are rejected without `wait: true` (except at their default values), and wait arguments are validated before the pane is created.

### `worker`

Opens a visible `omp` pane through your login shell's environment, so `PATH` and provider credentials from your profile apply; the argv is passed unchanged. Options: `prompt`; `mode` (`"interactive"` by default, which stays open for follow-ups and status waits, or `"print"`, which runs `omp -p` and exits); and optional `label`, `cwd` (defaults to the OMP session working directory locally), `worktree` (`true` for an auto-named branch or a string suffix for `omp-rex/<name>`, local workers only), `worktreeBase` (Git ref/commit to branch from, default `HEAD`, requires `worktree`), `model`, `thinking`, `approvalMode`, `noSession`, `maxTime`, `maxCost`, `placement` (default from `defaultPlacement`), `ratio` (`10`–`90`), `focus` (default `false`) and `wakeOnFail` (default `false`).

When `worktree` is enabled, `omp-rex` creates an isolated Git worktree under `~/.omp/agent/omp-rex/worktrees/<repoKey>/<name>` (or `$PI_CODING_AGENT_DIR/omp-rex/worktrees/...`), branching from `worktreeBase` (or `cwd`'s `HEAD` by default), and spawns the worker there. If spawning fails cleanly before the pane opens, the unchanged worktree and branch are rolled back automatically; if the spawn outcome is ambiguous (timeout, abort, or unparseable response), the worktree is kept and reported so nothing is lost. Closing a worker pane (including via `closeOnExit` or `/rex clean`) never deletes its worktree; inspect and clean up managed worktrees explicitly with `/rex worktrees` (`rm` requires an exact name/branch and refuses dirty, ignored-file, submodule, unmerged, locked, current-directory, or active-pane worktrees without `--force`, and `prune` removes only clean, merged, unlocked, inactive managed worktrees without running repository-wide `git worktree prune`).

On Rex Server 0.1.0-preview.26 or newer, `OMP_PROFILE`, `PI_PROFILE` and `PI_CODING_AGENT_DIR` are forwarded with `--env` so the worker uses the same omp profile. Older servers do not support `--env`, so the worker starts without them and the result includes a warning.

`wait: true` (with optional `waitFor`, `port`, `pattern`, `ignoreCase`, `stopOnBlocked`, `closeOnExit`, `timeoutSeconds` — `1`–`3600`, default `300` — `includeOutput`, `lines`) blocks until completion, surfacing blocked alerts without stealing focus. As with `spawn`, those options are rejected without `wait: true` (except at their default values).

### `agents`

Agent Radar. Queries Rex OSC 7501 `program_status` across terminal panes:

- `scope`: `"session"` (default) or `"server"`.
- `state`: `"all"` (default), `"blocked"`, `"working"`, `"done"`, `"error"` or `"idle"`.
- `includeSelf`: `false` by default.

`blocked` and `error` agents sort first, with `/rex focus` hints; the scan never steals focus. Any program can set status text, including one on a remote host over SSH, so the tool omits the title and message of every untracked pane. `/rex agents` and `/rex agents --all` show them to you.

OSC 7501 child records (sub-agents a program reports under its pane) are listed under their pane, and returned as `children` in the tool's `details`, with `rootless` for a pane that reports only children.

### `handoff`

Runs `command` (required non-empty argv array) in a focused floating pane for a task that needs you: `git rebase -i`, MFA or Duo SSH, an interactive debugger or TUI. Options: `label`, `cwd` (defaults to the OMP session working directory), `shell` (`"login"` default, `"interactive"`, or `"none"`), `prompt` (notifies the UI), `timeoutSeconds` (`5`–`3600`, default `300`), `includeOutput` (default `true`), `lines` (default `captureMaxLines`, max `2000`), `closeOnExit`, and `allowDetached`. It waits with `rex wait --for --json`.

By default (`"on_success"`) the pane closes on exit `0` and stays open for inspection on a non-zero exit or timeout; `closeOnExit: "always"` (or `true`) closes it after any exit, `"never"` (or `false`) keeps it open. Focus returns to OMP on exit or close, and stays on the floating pane on timeout or abort.

A handoff always waits for exit, so it rejects `waitFor`, `stopOnBlocked`, `port`, `pattern`, `ignoreCase` and `sinceLastRead`. It always runs in your local session and rejects `host` and `session`. See [Client awareness](#client-awareness) for when it refuses to open.

### `wait`

`waitFor` selects what to wait for:

- `"auto"` (default): `"port"` when `port` is set, `"pattern"` when `pattern` is set, otherwise `"status"` for interactive workers and `"exit"` for everything else.
- `"exit"`: blocks with `rex wait --for --json` and leaves blocked and error alerts on.
- `"status"`: streams live OSC 7501 `program_status` transitions. `stopOnBlocked: true` returns early on `blocked`. Returns `status_idle` when a pane that was working goes idle or drops its status for 15 seconds, for example after an interrupt.
- `"port"` and `"pattern"`: see [Ready waits](#ready-waits).

Options: `timeoutSeconds` (`1`–`3600`, default `120` for exit/port/pattern waits and `300` when any target uses a status wait), `includeOutput` (default `true`), `lines` (default `captureMaxLines`, max `2000`), and `closeOnExit` (default `"never"` / `false`; `"on_success"` or `true` closes an owned pane on exit `0` or `status=done`; `"always"` closes an owned pane after any exit or `status=done`, keeping `status=error` open). A timeout reports the last status. The result has the outcome and, unless `includeOutput: false`, trailing output. `targets` waits on several panes; see [Fan-in](#fan-in).

### `list`

Lists owned and watched panes with their live foreground process, exit code and listening ports. `includeSessionBlocks: true` also lists untracked terminal panes in the same Rex session.

### `read`

Captures output with `rex capture --trim --unwrap` and returns the trailing `lines` (default `captureMaxLines`, max `2000`). `includeMeta` (default `true`) prepends a refreshed summary of the pane's state, process, working directory and ports. `sinceLastRead: true` returns only output added since the pane's read cursor; `pattern` (a JavaScript regex, optional `ignoreCase: true`) returns only matching lines. See [Incremental and filtered reads](#incremental-and-filtered-reads).

### `send`

Sends literal `text` (`rex send`) and/or `keys` (`rex send-key`, for example `["ctrl+c"]` or `["enter"]`). A read-only watched pane is refused, with a hint to run `/rex watch <id> --writable`.

Before sending `text`, it reads the terminal's `input_mode` and `modes`. When canonical echo is off (a password or passphrase prompt), text is refused unless `allowHiddenInput: true`; keys such as `["ctrl+c"]` are still sent, and the check is skipped if the server does not support `input_mode`. A pane in alternate-screen mode gets a note in the result but is not refused.

### `inspect`

Refreshes process, ports and OSC 7501 status, and reads the terminal's `input_mode` (`canonical`, `echo`, `signals`, password-prompt detection) and `modes` (primary or alternate screen, active non-default terminal modes). It does not capture scrollback or move the read cursor.

### `reset`

Clears screen and scrollback (`com.superlogical.terminal.reset`) without stopping the program, and clears the pane's read cursor so the next `sinceLastRead` read starts fresh. A read-only watched pane is refused unless watched with `--writable`.

### `clipboard`

Reads text a program in the pane copied with OSC 52 (`com.superlogical.terminal.clipboard_read`). Options: `clipboardId`, `offset`, and `maxBytes` (default 48 KiB, max 960 KiB).

### `close`

Closes a pane the agent opened. It never closes watched panes or the OMP pane itself.

### `layout`

Rearranges the Rex layout with `op`:

| `op` | What it does |
| --- | --- |
| `zoom` | Toggles zoom, or sets it with `zoom: true/false`. `target` defaults to `self`. |
| `resize` | `target`, `anchor`, `direction`, `ratio` (`10`–`90`) |
| `float` | Lifts a pane into a floating layer |
| `dock` | Brings a floating or parked pane back beside `anchor` (default `self` locally; required for a remote pane); optional `direction`, `side`, `ratio` |
| `move` | Moves `target` beside `anchor`; optional `direction`, `side`, `ratio` |
| `swap` | `target` and `anchor` trade places |
| `park` | Detaches a tracked pane from its window without closing it; it shows as `parked` until docked or floated |
| `presets` | Read-only: lists the presets in `.omp/omp-rex.json` |

`direction` is `"horizontal"` or `"vertical"` (required for `resize`; default `"horizontal"` for `dock` and `move`), and `side` is `"before"` or `"after"` (default `"after"`). `target` and `anchor` are tracked panes, or `self` (except for `park`), in the same session on the same host. The tool never launches a preset; only you can, with `/rex layout`. See [LAYOUTS.md](LAYOUTS.md).

## Ready waits

`wait`, and `spawn` or `worker` with `wait: true`, can wait for a pane to become ready instead of waiting for it to exit.

- Port: `port: 3000` (or `waitFor: "port"` to accept any listening port) settles with `outcome: "port_ready"` as soon as the pane listens on that TCP port. `port` is an integer from 1 to 65535.
- Output pattern: `pattern: "ready on :\\d+"` settles with `outcome: "pattern_matched"` when a captured output line matches, including a line printed just before the pane exits. The pattern is a JavaScript regular expression of at most 512 characters, case-sensitive unless `ignoreCase: true`. It compiles in Unicode mode (so `\p{L}` works) when it is valid there, and in legacy mode otherwise. Without `sinceLastRead`, a line already in the scrollback when the wait starts can match.
- Only new output: with `sinceLastRead: true` (`wait` only), only output after the pane's read cursor can match, and a match moves the cursor past the matched line, so the next such wait cannot match the same line again (even with `includeOutput: false`). `details.cursor` says where the search started: `"found"` (after the cursor), `"none"` (the pane had no cursor, for example after a restart or a `spawn` without `wait`, so the whole buffer was searched), or `"reset"` (the screen was cleared or redrawn, so output already on screen was treated as read). In the `reset` case a ready line printed together with the redraw can be missed; `read` the pane first to set a fresh cursor.

`port` and `pattern` cannot be combined, and each conflicts with an explicit `waitFor` that names a different mode. A pane that exits or closes first ends the wait with that outcome, including an exit that happened before the wait started or while the Rex event stream was reconnecting. A ready match never closes the pane, even with `closeOnExit: "on_success"`, `"always"`, or `true`, and an exit right after a ready result is reported like any other exit.

### Fan-in

`targets: ["api", "web"]` waits on up to 16 distinct panes with one shared `waitFor`, timeout and options.

- `returnWhen: "all"` (default) waits for every pane to settle or time out and reports each outcome, counting settled, failed and timed-out panes separately.
- `returnWhen: "any"` returns once the first pane settles, stops the other waits, reports every pane that had already settled and summarizes the rest.

`closeOnExit: "on_success"`, `"always"`, or `true` requires every target to be an owned pane, and eligible panes are closed in one batch. Pass either `target` or `targets`, and `returnWhen` only with `targets`; other actions reject both.

## Incremental and filtered reads

Each tracked pane has a read cursor, kept in memory only (it does not survive a restart). It advances on a plain `read`, on any `read` with `sinceLastRead: true`, on the output a `wait` returns, and past the matched line of a `sinceLastRead` pattern wait.

- `read` with `sinceLastRead: true` returns only lines added since the cursor (`(no new output since last read)` when nothing changed), and says so when the screen was cleared or scrolled past it. The cursor always moves past every new line: when there are more new lines than `lines`, the earlier ones are skipped and the result says how many.
- `read` with `pattern` and no `sinceLastRead` searches the whole buffer and leaves the cursor alone. With `sinceLastRead: true` it filters only the new lines and advances the cursor.

## Client awareness

omp-rex asks Rex which clients are attached to your session (`rex client ls`) at startup and whenever one attaches or detaches. Before a `handoff` and for `/rex status` it always asks again.

- Mobile-only sessions: when every interactive Rex app attached is an iOS app, `spawn` and `worker` with no `placement` open a `window` instead of `defaultPlacement`, since a split is cramped on a phone. An explicit `placement` always wins, and a pane on a remote host keeps its own `window` default. Desktop apps, mixed sessions, no apps, or an unreadable client list leave `defaultPlacement` alone.
- Detached handoffs: `handoff` needs a person, so it fails at once with `details.error: "no_interactive_client"` when only CLI or agent clients (or none) are attached. `allowDetached: true` (accepted by `handoff` only) opens the pane anyway and waits for a client to attach. A client list that cannot be read never blocks a handoff.
- The injected context has an `Attached Rex clients: ...` line (`none (detached)` when no interactive app is attached), and `/rex status` shows `Attached clients: ...`.

## Remote hosts

`spawn`, `worker` and `agents` accept `host` — either a label from `rex_remote` `hosts` or a server address — to work on that Rex host instead of your OMP session's server. Hosts are configured with `rex hosts`; omp-rex never adds or edits them.

- Placement: `session` (a session ID or label on that host; requires `host`) says where a new pane goes. By default the host's first session is used, and a session named `omp-remote` is created when it has none. A pane on a host defaults to `placement: "window"` and starts in the host's default directory unless `cwd` (a path on that host) is set.
- Workers: a `worker` on a host runs `omp` from that host's `PATH`, never this machine's binary path. It gets this machine's `OMP_PROFILE` and `PI_PROFILE` (when set) through `--env` when the host's Rex Server supports it (preview.26 or newer; otherwise the result warns), and never `PI_CODING_AGENT_DIR`, which is a path on this machine.
- Agents: `agents` with `host` scans that host's whole server by default; `scope: "session"` with `session` scans just that session.
- A tracked remote pane (whether `owned` or `watched`) follows its host and session automatically without a `host` argument across `list`, `read`, `send`, `wait`, `inspect`, `reset`, `clipboard`, `layout` (`dock` requires an explicit `anchor` on a remote host), and — for `owned` panes — `close`. `/rex clean` closes owned panes with one call per host; a host that fails to close keeps its panes tracked.
- Remote panes are saved with their host and session. When OMP starts, each host and session is listed concurrently, and a pane is dropped only when its host lists that session's blocks and the pane is gone. A host that does not answer keeps its panes tracked (OMP warns which host), and the watcher reconciles them once its event stream connects. The watcher opens one event stream per host and session, and only while a live pane there (or a status wait) needs it.

## `rex_remote`

| Action | What it does |
| --- | --- |
| `hosts` | Lists the Rex home server and the hosts configured on it. `check: true` also tests whether each host is reachable; `host` narrows the list to one label. |
| `open` | Opens a `url` (absolute `http:` or `https:` only) or a `path` on the Rex client with `rex open`. Needs Rex CLI 0.1.0-preview.27 or newer; older CLIs get an upgrade hint. With `target` (a tracked pane) it forwards that pane's listening port (its first one, or `port`) on the pane's own host to a local URL and opens it; with `host` plus `url` or `port` it does the same for a service on that host. `bind`, `localPort` and `urlOnly` (only print the local URL) tune the forward. |
| `forward` | `op: "start"` runs a managed forward: a `-L`/`-R` tunnel (`local`/`remote` specs) or an open-style forward of a pane `target`, a `url` or a `port`. `op: "list"` shows the managed forwards and the server's own. `op: "close"` closes a managed forward (`fwd-N` or its server ID) or an unmanaged server forward ID from `list` (`forwardId`), every managed forward (`all: true`; when `host` or `session` is given, also closes all server forwards in that scope), or the server's orphaned ones (`orphaned: true`). `host` and `session` scope a forward to a host and session. |
| `cp` | Copies files or directories between this machine and a host with `rex cp`: `direction` (`"to-host"` or `"from-host"`), `source`, `destination`, `recursive`, and an optional `session`. A local path with a `:` before its first `/` is refused, because `rex cp` would read it as `host:path`. |

### Managed forwards

Every forward the agent starts, and every `/rex open <pane>`, runs as a supervised `rex forward open` or `rex forward new` process. omp-rex registers it as `fwd-N` once it is listening, and drops it, with a notification, if it later exits. Managed forwards belong to the running OMP session and are not saved across restarts.

`rex_remote` `forward` `close`, `/rex forward close` and `/rex clean` close them, along with the server-side forward each one created. OMP shutdown always closes them, even with `closeOwnedOnExit: false`, with a short timeout so an unresponsive host cannot stall exit.

## Watching panes

```text
/rex watch [--host <host> [--session <session>]] [<block-id-or-label>] [--writable|--readonly] [--wake|--no-wake]
```

- Omitting `<block-id-or-label>` on `/rex watch` (local or with `--host`), `/rex unwatch`, or `/rex open` opens an interactive picker in the OMP UI.
- A watched pane is read-only by default: the agent can read its output and inspect its process and ports, but cannot type into (`send`) or `reset` it without `--writable`. The agent can never close a watched pane.
- Local watches attach terminal blocks in the current session. `--host <host>` attaches an existing block on another Rex host, optionally narrowed with `--session <id-or-label>`. A local block whose ID matches a pane already tracked on another host is refused rather than replacing that pane.
- Running `/rex watch` on an already-watched pane updates its flags; omitted flags keep their current values. On an owned pane, `--wake`/`--no-wake` toggles the wake setting.
- omp-rex runs one `rex events -s <session> --json` stream per tracked session (`rex -S <host> events ...` for a remote one), and only while at least one pane there is tracked. Exits and status failures raise a UI notification and are added to the agent's context on its next turn.
- With `--wake` (or `wakeOnFail`), a non-zero `child_exited` or a `program_status` change to `error` captures the last 40 lines and starts an agent turn, at most once per `wakeCooldownMs` per pane. The turn is shown as a card you can expand to see the output.

### Terminal events

Panes also report their working directory (`pwd_changed`), title (`title_changed`), progress (`progress_report`), bells and desktop notifications on the same stream. omp-rex records them on the tracked pane, tracked-pane summaries show title and progress, and the status bar shows busy or percentage progress. Bells and notifications reach the agent as unread events; notifications also raise a rate-limited toast.

## Ambient Agent Radar

`ambientRadar` is `"off"` by default. Set it to `"session"` or `"server"` in the config file to watch untracked local panes over a live Rex event stream (`rex events -s <session> --json` or `rex events --all --json`). It scans once on connect or reconnect and does not poll while connected. If streaming is unsupported or keeps dropping, it falls back to polling every `ambientRadarIntervalMs`. Blocked or failing agents show in the status bar (`rex: 1 other blocked!`), with one warning per agent that becomes blocked.

## OMP lifecycle

- Subagents (`ctx.agent.kind === "sub"`) running in the same `REX_BLOCK` are ignored, so they never change the parent session's status bar, pane name, unread events or watchers.
- With `autoRename` set to `"block"` or `"session"`, an active `/goal` renames the Rex pane or session to `goal: <objective>`, and OMP's session name comes back when the goal finishes or is cleared.
- On `before_subagent_spawn`, when tracked panes are `blocked`, omp-rex adds a note naming up to three of them and their `/rex focus <id>` commands. It never blocks the spawn, and adds nothing when no pane is blocked.
