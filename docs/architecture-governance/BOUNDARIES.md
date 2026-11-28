# Initial package-boundary map

This is a source-backed first pass. It records direct TypeScript dependencies and declared runtime bridges, not a complete runtime graph.

## Engine source → DSH source

Engine currently imports exactly these DSH source modules:

| Module | Ownership and Engine use |
|---|---|
| `packages/redtrace-dsh/src/roles.ts` | Canonical project-mode and fixed-role semantics used by Engine configuration, scheduling, persistence, reporting, and routing. |
| `packages/redtrace-dsh/src/tool-domains.ts` | Canonical mapping and tool-schema behavior used by Engine configuration migration, validation, and audit views; the domain catalog itself is `packages/redtrace-engine/src/native/src/runtime/domain-catalog.json`. |
| `packages/redtrace-dsh/src/task-plugins.ts` | Canonical session-scoped plugin descriptors consumed by DSH plugin loading and Engine task-plugin schema validation. |

`packages/redtrace-engine/test/architecture.test.ts` guards these as the only direct Engine-source → DSH-source imports. This intentionally preserves the existing authorities instead of cloning the definitions or moving files for visual symmetry. A change to these boundaries requires updating the map and decision, not expanding the allowlist casually.

## DSH runtime → Engine-owned capabilities

The production integration is composed in `packages/redtrace-engine/compat/cordis.mjs`, not by loading every DSH catalog path as a host plugin:

- `PluginManager.MANAGED` in `packages/redtrace-dsh/src/plugins.ts` separates a displayable `modulePath` from an executable `module`. The catalog view exposes `modulePath`, but `mountManaged()` mounts only `entry.module`; entries with no module are status/gating entries and do not create a host-plane fiber. In particular, the Engine-owned `redtrace-critical-events` and `redtrace-knowledge` paths are not proof that those Engine modules are dynamically imported by `PluginManager`.
- Cordis creates the `PluginManager`, injects an `engineScheduler` handle, boots the manager, and executes DSH tasks through `mountExecutionTools()`. The DSH `redtrace-scheduler` plugin starts/closes the injected Engine scheduler. Engine still owns the dispatch loop.
- Capability gates are read at their actual consumers: `runner.ts` reads `featureAvailable` for knowledge access, and Cordis passes the `redtrace-critical-events` state to `graphUpdate()` for mid-run critical notices. Session tool stacks are mounted per Execute agent; this is distinct from host-managed plugin fibers.
- `loader.ts` chooses `REDTRACE_CODE_ROOT` for `vendor/deepseek-harness/` and `packages/redtrace-dsh/lib/` paths, and `REDTRACE_SOURCE_ROOT` for other repository paths. Web Search is a further explicit exception: `execution-tools.ts` loads the Engine-installed `dsh-web-search-free` build by package-relative path.
- DSH `spill.ts` and `tool-domains.ts` load the same Engine-owned `redtrace_native.node` via relative paths. `tool-domains.ts` also reads the Rust-owned `domain-catalog.json`; `scripts/build-native.mjs` validates the native build surface.

Existing tests cover the loader's split roots, plugin ordering/status, session tool mount/dispose, and selected native lifecycle/domain behavior. They do not establish that every `MANAGED.modulePath` is a loadable runtime module: some paths are display-only or are gated elsewhere. Do not add a blanket path-loadability assertion without preserving that distinction.

These bridges are real dependencies and currently make the package boundary host-integrated rather than independently publishable. The trace covers the principal host/session/native paths, not every generated path or dynamic consumer; a direct-import allowlist does not police these string-based edges.

## UI state and role configuration

- Persisted project/configuration state is owned by Engine APIs and `Store`/`Configuration`; the Alpine UI holds view selection, filters, selected items, and edit drafts. The confirmed browser-persistent preference is side-panel width (`static/index.html` `loadSidePanelWidth`/`saveSidePanelWidth`).
- `GET /worker-config` serves `Configuration.snapshot()` and is consumed by `static/index.html` `loadWorkerConfig()` → `applyWorkerSnapshot()`. `GET /console/tools` separately supplies `roleGroups` to the tool-permission UI in `static/console.js`.
- Worker role choices and task-timeout sections now derive from the configuration snapshot's `role_groups`, sourced from DSH `MODE_ROLES`; older Planner/Worker/Reporter labels remain historical display concepts, not configurable roles.
- API wrappers in `static/index.html`, `static/capabilities.js`, `static/audit.js`, and `static/operations.js` target different route/error semantics. Do not merge them solely because they all issue HTTP requests.

