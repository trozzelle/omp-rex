# omp-rex

A plugin that connects [OMP (`oh-my-pi`)](https://github.com/can1357/oh-my-pi) to the [Rex](https://www.superlogical.com/rex/docs/) terminal multiplexer, implementing the [Program Resume Protocol](https://www.superlogical.com/rex/docs/build/program-resume) (OSC 7577).

- It tells Rex how to reopen each OMP session, so your sessions come back in the same panes after the Rex server restarts.
- It tells the agent which Rex pane it is running in, so `rex` commands the agent runs act on that pane by default.
- It adds a `/rex` command that shows whether resume is working and, if it isn't, why.

Requires OMP v19.1.0 or later. In a terminal that doesn't support the protocol, the plugin does nothing.

## Install

From the `trozzelle/omp-plugins` marketplace:

```bash
omp plugin marketplace add trozzelle/omp-plugins
omp plugin install omp-rex@trozzelle
```

Or load a local checkout directly. There is no build step and there are no runtime dependencies:

```bash
omp -e /path/to/omp-rex
```

## Set up the Rex trust rule

Rex only relaunches programs it has a trust rule for, and it doesn't ship one for OMP yet. This is a one-time setup.

1. Inside OMP, run:
   ```text
   /rex rule --write
   ```
   This saves the rule to `~/.config/rex/omp-resume.lua` (or under `$XDG_CONFIG_HOME/rex` if you set that).
2. Load it from `~/.config/rex/init.lua`:
   ```lua
   require("omp-resume")
   ```
3. Check and reload the Rex config. `rex config check` should list `omp` under `resume rules`:
   ```bash
   rex config check && rex config reload
   ```

To confirm it worked, send a message in an OMP session and then run `/rex`. The output should include a line starting with `Rex server record: trusted`.

### Customizing the rule

The rule lists every OMP launch flag and whether Rex keeps or drops it when relaunching. Put your changes in `init.lua` after the `require` line. Rex applies settings in order, so a change placed before the `require` is replaced by the generated rule. Don't edit `omp-resume.lua` itself, because `/rex rule --write` overwrites it.

To stop `--yolo` from carrying over to a resumed session:

```lua
rex.set("resume.trust.omp.flags.--yolo", "drop")
```

To resume OMP only in certain project directories:

```lua
rex.set("resume.trust.omp.dir", { "~/code", "~/Development" })
```

Run `rex config check` to see the resulting rule, then `rex config reload`. Rex's [Resume Rules](https://www.superlogical.com/rex/docs/customize/resume-rules) page covers everything a rule can do.

A plugin update can add flags to the rule. When `/rex` shows a `Rule drift` line, run `/rex rule --write` again and reload Rex.

## What gets resumed

Rex relaunches a session with `omp --resume <session-id>` plus most of the flags you started it with, such as the model, thinking level, approval mode, profile, and extensions. Flags that pick a session (`--continue`, `--resume`, `--fork` and similar) are left out, since the resume command already names the session. A prompt given on the command line is not replayed.

A session is not resumed if it was started:

- non-interactively or without a saved session (`--print`, `--no-ui`, `--no-session`),
- with `--api-key`,
- with a flag the plugin doesn't recognize, or
- with an OMP profile or config environment variable set, unless you allow it (see `allowEnvVars` below).

A new session becomes resumable after its first turn, because OMP doesn't save a session to disk before then.

Only sessions that are still running when the Rex server stops are resumed. If you quit OMP first, or Rex can't resume a session, the pane comes back as a plain shell in the same directory.

## Commands

| Command | What it does |
| --- | --- |
| `/rex` | Shows the current status: the Rex pane, the active trust rule, the last resume command sent to Rex, and whether Rex trusts it. |
| `/rex rule` | Prints the trust rule so you can paste it into your Rex config yourself. |
| `/rex rule --write` | Saves the trust rule to `omp-resume.lua` in your Rex config directory. |
| `/rex rule minimal` | Prints a stricter rule that carries over no launch flags. Sessions started with most extra flags are then not resumed. Combine with `--write` to save it. |
| `/rex report` | Re-reads the Rex rule and sends the resume command again. Useful after you edit the rule. |

The output of `/rex` is shown only to you. It is not added to the conversation.

## Configuration

Configuration is optional. Create `~/.omp/agent/omp-rex/config.json` and restart OMP:

```json
{
  "resumeMode": "resume",
  "sessionContext": true,
  "allowEnvVars": []
}
```

| Field | Default | Description |
| --- | --- | --- |
| `resumeMode` | `"resume"` | `"resume"` reopens the session at an idle prompt. `"restore"` also continues an interrupted turn and its subagents. |
| `sessionContext` | `true` | Adds the note about the current Rex pane to the system prompt. Set to `false` to turn it off. |
| `allowEnvVars` | `[]` | Environment variables that are safe to rely on when resuming. By default a session launched with `OMP_PROFILE`, `PI_PROFILE`, `PI_CODING_AGENT_DIR`, `PI_CONFIG_DIR`, or `PI_CONFIG_FILES` set is not resumed, because Rex relaunches it from a new shell that may not have them. List the ones you export from your shell startup files. |

If you set `PI_CODING_AGENT_DIR`, the config file lives at `$PI_CODING_AGENT_DIR/omp-rex/config.json` instead.

## Limitations

- Rex does not resume programs on Windows or when running as root.
- OMP has to be started directly from your shell in a Rex pane. Resume doesn't work inside `tmux`, `screen`, or `script`, or under a wrapper that isn't a shell, such as a sandbox.
- Rex relaunches programs through your shell, which must be one it supports (bash, zsh, fish, nushell, and most POSIX shells).
- Rex stores resume commands in plain text, in a file only you can read. Inline `--system-prompt` and `--append-system-prompt` text is stored with them, and a long prompt can push the command past the protocol's 2048-byte limit, in which case the session isn't resumed. Use `--system-prompt-template` instead.
- A resumed session gets the flags it was launched with. If you start with `--yolo` and tighten approvals during the session, the resumed session starts with `--yolo` again. Drop the flag in your rule to prevent this (see [Customizing the rule](#customizing-the-rule)).

Rex's [Session Restore](https://www.superlogical.com/rex/docs/features/session-restore#when-a-program-doesnt-resume) page lists every case where a program is not resumed.

## Troubleshooting

Run `/rex` and check these lines:

| Line | Meaning |
| --- | --- |
| `Rex rule: none detected` | The trust rule isn't loaded. Follow [Set up the Rex trust rule](#set-up-the-rex-trust-rule). |
| `Rex server record: UNTRUSTED (...)` | Rex received the resume command but won't run it. The reason is in parentheses and explained below. |
| `Last report: none (...)` | Nothing was sent to Rex. The reason is in parentheses, for example `deferred_until_session_on_disk` (send a first message), `refused_flag:--api-key`, or `env_override_set:OMP_PROFILE`. |
| `Warning: nested terminal` | OMP is running inside `tmux`, `screen`, or `script`, so resume doesn't work. |

Reasons Rex gives for an untrusted record:

| Reason | What to do |
| --- | --- |
| `no_rule` | The trust rule isn't loaded. Run `rex config check` and look for `omp` under `resume rules`. |
| `flag_not_listed`, `flag_value`, `flags_differ` | The rule doesn't match the flags OMP was started with. Run `/rex rule --write`, reload Rex, then run `/rex report`. |
| `dir_not_allowed` | OMP is running outside the directories your rule allows. |
| `wrapped`, `program_differs` | OMP wasn't started directly from your shell as `omp`. |
| `config_incomplete` | `init.lua` has an error. Run `rex config check` to find it. |

Rex's [Resume Rules](https://www.superlogical.com/rex/docs/customize/resume-rules#debugging) page lists every reason.

## Development

```bash
bun install
bun run typecheck
bun test
bun run smoke:omp
```

`smoke:omp` loads the plugin in the `omp` on your `PATH` and checks that every flag in `omp --help` is known to the plugin.

## License

MIT
