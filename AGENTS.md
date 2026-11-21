# Cuenu

pnpm workspace (`apps/*`, `packages/*`). Docs and code comments are written in Japanese; keep that.

## Shell setup

- Node 24 and pnpm 12 are required. Agent shells may inherit an older Node from PATH; if `node -v` is not 24, prefix commands with
  `source ~/.nvm/nvm.sh >/dev/null; nvm use default >/dev/null;`.
- `pnpm install` writes to the pnpm store outside the workspace and needs network access, so it must run outside the sandbox.
  Inside it, it fails with "Failed to open the store operation lock".
- pnpm 12 allows build scripts via `allowBuilds:` in `pnpm-workspace.yaml` (`pnpm approve-builds <pkg>`).
  `onlyBuiltDependencies` has no effect.

## Commands (checked)

```bash
pnpm install --frozen-lockfile
pnpm typecheck                     # tsc in every package
pnpm test                          # vitest in every package
pnpm build                         # apps/web and apps/desktop (tsc + vite)
pnpm --filter @cuenu/core test     # one package
pnpm --filter @cuenu/core exec vitest run src/client/__tests__/sync.test.ts   # one file
pnpm --filter @cuenu/core exec vitest run <file> -t "<test name>"             # one test
```

There is no linter or formatter configured. Match the surrounding style.
CI (`.github/workflows/ci.yml`) runs `pnpm typecheck`, `pnpm test`, and `cargo check/test --locked` in `apps/desktop/src-tauri`.

## Decisions and pitfalls

- Breaking server API changes: consider `API_VERSION` in `packages/core/src/api.ts` and the server's `minClientApiVersion`. The Mac app checks compatibility at startup.
- IndexedDB schema changes need a migration in `@cuenu/core`; local records and the unsent queue must survive an update.
- The Tauri built-in updater is not used; updates go through Homebrew (`packaging/homebrew/cuenu.rb`).
- Do not change the Tauri `identifier` (`io.github.kzmcode.cuenu`); it moves the users' data location.
- `apps/server/wrangler.jsonc` `database_id` is the upstream D1. `pnpm setup:deploy` rewrites it for forks; don't commit a rewritten one here.
- `pnpm setup:dev` creates `apps/server/.dev.vars` (secrets). Don't read or commit it.
- Dev-only conveniences (local http, the browser bridge that keeps the token in localStorage) must stay out of release builds.

## Done means

- `pnpm typecheck` and `pnpm test` pass. If you touched `apps/desktop/src-tauri`, `cargo check --locked` passes too.
- Docs under `docs/` are updated when behavior or setup changes.
- Commit messages use Conventional Commits in English (`type(scope): summary`).
