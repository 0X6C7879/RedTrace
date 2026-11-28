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
4. **Completed — remove the Worker-role UI duplicate.** `/worker-config` now returns canonical `role_groups`; worker role choices and timeout sections in `static/index.html` derive their values from this field. Historical Planner/Worker/Reporter reporting remains intentionally distinct.
5. **Remaining source-of-truth review.** Tool-domain catalog is owned by native `domain-catalog.json` and consumed by TypeScript; Rust mission-role vocabulary and historical UI labels still need semantic/contract review before any consolidation.
6. **Toolchain decision needed.** Root `package.json` declares pnpm, while root CI and tracked lockfiles use npm. This is an operational policy choice, not a safe incidental refactor.
7. **Complexity hotspots to inspect by ownership seam, not file length:** Engine `store.ts`, DSH `plugins.ts`, Engine `operations.ts` and `capability-verbs.ts`.
8. **Completed — extract the pure Store audit projection.** `conversationAuditEvents` and its event-kind allowlist now live in `audit-projection.ts`; Store keeps the compatibility re-export and all persistence/mutation responsibilities.
9. **Pending decisions recorded.** Root package-manager migration and Node support-range centralization are documented as explicit follow-ups; no lockfile, CI, or runtime policy was changed.
10. **Completed — remove duplicate operation terminal status list.** `capability-verbs.ts` now consumes `terminalTasks` exported by `operations.ts` rather than copying the four terminal values. Agent verbs/adapters and backend execution remain separate because they have distinct contracts. No task lifecycle, storage, or API behavior was changed.

## Verification ledger

- Baseline Engine type check passed in the primary checkout. In the isolated worktree, the first check could not find `tsc`; after linking the already-installed local dependency directories and DSH build output into the disposable worktree, the unchanged baseline check passed.
- Batch 1: `npm run check --prefix packages/redtrace-engine` passed (`tsc --noEmit`); `node --test packages/redtrace-engine/test/config-api.test.ts` passed (2/2). The latter required temporary links to ignored local build outputs and installed dependencies in the worktree; those links were removed. `git diff --check` passed.
- Batch 2: `npm run check --prefix packages/redtrace-engine` passed (`tsc --noEmit`); `node --test packages/redtrace-engine/test/architecture.test.ts` passed (1/1); `git diff --check` passed. The focused test was run directly rather than invoking the suite's native-build pretest.
- Batch 3: `npm run check --prefix packages/redtrace-engine` passed (`tsc --noEmit`); `node --test packages/redtrace-engine/test/architecture.test.ts` passed (2/2); `git diff --check` passed. The enforcement covers literal module references in Engine `.ts` source, not dynamic paths stored as plugin data.
- Batch 4: `npm run check --prefix packages/redtrace-engine` passed; the architecture and config API tests passed (4/4), including the `/worker-config` `role_groups` contract. Playwright at `http://127.0.0.1:63130` (1365×900) passed the LLM → 新增 Worker role-checkbox flow and the 设置 timeout-section flow; all three canonical roles appeared and were checked, with zero page errors. Screenshot: `/tmp/redtrace-worker-role-options.png`. The Engine-only fixture returned one unrelated `404 /__redtrace/plugins` because the DSH plugin host was not mounted; that path is registered by DSH. Browser plugin was unavailable, so Playwright was used. `git diff --check` passed.
- Batch 5: `npm run check --prefix packages/redtrace-engine` passed; targeted architecture, audit, and workbench tests passed (24/24); `git diff --check` passed. The temporary links to ignored dependencies/native/DSH build outputs were removed after verification.
- Batch 6 baseline: `node --test packages/redtrace-engine/test/capability-verbs.test.ts packages/redtrace-engine/test/operations-unattended.test.ts` passed (3/3) before the change. It used temporary symlinks to the primary checkout's ignored `node_modules` directories.
- Batch 6 after change: the same focused tests passed (3/3). `npm run check --prefix packages/redtrace-engine` initially reported four missing `redtrace-dsh/lib/loader.js` imports because the worktree had no DSH build output; after temporarily linking the existing primary-checkout `packages/redtrace-dsh/lib`, Engine type-check passed. `git diff --check` passed. Temporary links were removed after verification.

## Scope limits

The initial scan is a high-level map, not proof of a complete runtime dependency graph. Dynamic imports, managed plugin loading, Rust catalog consumers, UI semantics, persisted data and external API contracts require targeted follow-up before larger migrations.
