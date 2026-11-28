# Architecture governance

## Current state

- Baseline: `main` at `2ba24496` (`perf(native): port knowledge and runtime hot paths`). Work is performed on isolated branch `codex/architecture-governance` in a Git worktree.
- Existing local state preserved: the primary checkout has an untracked `.fast/` directory; it is not part of this worktree or this change.
- Repository map (initial, not exhaustive): `packages/redtrace-engine` owns the TypeScript host, SQLite/FGS persistence (`src/store.ts`), scheduling (`src/scheduler.ts`), configuration, and HTTP APIs. `packages/redtrace-dsh` owns the DSH/Agent runtime and Cordis tool/plugin integration. `packages/redtrace-engine/compat` composes the host with runtime capabilities. Rust helpers live under `packages/redtrace-engine/src/native`; the UI is served from `static/`; `vendor/` contains upstream runtime code.
- State ownership: project/graph persistence is centered on Engine `Store`; work admission and dispatch are centered on `Scheduler`; Agent execution remains in DSH. This ownership summary comes from current code and project documentation; runtime/plugin edges still need a complete trace.
- Build and test map: Engine `check`/`test` scripts are in `packages/redtrace-engine/package.json`; DSH tests and root DSH build/test commands are in `packages/redtrace-dsh/package.json` and root `package.json`. CI currently runs npm-based installs/builds/tests across Node 24/26 and supported OSes. No `.codegraph/` index is present.

## Findings and completed batches

1. **Completed — remove an API type back-edge.** `config-api.ts` imported `ProbeModel` from the `index.ts` composition root, while `index.ts` imports `configRoutes`. The type is now owned and exported by `config-api.ts`; the package root re-exports it, preserving the public type name. No runtime behavior changes.
2. **Completed — prevent composition-root back-edges.** `test/architecture.test.ts` checks static imports, re-exports, and dynamic imports in Engine source modules so the package `index.ts` remains an outward-facing composition root. This guard covers the demonstrated defect, not all package layering.
3. **Completed — map and constrain direct Engine → DSH source dependencies.** Engine directly imports only the shared roles, tool-domain, and task-plugin modules; an AST test guards this allowlist. DSH-to-Engine host/plugin/native bridges are documented separately but not yet fully traced. See `BOUNDARIES.md`.
4. **Source-of-truth review needed.** Role and tool vocabularies appear in TypeScript, the UI, and Rust. Some values may represent UI labels, native capability names, or legacy compatibility; compare semantics and persisted/API contracts before consolidating.
5. **Toolchain decision needed.** Root `package.json` declares pnpm, while root CI and tracked lockfiles use npm. This is an operational policy choice, not a safe incidental refactor.
6. **Complexity hotspots to inspect by ownership seam, not file length:** Engine `store.ts`, DSH `plugins.ts`, Engine `operations.ts` and `capability-verbs.ts`.

## Verification ledger

- Baseline Engine type check passed in the primary checkout. In the isolated worktree, the first check could not find `tsc`; after linking the already-installed local dependency directories and DSH build output into the disposable worktree, the unchanged baseline check passed.
- Batch 1: `npm run check --prefix packages/redtrace-engine` passed (`tsc --noEmit`); `git diff --check` passed. Runtime tests were not run because this change only relocates a type alias and preserves the public root export.
- Batch 2: `npm run check --prefix packages/redtrace-engine` passed (`tsc --noEmit`); `node --test packages/redtrace-engine/test/architecture.test.ts` passed (1/1); `git diff --check` passed. The focused test was run directly rather than invoking the suite's native-build pretest.
- Batch 3: `npm run check --prefix packages/redtrace-engine` passed (`tsc --noEmit`); `node --test packages/redtrace-engine/test/architecture.test.ts` passed (2/2); `git diff --check` passed. The enforcement covers literal module references in Engine `.ts` source, not dynamic paths stored as plugin data.

## Scope limits

The initial scan is a high-level map, not proof of a complete runtime dependency graph. Dynamic imports, managed plugin loading, Rust catalog consumers, UI semantics, persisted data and external API contracts require targeted follow-up before larger migrations.
