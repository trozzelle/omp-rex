# omp-rex

A Rex terminal multiplexer harness integration for [OMP (`oh-my-pi`)](https://github.com/can1357/oh-my-pi) v19.3.0+.

- **Managed companion panes (`rex_pane`):** Let the agent spawn, inspect, read (whole buffer, only new output, or regex-filtered), send input/keys to, wait on (exit, OSC 7501 status, a listening port, or an output pattern, for one pane or several at once), hand off interactive floating TUIs in, and close visible Rex splits, tabs, or floating panes instead of hidden background shells.
- **Agent Radar & visible `omp` workers (`rex_pane` `agents`/`worker`, `/rex agents`, `/rex focus`):** Scan live OSC 7501 program-status reports across the current session or entire Rex server to surface `blocked` and `error` agents without stealing focus, launch visible `omp` workers in interactive or print mode, and jump to any pane with `/rex focus <target>`.
- **Event-driven pane watching (`/rex watch`):** Attach existing sibling panes in your Rex session, stream live exit/process/status/port events over `rex events`, notify the UI immediately, inject unread events into the next turn, and optionally auto-wake the agent on failure (`--wake`).
- **Workspace lifecycle:** Automatically renames your Rex pane (or optionally session) from OMP's session title (`autoRename`), injects compact session topology (`REX_BLOCK`, session label, window count, tracked panes, untracked sibling panes), and persists tracked panes across restarts (`omp-rex:panes`).
- **Interactive `/rex` pickers:** Run `/rex focus`, `/rex focus --all`, `/rex watch`, or `/rex unwatch` without a target in the OMP UI to choose a pane from a list (tracked panes, sibling terminals, or agents across all Rex sessions).
- **Live status bar and wake cards:** A compact `rex: N panes · …` indicator in OMP's status line shows tracked pane counts and flags blocked, errored, or working panes (`statusBar`); opt-in failure wakes render as collapsible cards that expand to show the pane's output tail.
- **Rex Command Palette actions (`/rex lua`):** Generates `~/.config/rex/omp.lua`, which combines the trust rule with Command Palette actions to jump to an agent pane, launch `omp` in a new pane, and send a pane's output tail to an `omp` pane.
- **`omp >= 19.3.0` trust rule helper (`/rex rule`, `/rex lua` & `/rex status`):** Generates and drift-checks a `resume.trust.omp` rule matching `omp`'s native OSC 7577 Program Resume reports (`<abs-omp-path> --restore <session.jsonl>`), with automatic Rex Server `>= 0.1.0-preview.27` `env` keep-rule detection.

Requires OMP v19.3.0+ (which handles OSC 7577 Program Resume and OSC 7501 Program Status natively) and Rex Server `0.1.0-preview.25` or newer. Outside Rex (`REX_BLOCK` unset), `rex_pane` is not registered and the extension stays inert.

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

When running inside Rex, `omp-rex` registers a single `rex_pane` tool with nine actions:

| Action | Allowed targets | What it does |
| --- | --- | --- |
| `spawn` | *(creates new)* | Opens a labeled split (`split-right`, `split-below`, `split-left`, `split-above`), new `window`, or `float` pane anchored to your OMP pane (`keepOpen: true` by default so output stays readable). Tracks it as `owned`. With `wait: true` it also blocks until the pane is ready or done, using the same options as `wait` (`waitFor`, `port`, `pattern`, `ignoreCase`, `timeoutSeconds`, `stopOnBlocked`, `closeOnExit`, `includeOutput`, `lines`); those options are rejected without `wait: true` (except at their default values), and wait arguments are validated before the pane is created. |
| `worker` | *(creates owned `omp` pane)* | **Visible `omp` Pane Worker:** Spawns a visible `omp` pane through your login shell's environment (so `PATH` and provider credentials from your profile apply; the argv is passed unchanged) with `prompt`, `mode` (`"interactive"` default, stays open for follow-ups and status waits; or `"print"`, runs `omp -p` and exits), optional `model`, `thinking`, `approvalMode`, `noSession`, `maxTime`, `maxCost`, `placement` (default from `defaultPlacement`), `ratio`, `focus`, and `wakeOnFail`. On Rex Server `>= 0.1.0-preview.26`, `OMP_PROFILE`, `PI_PROFILE`, and `PI_CODING_AGENT_DIR` are forwarded with `--env` so the worker uses the same omp profile; older servers do not support `--env`, so the worker starts without them and the result includes a warning. Set `wait: true` (with optional `waitFor`, `port`, `pattern`, `ignoreCase`, `stopOnBlocked`, `closeOnExit`, `timeoutSeconds`, `includeOutput`, `lines`) to block until completion while surfacing blocked alerts without stealing focus; like `spawn`, those options are rejected without `wait: true` (except at their default values). |
| `agents` | *(session or server scan)* | **Agent Radar:** Queries Rex OSC 7501 `program_status` across terminal panes (`scope`: `"session"` default or `"server"`; `state`: `"all"` default, `"blocked"`, `"working"`, `"done"`, `"error"`, `"idle"`; `includeSelf`: `false` default). Sorts `blocked` and `error` agents first with `/rex focus` hints and never steals focus. Any program can set status text (including one on a remote host over SSH), so the tool omits the title and message of every untracked pane; `/rex agents` and `/rex agents --all` show them to you. |
| `handoff` | *(spawns temporary floating pane)* | Opens a focused floating Rex pane for human-in-the-loop tasks (`git rebase -i`, MFA/Duo SSH, interactive debugger/TUI), notifies the UI with an optional `prompt`, waits via `rex wait --for --json`, captures trailing output (`includeOutput: false` skips it), auto-closes on exit `0` by default (keeping open for inspection on non-zero exit or timeout; `closeOnExit: true` closes after any exit, `false` never), and refocuses OMP on exit or close (leaving focus on the floating pane on timeout/abort). Handoffs always wait for exit, so `waitFor`, `stopOnBlocked`, `port`, `pattern`, `ignoreCase`, and `sinceLastRead` are rejected. |
| `wait` | `owned` or `watched` | Status-aware wait (`waitFor`: `"auto"` [default: `"port"` when `port` is set, `"pattern"` when `pattern` is set, else `"status"` for interactive workers and `"exit"` otherwise], `"exit"`, `"status"`, `"port"`, or `"pattern"`). Exit waits block via `rex wait --for --json` and leave blocked/error alerts on; status waits stream live OSC 7501 `program_status` transitions (`stopOnBlocked: true` returns early on `blocked`; `closeOnExit: true` auto-closes owned panes on exit `0` or `status=done`) and return `status_idle` when a pane that was working goes idle or drops its status for 15 seconds (for example after an interrupt). Timeouts report the last status. Pass `targets` (1-16 panes) instead of `target` to wait on several panes at once with `returnWhen`. Returns outcome plus optional trailing output. See Ready waits and fan-in below. |
| `list` | Tracked panes | Lists owned and watched panes with live foreground process, exit code, and listening ports. Pass `includeSessionBlocks: true` to discover untracked sibling terminal panes in the same Rex session. |
| `read` | `owned` or `watched` | Captures clean wrapped-and-trimmed output (`rex capture --trim --unwrap`), sliced to the trailing N lines (default `200`, max `2000`), with live process/cwd/ports metadata. `sinceLastRead: true` returns only output added since the pane's read cursor; `pattern` (a JavaScript regex, optional `ignoreCase: true`) returns only matching lines. See Incremental and filtered reads below. |
| `send` | `owned`, or `watched` with `--writable` | Sends literal `text` (`rex send`) and/or `keys` (`rex send-key`, e.g. `["ctrl+c"]`, `["enter"]`). Refuses read-only watched panes with a hint to run `/rex watch <id> --writable`. |
| `close` | `owned` only | Closes a companion pane the agent spawned. Never closes watched user panes or the OMP pane itself. |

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

## Watching Existing Panes (`/rex watch`)

Run `/rex panes` to see tracked panes and untracked sibling terminal blocks in your current Rex session, then attach one:

```text
/rex watch <block-id-or-label> [--writable|--readonly] [--wake|--no-wake]
```

- **Read-only by default:** The agent can read output and inspect process/ports metadata, but cannot send input or close the pane unless you pass `--writable` (closing is always forbidden on watched panes).
- **Passive by default:** `omp-rex` starts a single lazy `rex events -s <session> --json` watcher only while at least one pane is tracked. Exits and status failures trigger an immediate UI notification and appear in the agent's next-turn context.
- **Opt-in active wake (`--wake` / `wakeOnFail`):** When enabled on a pane, a non-zero `child_exited` or `program_status` transition to `failed` captures the last 40 lines and wakes the agent with a follow-up turn (rate-limited by `wakeCooldownMs`).

## Commands

All `/rex` commands notify the UI only and are never written to the conversation transcript. Tab completion is supported for subcommands, flags, and watched panes.

| Command | What it does |
| --- | --- |
| `/rex` or `/rex status` | Shows `REX_BLOCK`, Rex session ID, Rex server version, watcher state, tracked pane counts, config summary (including `statusBar`), `resume.trust.omp` rule + kept env + drift check, whether the `omp_*` Command Palette actions are loaded in Rex, and live Rex server resume trust status. |
| `/rex panes` | Lists tracked owned/watched panes and untracked sibling terminal blocks in the current Rex session. |
| `/rex agents [--all] [--blocked] [--self]` | Scans agents reporting OSC 7501 status in the current session (or across all Rex sessions with `--all`), optionally filtered to `--blocked` or including the current pane (`--self`). Warns when any agent is `blocked` or `error` without stealing focus. |
| `/rex focus [<target>\|--all]` | Focuses a tracked pane, or any Rex block by label, short ID, or full ID: the current session is searched first, then the other sessions (so IDs shown by `/rex agents --all` work). With no target in the OMP UI it opens a picker over tracked panes and untracked sibling terminals; `--all` opens a picker over agents and panes across every Rex session. Without the OMP UI, pass a target. |
| `/rex watch [<target>] [--writable\|--readonly] [--wake\|--no-wake]` | Attaches a sibling terminal block, updates flags on an already-watched pane, or toggles `--wake`/`--no-wake` on an owned pane. Omitted flags preserve existing settings. With no target in the OMP UI it opens a picker over untracked sibling terminals (or over watched panes when none are untracked) and applies the flags to the pick. |
| `/rex unwatch [<target>]` | Detaches a watched pane without closing it. With no target in the OMP UI it opens a picker over watched panes. |
| `/rex clean` | Closes all live **owned** companion panes while leaving watched panes untouched. |
| `/rex rule [full\|minimal] [--write] [--env\|--no-env]` | Prints or atomically writes (`0600`) `~/.config/rex/omp-resume.lua` for `omp >= 19.3.0`. Automatically includes `PI_CODING_AGENT_DIR` / `OMP_PROFILE` env keep rules on Rex Server `>= 0.1.0-preview.27` (or override with `--env` / `--no-env`). |
| `/rex lua [full\|minimal] [--write] [--env\|--no-env] [--no-actions]` | Prints or atomically writes (`0600`) `~/.config/rex/omp.lua`: the same trust rule as `/rex rule` plus the Rex Command Palette actions below (`--no-actions` emits the rule only). Env keep-rule detection works like `/rex rule`. |

## Rex Command Palette Actions (`/rex lua`)

`/rex lua --write` writes `~/.config/rex/omp.lua` (or `$XDG_CONFIG_HOME/rex/omp.lua`), which bundles the `resume.trust.omp` rule with three Command Palette actions:

| Action | What it does |
| --- | --- |
| `omp_agents` | **OMP: Jump to Agent…** lists terminal panes with their reported agent status (blocked and error first) and focuses the one you pick. |
| `omp_launch` | **OMP: Launch Here…** opens `omp` in a split, new window, or floating pane in the focused pane's directory. |
| `omp_send_tail` | **OMP: Send Pane Tail to OMP…** pastes the tail of a pane's output, with an optional note, into an `omp` pane. |

To enable them, replace `require("omp-resume")` with `require("omp")` in `~/.config/rex/init.lua` (`omp.lua` already contains the trust rule), then run `rex config check && rex config reload`. `/rex status` reports `Rex actions: loaded (...)` once Rex sees them, or `none loaded (run /rex lua --write)` otherwise. `/rex rule` and `omp-resume.lua` keep working unchanged for setups that only want the trust rule.

## Rex Trust Rule Setup (`omp >= 19.3.0`)

`omp >= 19.3.0` sends OSC 7577 Program Resume reports natively using its absolute executable path and session `.jsonl` file path:

```text
/path/to/omp [kept flags] --restore /path/to/.omp/agent/sessions/.../*.jsonl
```

To let Rex trust those reports:

1. Inside OMP, run:
   ```text
   /rex rule --write
   ```
   This writes `~/.config/rex/omp-resume.lua` (or `$XDG_CONFIG_HOME/rex/omp-resume.lua`) with your resolved `omp` path and `rex.match.under("~/.omp/agent/sessions")`. On Rex Server `>= 0.1.0-preview.27`, it also keeps `PI_CODING_AGENT_DIR` and `OMP_PROFILE`.
2. Load it from `~/.config/rex/init.lua`:
   ```lua
   require("omp-resume")
   ```
3. Validate and reload Rex:
   ```bash
   rex config check && rex config reload
   ```

Put customizations in `init.lua` **after** `require("omp-resume")` so `/rex rule --write` doesn't overwrite them:

```lua
rex.set("resume.trust.omp.dir", { "~/code", "~/Development" })
rex.set("resume.trust.omp.flags.--yolo", "drop")
```

### Upgrading from `omp-rex` v0.1.x

`omp-rex` v0.1.x generated `command = { "omp", { "--resume", "--restore" }, rex.match.uuid }` for plugin-side reporting. On `omp >= 19.3.0`, `/rex status` detects this as rule drift—run `/rex rule --write` and `rex config check && rex config reload` to update your rule. Legacy config keys `resumeMode` and `allowEnvVars` are ignored with a deprecation notice in `/rex status`.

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
  "statusBar": true
}
```

| Field | Default | Description |
| --- | --- | --- |
| `sessionContext` | `true` | Injects `REX_BLOCK`, session topology, tracked panes, untracked siblings, and unread pane events into interactive turns. |
| `closeOwnedOnExit` | `false` | When `true`, closes live `owned` companion panes on clean OMP shutdown (never closes watched panes). |
| `defaultPlacement` | `"split-right"` | Default placement for `rex_pane` `spawn` and `worker`: `split-right`, `split-below`, `split-left`, `split-above`, `window`, or `float`. |
| `captureMaxLines` | `200` | Default trailing line limit for `rex_pane` `read`/`handoff`/`wait`/`worker` (clamped `1..2000`). |
| `wakeCooldownMs` | `3000` | Per-pane minimum interval in ms between opt-in failure wake messages (clamped `0..300000`). |
| `autoRename` | `"block"` | Syncs OMP's session title to Rex: `"block"` renames only this OMP pane (`rex block rename`), `"session"` renames the Rex session (`rex session rename`), and `"off"` disables auto-renaming. |
| `statusBar` | `true` | Shows the live `rex: N panes` indicator in OMP's status line while at least one pane is tracked; set to `false` to hide it. |

## Development

```bash
bun install
bun run typecheck
bun test
bun run smoke:omp
```

## License

MIT
