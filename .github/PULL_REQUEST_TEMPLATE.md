## Summary

<!-- Briefly describe what this PR changes and why. -->

## Verification

Explicitly mark each affected surface as **`verified`** (with exact commands) or **`unrun`** (with reason):

| Check | Status | Details |
| --- | --- | --- |
| Typecheck (`bun run typecheck`) | `verified` / `unrun` | |
| Unit & integration tests (`bun test`) | `verified` / `unrun` | |
| Real OMP load & flag check (`bun run smoke:omp`) | `verified` / `unrun` | |
| Script & workflow lint (`shellcheck`, `actionlint`) | `verified` / `unrun` | |
| Live interactive OMP TUI / Rex behavior | `verified` / `unrun` | |

## Checklist

- [ ] Commit messages and PR title follow Conventional Commits (`<type>(<scope>): <summary>` or `<type>: <summary>`).
- [ ] `package.json` keeps zero runtime `dependencies` and no `@earendil-works/pi-tui` imports were introduced.
- [ ] Outside-Rex (`REX_BLOCK` unset) and subagent (`ctx.agent?.kind === "sub"`) isolation remain intact.
- [ ] `bun run typecheck` and `bun test` pass cleanly.
- [ ] Documentation (`README.md`, `CONTEXT.md`, `docs/`, `CHANGELOG.md`) updated where behavior, options, or commands changed.
