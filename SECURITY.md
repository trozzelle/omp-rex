# Security Policy

## Supported Versions

| Version | Supported |
| --- | --- |
| `0.4.x` (latest release) | Yes |
| `< 0.4.0` | No |

Security fixes land on `main` and the latest tagged `0.x` release.

## Reporting a Vulnerability

Please **do not** open a public issue for security vulnerabilities. Report privately through **GitHub Security Advisories** (Security > Advisories > Report a vulnerability) and include:

- what the issue is and its security impact;
- reproduction steps or the affected file and function;
- `omp --version`, `rex version`, OS/platform, and relevant `/rex doctor` output (with any secrets redacted).

We aim to acknowledge reports within 72 hours and coordinate a fix and advisory before public disclosure.

## Security Model & Boundaries

`omp-rex` runs inside your OMP process and delegates multiplexer actions to the local or configured remote `rex` CLI.

- **Untrusted repository presets (`.omp/omp-rex.json`):** Presets execute commands defined in a repository and are treated as untrusted input. They are read only as a regular file (`<= 256 KiB`), symlinks at `.omp` or the preset file are refused, commands must be explicit argv arrays (never shell strings), and `rex_pane` can only list presets—never launch them. Only the user can launch a preset via `/rex layout`.
- **Untrusted pane output & terminal metadata:** Captured terminal output, titles, working directories, and OSC 7501 status messages are treated as untrusted data. All UI lines strip ANSI escapes, C0/C1 control characters, and Unicode format/bidi characters; foreign untracked pane status text is redacted from tool responses; and `omp_send_tail` / `omp_quote_clipboard` strip ESC sequences before bracketed paste so pane output cannot break out of paste mode.
- **Target identity & close safety in `omp.lua`:** `omp_send_tail` and `omp_quote_clipboard` revalidate that the chosen target pane is still running live `omp` immediately before writing, failing closed if `omp` exited while prompting. `omp_confirm_close` fails safe on process-probe errors and checks all OSC 7501 records (root and children) before closing without confirmation.
- **Password prompt send guard:** `rex_pane send` probes terminal `input_mode` before typing literal text and refuses cooked-mode hidden input (`canonical && !echo`) unless `allowHiddenInput: true`.
- **Watched vs. owned panes:** Panes attached via `/rex watch` are read-only by default (writes require explicit `--writable`), and the agent can never close watched panes or the OMP pane itself.
- **URL and path validation (`rex_remote open`):** Only `http:` / `https:` URLs with a host or plain filesystem paths (never arbitrary URI schemes such as `file:`, `smb:`, `vscode:`, or `javascript:`) are forwarded to `rex open`.
- **Atomic config writes:** `/rex setup`, `/rex lua --write`, and `/rex rule --write` write Lua files atomically with mode `0600`, refuse symlinked Rex config directories or files, and validate via `rex config check --json` before calling `rex config reload`.
- **Resume trust rules:** `resume.trust.omp` pins the resolved `omp` binary path, restricts `--restore` paths under `~/.omp/agent/sessions`, and only keeps explicitly allowlisted flags and profile env vars.
