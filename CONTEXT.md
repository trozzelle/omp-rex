# omp-rex

An OMP extension connecting `oh-my-pi` interactive sessions to the Rex terminal multiplexer via Program Resume (OSC 7577), Rex trust rules, pane context injection, and `/rex` diagnostics.

## Language

**Program Resume**:
The OSC 7577 reporting lifecycle (`ProgramResume` in `src/program-resume.ts`) by which an interactive OMP session tells Rex the exact command and working directory needed to reopen it after a server restart.
_Avoid_: Session restore (Rex's broader server feature), resume controller

**Process Ledger**:
The process-lifetime singleton (`ProcessLedger` in `src/process-ledger.ts`, stored under `PROCESS_LEDGER_SYMBOL` / `globalThis[Symbol.for("omp-rex.ledger.v2")]`) holding the scrubbed `OSC7577_TOKEN`, launch snapshot, monotonic timestamp, and live `ResumeReport` history across module re-evaluation.
_Avoid_: Global state, app state, extension state

**Rex Trust Rule**:
A `resume.trust.omp` rule (`RexTrustRule` in `src/rex.ts`) in Rex's Lua configuration specifying the allowed resume command, launch flags, and directories Rex trusts when restoring OMP.
_Avoid_: Resume config, Lua snippet, policy, active rule

**Resume Record**:
A per-PID entry (`RexResumeRecord` in `src/rex.ts`) held by Rex Server from an accepted OSC 7577 report (or `detect` rule), carrying `chosen`, `trusted`, `rule`, and any `untrusted_reason`. Distinct from the client-side `ResumeReport` recorded in the Process Ledger.
_Avoid_: Server state, trust record

**Rex Client**:
The boundary client (`RexClient` in `src/rex.ts`) wrapping the `rex` CLI and Lua rule files to query the active Rex Trust Rule and live Resume Records, detect rule drift, and render or write `omp-resume.lua`.
_Avoid_: Rex CLI wrapper, Rex helper, rule manager

**Boundary Ports**:
Narrow effect interfaces isolating process/filesystem reads (`HostPort`), atomic TTY OSC 7577 writes (`TerminalPort`), and `rex` subprocess execution (`RexProcessPort`) so core logic runs against in-memory adapters in tests without mocks.
_Avoid_: Mocks, fakes, service locators

**Rex Diagnostics**:
The UI-only `/rex` command surface (`src/rex-diagnostics.ts`) inspecting Program Resume status, live Resume Records, and Rex Trust Rule drift without writing to the conversation transcript.
_Avoid_: Status formatter, debug command

**Rex Session Context**:
The deterministic `REX_BLOCK` pane note (`src/rex-context.ts`) appended to the agent's system prompt on top-level interactive turns so `rex` commands target the current pane.
_Avoid_: Prompt injection, pane metadata

**Flag Catalog**:
The single-source OMP CLI flag specification (`OMP_FLAG_SPECS` in `src/cli-flags.ts`) and arity-aware launch-argument policy governing which launch flags are kept, dropped, or refused when constructing a resume command or generating a Rex Trust Rule.
_Avoid_: Arg parser, CLI config, flag map