## Configuration and environment ownership

- `packages/redtrace-engine/src/config.ts` is the authority for configuration parsing, normalization, secret-at-rest handling, commits, and snapshots. `config-api.ts` validates request shapes and delegates writes to `Configuration`; it is not a second configuration model.
- `scripts/run-redtrace-node.mjs` imports `BRAVE_API_KEY` into the same `raw.common_env` path. DSH `src/domain.ts` owns the single `applyCommonEnv()` forwarding implementation for Worker shells, invoked during the Cordis refresh flow and covered by `packages/redtrace-dsh/test/common-env.test.mjs`.
- Engine `toolEnvironment()` and `knowledgeEnvironment()` intentionally differ: shell tools strip credential-shaped ambient variables and overlay explicit common environment, while knowledge lookup retains path/data lookup inputs and its query server performs its own credential stripping. `compat/console.mjs` redacts sensitive names for a different console-display boundary; similar regular expressions are not evidence of a shared policy.

Do not extract a cross-language sensitive-name helper or merge these environment builders without first preserving each boundary's threat and data-flow semantics.

## Role vocabulary across TypeScript and Rust

DSH `src/roles.ts` owns the current TypeScript `MODE_ROLES` contract and legacy role normalization. Rust `native/src/runtime/missions.rs` intentionally repeats the valid mode/role combinations at the N-API boundary before generating the Mission. The duplication is a boundary validation contract, not an internal copy that can be deleted without changing invalid-input behavior. `test/native-runtime.test.ts` now iterates the DSH role contract against the real Native Mission entry point and checks rejection of invalid/retired roles, preventing quiet drift without introducing code generation or a shared JSON layer.

Historical `planner`, `worker`, and `reporter` values remain meaningful in migration, persisted Step/report handling, or reporting/UI history. They are not current configurable mode roles; do not rewrite history/display concepts to match `MODE_ROLES`.

## Error and retry ownership

- Engine `src/model-recovery.ts` is the task-level recovery authority (`RECOVERABLE_MODEL_FAILURES`, classification, delay, and recovery-worker selection). Scheduler watchdog handling, Store planner retry state, and the project-stop guard consume that policy for different lifecycle decisions.
- Engine `src/models.ts` also defines provider-call `retryPolicy.retryableCodes`, consumed by compatibility-layer LLM polling. That policy covers pre-content failover (`RATE_LIMIT`, `SERVER`, `TIMEOUT`, `TRANSPORT`, `STREAM_CLOSED`, `EMPTY_RESPONSE`), while `compat/llm.mjs` separately decides broad cross-provider failover eligibility and which exhausted failures remain recoverable. `model-recovery.ts` covers completed task/run recovery, route rotation, backoff, and unknown-side-effect safeguards. DSH's vendored `llm-retry` mount remains below this Engine task boundary.
- Existing tests cover provider failover without replay, Worker recovery/route rotation, non-recoverable scheduling failures, planner backoff/reset, and project-stop blocking on recoverable work. These policies intentionally differ; no duplicate recovery policy was found that is safe to delete now.

## Store extraction seam

`Store` remains the authority for SQLite schema, transactions, graph/run mutations, and lifecycle invariants. Its pure `conversationAuditEvents` projection now lives in `src/audit-projection.ts`; `Store` re-exports that symbol for compatibility while `audit-api.ts`, `workbench.ts`, and `Store` use the canonical projection module directly. No database or transaction code moved.

## Operations task completion contract

`operations.ts` owns the terminal task status set (`terminalTasks`) used by queue waiters and lifecycle routes. Capability dispatch consumes that same set when deciding between a completed result and a pending-task response; it does not define a parallel list. Resource kinds remain owned by `operations.ts`, while Agent verbs/adapters and backend execution stay in their separate capability and execution modules.

`Scheduler` is exported from the Engine package root. Its optional fifth constructor argument `_criticalEnabled` is accepted but unused; the production critical-event gate is applied by Cordis at the `graphUpdate()` call site. Engine composition no longer passes an inert gate closure. The unused optional parameter remains to preserve the exported constructor signature for external callers.

## Not established yet

- Whether each plugin path can be expressed through a smaller stable host interface without a new forwarding layer.
- The complete graph of computed module loading, generated JavaScript, native linkage, and dependency package resolution.
- Whether any of these runtime bridges are redundant or part of an external/plugin contract.
