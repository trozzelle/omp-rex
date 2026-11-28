# omp-rex

[Rex](https://www.superlogical.com/rex/docs/) terminal multiplexer integration for [OMP (`oh-my-pi`)](https://github.com/can1357/oh-my-pi) v19.1.0+.

- **Program Resume Protocol (OSC 7577):** Reports OMP's session resume command (`omp --resume <uuid>` or `omp --restore <uuid>`) along with safe launch flags so Rex Server restarts bring OMP sessions back in the same pane.
- **Synced Rex trust rule generation:** Generates `rex.set("resume.trust.omp", ...)` from the same CLI flag catalog used by the reporter, and reads the active Rex rule (`rex config check --json`) so user customizations stay in sync.
- **Rex context awareness:** Deterministically informs OMP of its `REX_BLOCK` pane on every turn when running inside Rex.
- **`/rex` diagnostics:** Inspects token capture, active Rex rule, live `program_resume_records` trust status, and emits a one-time notice if a resume record is untrusted.

> **Note on Program Status (OSC 7501):** OMP v19.1.0+ already implements native root OSC 7501 (`terminal.programStatus`, enabled by default, reporting `app=omp`). `omp-rex` intentionally does not write to the root OSC 7501 record.

## Installation

### Via `trozzelle/omp-plugins` marketplace

```bash
omp plugin marketplace add trozzelle/omp-plugins
omp plugin install omp-rex@trozzelle
```

### Local checkout

`omp-rex` has zero runtime dependencies and loads directly via Bun without a build step:

```bash
omp -e /path/to/omp-rex
```

## Rex Trust Rule Setup

Rex does not ship a built-in `resume.trust.omp` rule yet. Until it does, add the generated rule to `~/.config/rex/init.lua`:

1. Inside OMP, run:
   ```text
   /rex rule --write
   ```
   This writes `~/.config/rex/omp-resume.lua` (mode `0600`). Or run `/rex rule` (or `/rex rule minimal`) to print the Lua snippet without writing a file.
2. Load it in `~/.config/rex/init.lua`:
   ```lua
   require("omp-resume")
   ```
3. Validate and reload Rex:
   ```bash
   rex config check && rex config reload
   ```

## `/rex` Commands

- `/rex` or `/rex status` — UI-only diagnostic summary (never added to conversation history): `REX_BLOCK`, `OSC7577_TOKEN` capture state, active Rex rule & drift warnings, last OSC 7577 report or skip reason, and live `program_resume_records` trust check for this PID.
- `/rex rule [full|minimal] [--write]` — Prints the `resume.trust.omp` Lua block (default `full`), or with `--write` saves `~/.config/rex/omp-resume.lua`.
- `/rex report` — Refreshes the active Rex rule cache and forces a fresh OSC 7577 report.

## Configuration

Optional JSON file at `~/.omp/agent/omp-rex/config.json` (respects `PI_CODING_AGENT_DIR`):

```json
{
  "resumeMode": "resume",
  "sessionContext": true,
  "allowEnvVars": []
}
```

| Field | Default | Description |
| --- | --- | --- |
| `resumeMode` | `"resume"` | `"resume"` reopens at the idle prompt (`omp --resume <uuid>`); `"restore"` also resumes an interrupted turn and subagents (`omp --restore <uuid>`). |
| `sessionContext` | `true` | Appends a deterministic `REX_BLOCK` context note to the system prompt in top-level interactive sessions (applied at next session start). |
| `allowEnvVars` | `[]` | Session/config env vars (`OMP_PROFILE`, `PI_PROFILE`, `PI_CODING_AGENT_DIR`, `PI_CONFIG_DIR`, `PI_CONFIG_FILES`) that you export in your shell startup files and want permitted for resume reporting. |

## Security Model & Known Limitations

- **Token scrubbing & real security boundary:** `omp-rex` reads `OSC7577_TOKEN` at module evaluation and immediately deletes it from `process.env`, `Bun.env`, and POSIX C `environ` (via `unsetenv` so OMP's native Rust shell/PTY does not inherit it). Note that processes spawned *before* extensions load (e.g. early MCP servers) or raw `Bun.spawn` calls using Bun's startup env snapshot may still see it, and unsandboxed tools can inspect process environments via OS APIs (`ps eww` / `/proc/<pid>/environ`). Scrubbing prevents accidental child reports; **Rex's `resume.trust.omp` rule and launch-cmdline cross-check are the real security control.**
- **Plaintext snapshots:** Rex stores saved resume commands in plain text (`0600`). `--api-key` is always refused. Inline `--system-prompt` / `--append-system-prompt` values trigger a status warning and may exceed OSC 7577's 2048-byte limit — prefer `--system-prompt-template`.
- **In-session approval tightening:** If OMP is launched with `--yolo` and tightened mid-session, Rex's launch-cmdline check prevents reporting a stricter flag. To prevent `--yolo` from returning after a restart, set `rex.set("resume.trust.omp.flags.--yolo", "drop")` in `~/.config/rex/init.lua`.
- **Lazy session persistence:** Brand-new OMP sessions are not written to disk until the first turn; `omp-rex` defers the initial OSC 7577 report until the session file exists on disk.
- **Shutdown behavior:** `omp-rex` never registers `SIGHUP`/`SIGTERM` listeners and never sends `clear=1` on shutdown; Rex drops exited PIDs automatically after ~2 seconds while preserving records across server restarts.
- **Nested terminals / Windows / root:** Rex disables program resume on Windows and as root, and silently drops reports inside nested multiplexers (`tmux`, `screen`, `script`).

## Development & Verification

```bash
bun install
bunx tsc --noEmit
bun test
bash scripts/omp/smoke-load.sh
```

## Roadmap

- **OSC 7501 child records for subagents:** Deferred until Rex renders child-record UI and OMP exposes a hook for OSC 133 `A` frame writes (currently OMP's OSC 133 `A` clears child `working` records with no extension hook to re-emit).
- **Interactive `/rex` config toggle subcommands:** Possible expansion (`/rex mode`, `/rex context`, etc.) if JSON config editing proves inconvenient.
- **Upstream native OSC 7577 stand-down:** Automatically stands down when OMP scrubs `OSC7577_TOKEN` natively in a future release.

## License

MIT
