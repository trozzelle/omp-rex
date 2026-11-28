# omp-rex

An OMP extension connecting `oh-my-pi` interactive sessions to the Rex terminal multiplexer via Program Resume (OSC 7577), Rex trust rules, pane context injection, and `/rex` diagnostics.

## Language

**Program Resume**:
The OSC 7577 reporting lifecycle by which an interactive OMP session tells Rex the exact command and working directory needed to reopen it after a server restart.
_Avoid_: Session restore (Rex's broader server feature), resume controller

**Process Ledger**:
The process-lifetime singleton on `globalThis[Symbol.for("omp-rex")]` holding the scrubbed `OSC7577_TOKEN`, launch snapshot, monotonic timestamp, and live report state across OMP `/reload`.
_Avoid_: Global state, app state, extension state

**Rex Trust Rule**:
A `resume.trust.omp` rule in Rex's Lua configuration specifying the allowed resume command, launch flags, and directories Rex trusts when restoring OMP.
_Avoid_: Resume config, Lua snippet, policy

**Resume Record**:
A per-PID entry held by Rex Server from an accepted OSC 7577 report (or `detect` rule), carrying `chosen`, `trusted`, `rule`, and any `untrusted_reason`.
_Avoid_: Server state, trust record

**Rex Diagnostics**:
The UI-only `/rex` command surface inspecting Program Resume status, live Resume Records, and Rex Trust Rule drift without writing to the conversation transcript.
_Avoid_: Status formatter, debug command

**Rex Session Context**:
The deterministic `REX_BLOCK` pane note appended to the agent's system prompt on top-level interactive turns so `rex` commands target the current pane.
_Avoid_: Prompt injection, pane metadata

**Flag Catalog**:
The single-source OMP CLI flag specification (`OMP_FLAG_SPECS`) and arity-aware launch-argument policy governing which launch flags are kept, dropped, or refused when constructing a resume command or generating a Rex Trust Rule.
_Avoid_: Arg parser, CLI config, flag map

