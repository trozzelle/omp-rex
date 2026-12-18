# Layout presets

A project preset is a named window of panes described in `.omp/omp-rex.json` in your project directory. Presets run commands from your repository, so only you launch them: `/rex layout` is a slash command, and `rex_pane` can only list presets (`layout` with `op: "presets"`), never start one.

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

## Format

- `layout` is a tree of `split` nodes (`direction`, optional `ratio` from `0.1` to `0.9`, `before`, `after`) and `pane` nodes, at most 8 levels deep. A file holds at most 32 presets and a preset at most 16 panes. Panes are created in `before`-then-`after` order in one Rex window, so the window appears whole or not at all.
- A `pane` has a `label` (required) and optionally `command` (an argv array, never a shell string), `cwd` (relative to the project directory), `shell` (`login` by default, `interactive`, or `none`, which needs a `command`), `keepOpen` (default `true`), `wakeOnFail` and `ready`. Every pane is tracked as an owned pane.
- `ready` takes either a `port` (wait until the pane listens on it) or a `pattern` (wait until the pane prints a matching line; `ignoreCase` optional), never both, and waits up to `timeoutSeconds` (default 60). Checks run side by side. A pane that is not ready in time, exits or closes is reported and stays open and tracked, and the command result becomes a warning.
- `windowLabel` must be plain text: control characters are rejected, not stripped.
- The file is read only as a regular file of at most 256 KiB, and is refused when it or the `.omp` directory is a symlink.

## Commands

- `/rex layout` opens a picker over the presets in the OMP UI. Without the UI it lists them.
- `/rex layout list` lists the presets.
- `/rex layout <name>` launches one. Names match exactly first, then case-insensitively when that is unambiguous.

Tab completion offers `list` and the preset names. Switching or ending the OMP session cancels a launch that is still running: its ready checks stop (panes already created stay open), and a window Rex finishes creating afterwards is not tracked in the new session.

`/rex doctor` checks `.omp/omp-rex.json` along with the rest of the setup.
