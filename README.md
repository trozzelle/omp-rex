# omp-rex

Run [OMP (oh-my-pi)](https://github.com/can1357/oh-my-pi) inside the Rex terminal multiplexer and let the agent work in visible Rex panes.

The plugin adds:

- The `rex_pane` tool, so the agent runs servers, tests and other `omp` workers in panes you can see, instead of hidden background shells. It can read their output, type into them, wait for them to exit or start listening, and close them.
- Agent Radar, which lists agents in other panes that are blocked or failing, so you can jump to them.
- `/rex watch`, which attaches panes you already have open so their exits and failures reach the agent.
- The `rex_remote` tool, for other Rex hosts: open a URL or file on your Rex client, forward ports and copy files.
- Project layout presets: a window of panes described in `.omp/omp-rex.json` and opened with one command.
- `/rex setup` and `/rex doctor`, which write and check the Rex config that lets Rex resume `omp` sessions after a restart.

Outside Rex (`REX_BLOCK` unset) the tools and session hooks stay inactive; `/rex` commands that do not depend on a local pane remain available.

## Requirements

- OMP 19.3 or newer. OMP sends Rex its resume and status reports (OSC 7577 and OSC 7501) itself; the plugin builds on them.
- Rex Server 0.1.0-preview.25 or newer. A few features need a newer Rex:

  | Feature | Needs |
  | --- | --- |
  | Workers inherit your `OMP_PROFILE`, `PI_PROFILE` and `PI_CODING_AGENT_DIR` | Rex Server preview.26 |
  | The resume rule keeps `PI_CODING_AGENT_DIR` and `OMP_PROFILE` | Rex Server preview.27 |
  | Opening a URL or file on your Rex client (`/rex open`, `rex_remote` `open`) | Rex CLI preview.27 |

  On an older Rex those features are left out and the rest works.

CI tests against OMP 19.4.1.

## Install

From the [`trozzelle/omp-plugins`](https://github.com/trozzelle/omp-plugins) marketplace:

```bash
omp plugin marketplace add trozzelle/omp-plugins
omp plugin install omp-rex@trozzelle
```

Update with `omp plugin upgrade`. To refresh the catalog right away, run `omp plugin marketplace update trozzelle`.

Or straight from git:

```bash
omp plugin install github:trozzelle/omp-rex#latest   # follow releases; update with: omp plugin upgrade omp-rex
omp plugin install github:trozzelle/omp-rex#v0.4.0   # or pin one release
```

Releases are listed on the [Releases](https://github.com/trozzelle/omp-rex/releases) page. A local checkout also works, with no build step and no runtime dependencies:

```bash
omp plugin link /path/to/omp-rex   # or for one session: omp -e /path/to/omp-rex
```

Then, inside OMP in a Rex pane, run `/rex setup` once (see [Resuming sessions](#resuming-sessions)).

## Usage

### Companion panes

The agent opens panes with `rex_pane` `spawn`, as a split beside your OMP pane, a new window or a floating pane. The panes it opens are its own: it can read, type into, wait on and close them. Panes you attach with `/rex watch` are read-only unless you allow writes, and the agent never closes them.

| Action | What it does |
| --- | --- |
| `spawn` | Open a pane running a command, optionally waiting until it is ready |
| `worker` | Open a pane running `omp` with a prompt, interactive or `omp -p` |
| `handoff` | Open a floating pane for you to use (`git rebase -i`, an MFA prompt, a debugger), wait for it to exit, then return focus to OMP |
| `wait` | Wait for a pane to exit, change status, listen on a port or print a matching line; several panes at once with `targets` |
| `read` | Read a pane's output: the last N lines, only what is new since the last read, or lines matching a pattern |
| `send` | Type text or keys. Refuses to type into a password prompt unless told to |
| `list`, `inspect` | Tracked panes with their process, exit code and ports; terminal input mode for one pane |
| `agents` | Agent Radar: agents in this session or on the whole server, blocked and failing ones first |
| `reset`, `clipboard` | Clear a pane's screen and scrollback; read text a program copied (OSC 52) |
| `layout` | Zoom, resize, float, dock, move, swap or park panes |
| `close` | Close a pane the agent opened |

`spawn`, `worker` and `agents` take `host` to work on another Rex host. A worker runs through your login shell, so your `PATH` and provider credentials apply. For local workers, pass `worktree: true` (or a branch suffix, plus optional `worktreeBase`) to isolate edits in a managed Git worktree (`omp-rex/<name>`); closing the worker pane keeps its worktree intact until you remove or prune it with `/rex worktrees`.

When every Rex app attached to the session is an iOS app, `spawn` and `worker` open windows instead of splits unless given a `placement`. `handoff` fails at once when no Rex app is attached, since nobody could see the pane; pass `allowDetached: true` to wait for one.

Every action and option is described in [docs/TOOLS.md](docs/TOOLS.md).

### Agent Radar

`/rex agents` opens an interactive Agent Radar overlay listing agents reporting their status to Rex (`--all` for every session, `--host` for another host), blocked and failing ones first — navigate with `j`/`k`, toggle blocked-only with `b`, refresh with `r`, peek inline with `p`, or focus with `Enter`/`f` (falls back to text when custom overlays are unavailable). `/rex focus <pane>` jumps to one, or opens a picker without a target.

To see blocked agents without asking, set `ambientRadar` to `"session"` or `"server"`. The status bar then shows other agents that are blocked or failing, and you get one notification per agent that becomes blocked.

### Watching your own panes

```text
/rex panes                       # tracked panes and the other terminals in this session
/rex watch <pane> [--writable] [--wake]
/rex unwatch <pane>
```

When a watched pane exits or reports a failure, OMP notifies you and the agent sees it on its next turn. With `--wake`, a failure starts a turn right away, with the last 40 lines of the pane's output. `--writable` lets the agent type into the pane. `--host <host>` watches a pane on another Rex host.

### Remote hosts and forwards

The agent's `rex_remote` tool lists the hosts configured on your Rex server (`rex hosts`; the plugin never edits them), opens URLs and files on your Rex client, forwards ports and copies files with `rex cp`. You get the same with commands:

```text
/rex hosts --check        # configured hosts and whether they answer
/rex open <pane>          # forward the pane's listening port and open it on your Rex client
/rex open <url-or-path>
/rex forward ls
/rex forward close <id>
```

Forwards opened by the agent or `/rex open` close when OMP exits. `/rex clean` closes them, along with every pane the agent opened.

### Layout presets

A preset is a window of panes described in `.omp/omp-rex.json` in your project:

```json
{
  "version": 1,
  "presets": {
    "dev": {
      "layout": {
        "split": {
          "direction": "horizontal",
          "before": { "pane": { "label": "api", "command": ["bun", "run", "api"], "ready": { "port": 3000 } } },
          "after": { "pane": { "label": "tests", "command": ["bun", "test", "--watch"], "wakeOnFail": true } }
        }
      }
    }
  }
}
```

`/rex layout dev` opens it and reports when each pane is ready; `/rex layout` alone opens an interactive preset browser with live ASCII split-tree previews. `/rex layout save <name> [--force]` snapshots the current Rex window's tiled split tree and pane directories into `.omp/omp-rex.json`. Presets run commands from your repository, so only you can launch or save one: the agent can list presets but not start them. The full format is in [docs/LAYOUTS.md](docs/LAYOUTS.md).

### Resuming sessions

When Rex restarts, it can reopen each `omp` session where it was, provided your Rex config trusts the command. `/rex setup` writes that rule to `~/.config/rex/omp.lua`, together with five Command Palette actions (jump to an agent, launch `omp` here, send a pane's output to `omp`, close a pane safely, and quote copied text to `omp`). It loads the file from `init.lua`, checks the config and reloads Rex. It shows the steps it will take and asks before changing anything; `--dry-run` only shows them.

Writing the rule by hand, customizing it, and upgrading from omp-rex 0.1: [docs/REX-CONFIG.md](docs/REX-CONFIG.md).

## Configuration

Settings are read from `~/.omp/agent/omp-rex/config.json` (or `$PI_CODING_AGENT_DIR/omp-rex/config.json`). Every field is optional.

| Setting | Default | What it does |
| --- | --- | --- |
| `sessionContext` | `true` | Tell the agent, on each interactive turn, about its pane, the session's other panes, attached Rex apps and unread pane events |
| `closeOwnedOnExit` | `false` | Close the panes the agent opened when OMP exits cleanly (forwards always close) |
| `defaultPlacement` | `"split-right"` | Where new panes open: `split-right`, `split-below`, `split-left`, `split-above`, `window` or `float` |
| `captureMaxLines` | `200` | Lines of output returned by `read`, `wait`, `handoff` and `worker` (`1`–`2000`) |
| `wakeCooldownMs` | `3000` | Minimum time between two `--wake` turns from the same pane (`0`–`300000` ms) |
| `autoRename` | `"block"` | Name the Rex pane (`"block"`) or session (`"session"`) after OMP's session title or active `/goal`; `"off"` disables it |
| `statusBar` | `true` | Show the `rex: N panes` indicator in OMP's status line |
| `paneWidget` | `"auto"` | Show a live above-editor summary of tracked panes (`"auto"` shows when panes or ambient issues are active, `"always"` keeps it visible, `"off"` hides it) |
| `ambientRadar` | `"off"` | Watch other panes for blocked agents: `"off"`, `"session"` or `"server"` |
| `ambientRadarIntervalMs` | `30000` | How often Ambient Radar polls when Rex can't stream events (`10000`–`300000` ms) |
| `shortcuts` | `{ "focus": "ctrl+alt+r", "blocked": "ctrl+alt+b", "widget": "ctrl+alt+w" }` | OMP keyboard shortcuts inside Rex (`focus` opens the pane picker; `blocked` jumps to the next blocked agent across sessions; `widget` toggles the live pane widget). Set any key to `false` or `"off"`, or `shortcuts: false` to disable all three |

Commands:

| Command | What it does |
| --- | --- |
| `/rex`, `/rex status` | Session, watcher, tracked panes, forwards, attached apps, settings and resume rule status |
| `/rex doctor` | Check the Rex server, config, terminfo, resume rule, Command Palette actions and `.omp/omp-rex.json`, with a fix for each problem |
| `/rex setup [--dry-run\|--apply]` | Install or repair the Rex config; `--apply` runs without asking |
| `/rex panes [--host <host> [--session <session>]]` | Tracked panes and untracked terminals; with `--host`, also works outside Rex |
| `/rex agents [--all] [--blocked] [--self] [--host <host> [--session <session>]]` | Interactive Agent Radar overlay (navigate, filter blocked, refresh, peek, focus; text fallback); with `--all` or `--host`, also works outside Rex |
| `/rex focus [<pane>\|--all]` | Jump to a pane, or pick one |
| `/rex peek [<pane>] [--lines N]` | Inspect a pane's trailing output in a scrollable inline overlay (press `r` to refresh, `f` to focus, `q`/`Esc` to close; falls back to bounded notification text when custom overlays are unavailable, or requires a UI channel) |
| `/rex widget [on\|off\|auto]` | Toggle or set the above-editor live pane widget for the current session |
| `/rex watch`, `/rex unwatch` | Attach or detach one of your panes (opens a picker without a target) |
| `/rex clean` | Close every pane the agent opened and every forward; watched panes stay |
| `/rex hosts [--check]` | Configured Rex hosts |
| `/rex open [<target>] [--url-only]` | Open a pane's port, a URL or a file on your Rex client (opens a picker without a target) |
| `/rex forward [ls\|close <id>\|close --all\|close --orphaned]` | List or close port forwards |
| `/rex layout [list\|save <name> [--force] [--description <text>]\|<preset>]` | Browse presets with split-tree preview, snapshot the current window (`save`), or launch a preset |
| `/rex worktrees [ls\|rm <name> [--force]\|prune]` | Inspect and safely remove or prune `omp-rex`-managed Git worktrees (protects dirty, unmerged, and active-pane worktrees by default) |
| `/rex rule`, `/rex lua` | Print or write (`--write`) the resume rule alone (`rule`) or with the Command Palette actions (`lua`) |

`/rex` commands report to you only; nothing goes into the conversation. Pane names, preset names and forward IDs tab-complete.

## Troubleshooting

Run `/rex doctor` first. Each warning comes with the command that fixes it.

- `rex_pane` is missing: OMP is not running in a Rex pane (`REX_BLOCK` is unset).
- `/rex status` reports rule drift after an upgrade from omp-rex 0.1: run `/rex setup`.
- A worker warns that it started without your profile: the Rex Server is older than preview.26.
- `/rex open` asks you to upgrade: the Rex CLI is older than preview.27. Forwarding a pane's port still works.
- `handoff` fails with `no_interactive_client`: no Rex app is attached to the session. Attach one, or pass `allowDetached: true`.

Report problems on the [issue tracker](https://github.com/trozzelle/omp-rex/issues), with the `/rex doctor` output.

## Development

```bash
bun install
bun run typecheck && bun test
bun run smoke:omp   # loads the extension in a real omp and checks the CLI flag catalog
```

Pushing a `vX.Y.Z` tag that matches `package.json` publishes a release: CI checks it, creates the GitHub release with the marketplace bundle, and moves `latest`. See [CONTRIBUTING.md](CONTRIBUTING.md), [CONTEXT.md](CONTEXT.md), [CHANGELOG.md](CHANGELOG.md), and [SECURITY.md](SECURITY.md) for contributor standards, domain terminology, release history, and security boundaries.

## License

MIT
