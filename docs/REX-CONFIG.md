# Rex configuration

omp-rex can write two things into your Rex config: the `resume.trust.omp` rule, which lets Rex reopen `omp` sessions after a restart, and five Command Palette actions. `/rex setup` installs both; `/rex doctor` checks them.

Config paths follow `REX_CONFIG` when it is set to an absolute path, then `$XDG_CONFIG_HOME/rex/`, then `~/.config/rex/`.

## `/rex doctor`

Read-only checks, each reported as `PASS`, `WARN` or `FAIL`, with the exact fix for every `WARN` and `FAIL`:

- `REX_BLOCK` and session resolution, and the Rex server version
- attached Rex clients
- the omp-rex config file
- the trust rule in the Rex Lua config, and how `init.lua` loads it
- the Command Palette actions (`omp_agents`, `omp_launch`, `omp_send_tail`, `omp_confirm_close`, `omp_quote_clipboard`)
- the PID resume trust record
- `rex config check --json` and `rex terminfo status --json`
- `.omp/omp-rex.json` presets

## `/rex setup`

```text
/rex setup [--dry-run | --apply]
```

Setup runs only the steps `/rex doctor` finds missing or out of date:

1. Writes `omp.lua`: the full trust rule and the Command Palette actions, with kept-env rules on Rex Server 0.1.0-preview.27 or newer.
2. Loads it from `init.lua`. It creates `init.lua` if absent, replaces an active `require("omp-resume")` with `require("omp")` while keeping comments and formatting, or appends `require("omp")`. It skips strings and comments, and refuses symlinked config directories or files.
3. Validates with `rex config check --json`, then applies with `rex config reload`. It never reloads when validation fails.
4. Runs `rex terminfo setup` when `xterm-rex` is not ready.

Interactive mode asks whether to apply every step, confirm each step, or cancel. `--dry-run` shows the planned steps without changing anything; `--apply` runs them without asking.

## Command Palette actions

`omp.lua` (written by `/rex setup`, or by `/rex lua --write`) adds five actions to the Rex Command Palette:

| Action | Palette entry | What it does |
| --- | --- | --- |
| `omp_agents` | OMP: Jump to Agent… | Lists terminal panes with their reported agent status (blocked and error first) and focuses the one you pick |
| `omp_launch` | OMP: Launch Here… | Opens `omp` in a split, new window or floating pane in the focused pane's directory |
| `omp_send_tail` | OMP: Send Pane Tail to OMP… | Pastes the end of a pane's output, with an optional note, into an `omp` pane |
| `omp_confirm_close` | OMP: Close Pane Safely… | Closes an idle pane immediately, or asks for confirmation when a non-shell process or active agent is running |
| `omp_quote_clipboard` | OMP: Quote Copied Text to OMP… | Reads the pane's last OSC 52 clipboard copy and pastes it as a Markdown blockquote, with an optional note, into an `omp` pane |

All five actions use native Rex Lua APIs (including `com.superlogical.terminal.clipboard_read` for OSC 52 copies) and work across macOS, iOS, Linux, and Windows. Optional key bindings can be uncommented or added in `init.lua` after `require("omp")`:

```lua
rex.bind("alt+cmd+a", "omp_agents")
rex.bind("alt+cmd+b", "omp_agents", { blocked_only = true })
rex.bind("alt+cmd+l", "omp_launch")
rex.bind("alt+cmd+t", "omp_send_tail")
rex.bind("alt+cmd+w", "omp_confirm_close")
rex.bind("alt+cmd+q", "omp_quote_clipboard")
```

To wire it by hand, add `require("omp")` to `init.lua` and run `rex config check && rex config reload`. `/rex status` and `/rex doctor` both show whether the actions are loaded.

`/rex lua [full|minimal] [--write] [--env|--no-env] [--no-actions]` prints or writes (atomically, mode `0600`) `omp.lua`: the same trust rule as `/rex rule` plus the actions. `--no-actions` writes the rule only.

## Trust rule

OMP 19.3 and newer report themselves to Rex (OSC 7577 Program Resume) with the absolute `omp` path and the session's `.jsonl` file:

```text
/path/to/omp [kept flags] --restore /path/to/.omp/agent/sessions/.../*.jsonl
```

Rex reopens the session only when a `resume.trust.omp` rule matches that command. `/rex setup` installs the rule inside `omp.lua`. To install only the rule:

1. Inside OMP, run:

   ```text
   /rex rule --write
   ```

   This writes `omp-resume.lua` next to your Rex config with your resolved `omp` path and `rex.match.under("~/.omp/agent/sessions")`. On Rex Server 0.1.0-preview.27 or newer it also keeps `PI_CODING_AGENT_DIR` and `OMP_PROFILE`.

2. Load it from `init.lua`:

   ```lua
   require("omp-resume")
   ```

3. Validate and reload Rex:

   ```bash
   rex config check && rex config reload
   ```

`/rex rule [full|minimal] [--write] [--env|--no-env]` prints the rule, or with `--write` writes it atomically with mode `0600`. Kept-env rules are added automatically on Rex Server preview.27 or newer; `--env` and `--no-env` override the detection. `/rex status` shows the rule, the kept env and whether it has drifted from what omp-rex would write, along with the Rex server's live resume trust status.

Put your own settings in `init.lua` after `require("omp")` or `require("omp-resume")`, so `/rex setup` and `/rex rule --write` don't overwrite them:

```lua
rex.set("resume.trust.omp.dir", { "~/code", "~/Development" })
rex.set("resume.trust.omp.flags.--yolo", "drop")
```

`omp-resume.lua` and `/rex rule` keep working for setups that want only the trust rule.

## Upgrading from omp-rex 0.1

omp-rex 0.1 reported sessions itself and generated `command = { "omp", { "--resume", "--restore" }, rex.match.uuid }`. With OMP 19.3 or newer, `/rex status` and `/rex doctor` report that rule as drifted. Run `/rex setup`, or `/rex rule --write` followed by `rex config check && rex config reload`, to replace it.

The old config keys `resumeMode` and `allowEnvVars` are ignored, with a deprecation notice in `/rex status` and `/rex doctor`.
