# Contributing to `omp-rex`

Thank you for your interest in contributing to `omp-rex`!

## Before You Start

Please read these project documents to understand `omp-rex`'s terminology, invariants, and workflow:

- [CONTEXT.md](CONTEXT.md) — Canonical terminology, component boundaries, and behavioral contracts.
- [AGENTS.md](AGENTS.md) — Engineering invariants, verification discipline, and PR review workflow.
- [SECURITY.md](SECURITY.md) — Security boundaries and private vulnerability reporting.
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) — Community standards.

## Development Setup

`omp-rex` has no build step and zero runtime dependencies. Development requires:

- [Bun](https://bun.sh) (`>= 1.4`) for running tests and TypeScript typechecking.
- Optional: [OMP (`oh-my-pi >= 19.3.0`)](https://github.com/can1357/oh-my-pi) on `PATH` to run `bun run smoke:omp`.
- Optional: [Rex](https://www.superlogical.com/rex) CLI on `PATH` with a reachable Rex server (`rex do -e "return 1" --autostart=false --timeout 3s` succeeds) to run the live Rex Lua 5.1 execution tests in `tests/rex-lua.test.ts` (skipped automatically when the probe fails).
- Optional: `shellcheck` and `actionlint` for script and workflow linting.

```bash
bun install
```

## Testing & Verification

```bash
# Strict TypeScript check
bun run typecheck

# Full unit, integration, and (when rex is installed) live Lua 5.1 test suite
bun test

# Marketplace-layout load smoke in real omp + CLI flag catalog check
bun run smoke:omp

# Script and workflow linters (matching CI)
shellcheck scripts/omp/smoke-load.sh
actionlint .github/workflows/*.yml
```

To test a local checkout interactively inside Rex without touching your global plugin install:

```bash
omp --no-extensions -e /path/to/omp-rex
```

## Pull Request Guidelines

1. **Branching:** Never commit directly to `main`. Create a typed branch from `main` (e.g., `feat/<topic>`, `fix/<topic>`, `refactor/<topic>`, `test/<topic>`, `docs/<topic>`).
2. **Conventional Commits:** Use `<type>(<scope>): <summary>` or `<type>: <summary>` for commit messages and PR titles (`feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert`; optional lowercase scope `[a-z0-9._/-]+`). Commit messages follow this convention and CI enforces it on PR titles.
3. **Zero runtime dependencies:** Do not add runtime `dependencies` to `package.json` or import `@earendil-works/pi-tui`.
4. **Tests & docs:** Add unit/integration tests for new behavior and update [README.md](README.md), [CONTEXT.md](CONTEXT.md), and `docs/` (`TOOLS.md`, `LAYOUTS.md`, `REX-CONFIG.md`) when behavior, options, or commands change.
5. **Honest verification reporting:** Mark each affected verification surface as **`verified`** (with exact commands) or **`unrun`** (with reason) in your PR description.
6. **Licensing:** By contributing to `omp-rex`, you agree that your contributions will be licensed under the repository's [MIT License](LICENSE).
