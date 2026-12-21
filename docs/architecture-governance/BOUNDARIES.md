# Architecture and runtime-boundary map

This map records source dependencies, state/query owners and the finite built-in runtime loading boundary. Source-cycle analysis, generated-module resolution and activated platform behavior are separate evidence; external user modules remain extension inputs.

## Engine source → DSH source

Engine currently imports exactly these DSH source modules:

| Module | Ownership and Engine use |
|---|---|
| `packages/redtrace-dsh/src/roles.ts` | Canonical project-mode and fixed-role semantics used by Engine configuration, scheduling, persistence, reporting, and routing. |
| `packages/redtrace-dsh/src/tool-domains.ts` | Canonical mapping and tool-schema behavior used by Engine configuration migration, validation, and audit views; the domain catalog itself is `packages/redtrace-engine/src/native/src/runtime/domain-catalog.json`. |

`packages/redtrace-engine/test/architecture.test.ts` guards these two modules as the only direct Engine-source → DSH-source imports. Engine no longer imports DSH's task-plugin catalog: retired per-Step `requires`/`plugins` declarations have no runtime consumer. DSH retains `task-plugins.ts` for its own plugin catalog. A change to these boundaries requires updating the map and decision, not expanding the allowlist casually.

## DSH runtime → Engine-owned capabilities

The production integration is composed in `packages/redtrace-engine/compat/cordis.mjs`, not by loading every DSH catalog path as a host plugin:

- `PluginManager.MANAGED` in `packages/redtrace-dsh/src/plugins.ts` separates a displayable `modulePath` from an executable `module`. The catalog view exposes `modulePath`, but `mountManaged()` mounts only `entry.module`; entries with no module are status/gating entries and do not create a host-plane fiber. In particular, the Engine-owned `redtrace-critical-events` and `redtrace-knowledge` paths are not proof that those Engine modules are dynamically imported by `PluginManager`.
- Cordis creates the `PluginManager`, injects an `engineScheduler` handle, boots the manager, and executes DSH tasks through `mountExecutionTools()`. The DSH `redtrace-scheduler` plugin starts/closes the injected Engine scheduler. Engine still owns the dispatch loop.
- Capability gates are read at their actual consumers: `runner.ts` reads `featureAvailable` for knowledge access, and Cordis passes the `redtrace-critical-events` state to `graphUpdate()` for mid-run critical notices. Session tool stacks are mounted per Execute agent; this is distinct from host-managed plugin fibers.
- `decide` remains a historical Run Activity and legacy projection value, but current claims/launches are `execute` or `plan`; `graphTools()` rejects independent Reason execution. Launch context therefore exposes only current-Step/project Hints, with Planner cursors and Native `graphUpdate()` notices remaining at their active owners. It no longer carries an empty channels parameter, decide-only root-Goal/cursor fields, or an unused string notice helper.
- `loader.ts` chooses `REDTRACE_DSH_ROOT` for `vendor/deepseek-harness/`, `packages/redtrace-dsh/lib/`, and Engine `node_modules/` paths, and `REDTRACE_SOURCE_ROOT` for other repository paths. This keeps generated/runtime dependencies with the DSH installation while project assets and user plugins remain source-root owned.
- DSH `spill.ts` and `tool-domains.ts` load the same Engine-owned `redtrace_native.node` via relative paths. `tool-domains.ts` also reads the Rust-owned `domain-catalog.json`; `scripts/build-native.mjs` validates the native build surface.

Existing tests cover the loader's split roots, plugin ordering/status, session tool mount/dispose, and selected native lifecycle/domain behavior. They do not establish that every `MANAGED.modulePath` is a loadable runtime module: some paths are display-only or are gated elsewhere. Do not add a blanket path-loadability assertion without preserving that distinction.

These bridges are real dependencies and currently make the package boundary host-integrated rather than independently publishable. The finite built-in loading inventory below covers executable targets separately from catalog labels; the direct-import allowlist does not police these string-based edges or external user modules.

`state().tasks` is the sole worker-tool identity source by Session ID. Host registers the complete RuntimeTask before native Agent activation and removes it after disposal; family tools resolve that exact task and use its Engine server. Missing/unknown/disposed Agent tasks fail explicitly. The test-only `REDTRACE_TASK_TYPE/PROJECT_ID/INTENT_ID/WORKER/SERVER` identity/server fallback is removed; catalog definition registration needs no live task. `executeDsh()` owns completion, conclude phase, Agent handle and cancellation through its existing local variables and AbortSignal; it no longer copies those values onto `RuntimeTask`. Native inbox message IDs and persisted Graph cursors own notification progress. Native message helpers stay in the original LLM/Session modules, loaded by Host/Core; shared state no longer copies them. No whole-task serialization or lifecycle compatibility fields are retained. See ADR 0021.

Domain owns shared state and MCP client lifecycle, accepting only `mcpConfigs`. It does not store launch configuration or require Engine/server/skills/workspace paths. Engine Host owns `options.root`, RuntimeTask server identity, snapshot refresh and execution/catalog skills paths. PluginManager manifest resolution and Spill retain their real `sessionRoot` requirements. `RuntimeSnapshot` and `/runtime/config` remain the hot-reload contract; there is no parallel launch-config copy. See ADR 0022.

### Verified host scheduler path

`profiles/redtrace/node.cordis.yml` loads Engine `compat/cordis.mjs`, which statically imports DSH `lib/plugins.js`; that module statically imports `./scheduler.js`. The manager's `redtrace-scheduler` entry holds this module object and passes the runtime configuration to it. `scheduler.apply()` starts the injected Engine scheduler and registers its close operation with the Cordis fiber. The catalog's `modulePath` does not load this module, and removing this plugin would remove a real lifecycle owner.

`build-dsh.sh` compiles DSH `src/` to `lib/` through `packages/redtrace-dsh/tsconfig.json`; the WSL path copies this output to the external runtime root, and `scripts/update-dsh.mjs` compiles the same sources in staging. The main checkout's existing `lib/scheduler.js` matched an in-memory ES2022 emit of the current source byte for byte; importing that output verified start, disposal/close, and missing-host rejection. This verifies this local generated module, not a full production boot or every deployment root.

This host path uses relative static imports from the actual Engine compatibility module. When launcher `codeRoot !== sourceRoot`, `scripts/run-redtrace-node.mjs` rewrites Engine profile paths to `codeRoot`, so its host scheduler and session/tool modules share the selected runtime's DSH `lib/`. Dynamic session/tool paths remain a separate loading boundary, with the same code owner.

### Bootstrap roots and generated runtime

- `packages/redtrace-engine/src/cli.ts` delegates to `scripts/run-redtrace-node.mjs`, which builds/checks the shared native addon before booting DSH. The launcher loads the boot package from `codeRoot`, reads the Cordis profile from `sourceRoot`, and sets `REDTRACE_SOURCE_ROOT` for DSH. At launch, `REDTRACE_DSH_ROOT` selects `codeRoot` and `REDTRACE_SOURCE_ROOT` selects `sourceRoot`; both default to the checkout containing the launcher.
- The profile's `name` paths compose upstream DSH services with Engine compatibility modules. When `codeRoot !== sourceRoot`, the launcher writes a managed Cordis profile: vendor and Engine paths both point into `codeRoot`. This is runtime-generated configuration, not a second tracked profile.
- `packages/redtrace-dsh/src/loader.ts` loads vendored DSH, compiled `packages/redtrace-dsh/lib/**`, and Engine `packages/redtrace-engine/node_modules/**` from `REDTRACE_DSH_ROOT`; other repository-relative paths, including user plugins, resolve from `REDTRACE_SOURCE_ROOT`. Its loader test covers these runtime/source path families, but not every deployment-root combination. `packages/redtrace-dsh/tsconfig.json` compiles `src/` to ignored `lib/`; production host imports use that generated output. `build-dsh.sh` selects Node types from the same DSH root, so clean split-root builds do not depend on checkout-local `node_modules`.
- User plugin modules are a separate dynamic seam: `PluginManager.resolveModule()` accepts any path inside its repository root, normalizes it to a repo-relative `module`, and passes it through the injected loader; it is not restricted to `plugins/`. The `plugins/` subtree controls uninstall file ownership, while the loader still selects its source/runtime root by path prefix. This is not the same contract as catalog `modulePath` metadata or generated DSH host modules; the current tests cover lifecycle and loading behavior, not an exhaustive source-to-built-path inventory.
- Session-scoped tool loading is separate from `PluginManager` host mounting: `execution-tools.ts` mounts DSH/vendor tool families per Execute scope and loads Web Search from `packages/redtrace-engine/node_modules/dsh-web-search-free/dist/index.js`. `PluginManager` does not host-mount entries merely because their catalog view has a `modulePath`; display-only role presets remain labels. `TASK_PLUGINS.modulePath`, however, is consumed by the session stack and is a real dynamic load path. The catalog view is not a complete load manifest.
- Execute tool visibility uses the canonical tool catalog, configured role/worker settings, and live adapter/plugin state. Step creation/update no longer accepts `requires` or `plugins` as declared fields, and no per-Step plugin selection is forwarded into DSH. Historical persisted JSON is left intact; no migration, compatibility selector, or special retired-field rejection is introduced.
- Cordis `executeDsh()` owns live graph/resource/verb registration through `setup.refreshLiveTools()`, called at setup and existing configuration/session/step/graph/followup boundaries. Batch52 removed request-time rebuilding because native ToolStep captures declarations before request hooks. Execution checks still enforce current availability. The unused registration helpers and discarded pre-setup factory call are removed. Engine initialization retains its `LegionStore`; actual setup retains knowledge metadata and table checks.
- The catalog has two additional display-only families: gate entries such as `redtrace-critical-events`, `redtrace-knowledge`, `redtrace-session-probe`, and `redtrace-pivot` have no host module and are consumed through feature checks or the execution stack; fixed-role presets expose `packages/redtrace-dsh/lib/{commander,general,soldier}.js` labels but are status/dispatch entries, not modules mounted by `PluginManager`. Those files are not required build artifacts, so a blanket catalog-path existence check would reject valid runtime state.
- `scripts/build-native.mjs` fingerprints Rust sources and builds/checks the single Engine addon at `packages/redtrace-engine/src/native/redtrace_native.node`. Engine consumers include audit/knowledge projections, planning guards, Legion missions, and the runner; DSH `spill.ts` and `tool-domains.ts` also load this artifact. The Rust-owned `native/src/runtime/domain-catalog.json` is read by DSH and embedded by Rust, so it is a cross-language source rather than a DSH-only file.
- `scripts/update-dsh.mjs` stages vendor, Engine and DSH packages, builds upstream host libraries plus DSH `lib/`, then tests with `REDTRACE_SOURCE_ROOT` and staged `REDTRACE_DSH_ROOT` before swapping in the verified runtime. This establishes the supported update path but does not prove every external deployment uses identical roots. `scripts/dsh-pnpm.mjs` uses the separate internal `REDTRACE_DSH_PACKAGE_ROOT` override for its vendor package working directory.
- LLM `probeModel()` registers its already-loaded adapter through Cordis with the current `name`/`inject`/`apply`; it no longer dynamically imports the adapter from the project/source root. Its isolated model service and child-fiber disposal still use the native Cordis lifecycle, and its vendor plugins still load from the runtime code root.

### Finite session paths and launcher/source/code roots

`execution-tools.ts` mounts `lib/spill.js`, the `TASK_PLUGINS` catalog supplies `lib/reverse.js`, and the Soldier-only family template expands to `lib/webshell.js` and `lib/c2.js`. Each has a corresponding DSH TypeScript source; `packages/redtrace-dsh/tsconfig.json` includes `src/**/*.ts` and emits `lib/`. The Batch52 external clean build contains these four outputs, all 49 finitely expanded session/Core/Domain/Spill/Reverse targets and all 37 inspected Host path references (the sets overlap). Eleven source/profile inputs match that build byte for byte. This is finite source/build-output evidence, not acceptance of every runtime stack or arbitrary user module. Role preset labels `lib/{commander,general,soldier}.js` have no mount requirement; `TASK_PLUGINS.modulePath` has a real session loader consumer.

Use `L` for the launcher's `runtimeRoot`, `S` for `REDTRACE_SOURCE_ROOT`, and `C` for `REDTRACE_DSH_ROOT`:

| Consumer | Selected root |
| --- | --- |
| Boot package, vendor dynamic modules, DSH session `lib/`, Engine Web Search dependency | `C` |
| Resources, ordinary user module paths, LeanREA Skill / native CLI | `S` (reserved loader prefixes still select `C`) |
| Profile's Engine compatibility modules and their relative static DSH imports | `C` (`S` already equals `C` when no rewrite is needed) |
| Native builder, native sources and Engine addon | `C` |

The default layout `L=S=C` and intended WSL layout `L=C≠S` remain unchanged. Batch54 reproduced a real failure with all three roots distinct: the old rewrite selected Host code from `L`, while session tools loaded from `C`, producing separate `state.js` module instances. A native Agent's Host task lookup succeeded but session `webshell_manage` failed before reaching its API. Engine paths now select `C`, making both lookups return the same task object and the native call succeed. The same-input external rollback restores the identity split and failure. Existing aligned and `C=S≠L` controls also passed. The launcher regression executes its real profile-generation flow with native build/boot replaced at their boundaries; the separate identity probe uses actual native Context/Agent and Host/session tools, not a full mixed-root Engine boot.

`C` denotes a complete runtime containing vendor, Engine, compiled DSH adapters and the existing `scripts/build-native.mjs`; WSL synchronization and update staging supply that layout. `S` owns project assets and user modules. Batch60 moves the launcher’s builder import to `C` and copies that same builder into update staging. With distinct physical L/S/C roots and only L’s addon missing, the real Engine now boots and serves four HTTP endpoints without invoking Cargo; the old launcher and executable rollback instead invoke L’s builder and exit 37. This macOS execution does not establish every arbitrary native/dependency/platform combination. No new root setting, runtime rejection, compatibility fallback or shared-state wrapper is introduced.

Batch69 extends that earlier inventory to all finite built-in load/mount targets and tracked profile rows. Its accepted external runtime has 37 loading/build/package owners identical to current source, and all 24 DSH source emits byte-match its generated JavaScript. The worktree's older ignored DSH `lib/` is preserved and is not used as current-source evidence. Local generated files remain build evidence, not a deployment guarantee.

### Current source graph and built-in loading closure (Batch69)

The current Engine/compat/DSH source graph contains 83 modules and 338 internal relative syntax edges, including explicit type imports; excluding those erased imports leaves 233 edges and no strongly connected cycle. Two syntax-level cycles cross explicit type-only edges: `store.ts` ↔ `legion-todos.ts` and `operations.ts` ↔ `pivot-runtime.ts`. They do not introduce runtime initialization cycles, so no type relocation or forwarding layer is justified. The remaining 27 relative edges leave this source set: 26 compatibility imports select generated DSH `lib/` modules, and Store imports upstream shell rendering source. The earlier recorded 199-edge counting policy cannot be reconstructed from its retained metadata. A matched scan of historical `1af65f91` instead gives 342 syntax/237 non-type edges versus the current 338/233; 199→233 is not evidence of dependency growth.

Mapping those 26 generated imports back to their byte-verified current source owners gives 364 relative syntax edges, or 259 after excluding explicit type imports, over the same 83 logical modules. This graph also has no runtime SCC and the same two type-containing syntax SCCs. Store's upstream shell rendering edge remains outside the owned-module graph; neither this aliasing nor successful module imports establishes a cycle-free transitive vendor graph.

| Loading family | Owner and observed boundary |
| --- | --- |
| Built-in Host/session/vendor modules | 85 finite load/mount expansions plus 10 tracked Cordis profile rows yield 66 distinct module targets. Every target imported successfully in its own subprocess on the macOS host, with empty stderr. This checks module definition resolution, not plugin activation or every transitive vendor cycle. |
| Computed boot/update leaves | CLI selects `scripts/run-redtrace-node.mjs`; the launcher selects the runtime's `scripts/build-native.mjs` and upstream `app-boot/lib/index.js`; DSH update selects the existing `scripts/update-dsh.mjs`. Root selection remains at those owners. |
| Shared Engine native addon | Eight source consumers resolve the same `redtrace_native.node`; `build-native.mjs` owns its fingerprint/build. Definition imports and prior real native lifecycle/root probes are distinct evidence. |
| Upstream native platform selection | `native/system/packages/entry/src/{index,flock}.ts` selects four declared POSIX platform packages and Linux glibc/musl paths. Subprocess owns lazy `node-pty`/`koffi` loads; Windows local filesystem owns its `koffi` branch. The accepted clean build loaded macOS arm64 PTY/FFI bindings and acquired a real external fixture lock without opening a PTY or executing platform FFI. |
| User plugins | `PluginManager.resolveModule()` → injected loader → `ctx.plugin()` is a public extension boundary. User modules may introduce their own imports; there is no finite repository-wide user-module graph to enumerate or restrict. |
| User Cordis profiles | Tracked profile rows belong to the finite inventory. Optional user patches, includes and bundle modules remain upstream app-boot/Cordis extension inputs. |

Loader/mount forwarding parameters receive the enumerated built-in targets or external extension inputs; they are not additional unidentified built-in modules. No generic runtime checker, plugin restriction or new CI scan is introduced. Windows/WSL execution, lazy native platform branches and transitive vendor-cycle analysis remain separate from the completed owned-source and finite module-resolution inventory.

The copied runtime used for the 66 definition imports omits the ignored POSIX `bin/system.node` artifact; definition evaluation does not trigger that lazy load. The accepted clean build contains the artifact and supplied the actual macOS lock probe above. This external fixture gap is not evidence of a production build failure or acceptance of unexecuted Linux/Windows branches.

## Task planning memory

`src/legion-todos.ts` owns Todo shape, completion/evidence validation and persistence in SQLite `commander_todos`, keyed by Project and Graph. `CommanderTodos` requires the owning `Store` and Project ID; no independent in-memory Todo store remains. Reading JSON produces a detached snapshot, and writing JSON isolates caller arrays without an additional clone. Runtime task planners, chat inspection, graph/workbench views, schema inspection and tests use that same implementation. TodoList stays outside FGS and does not create or schedule Steps.

`LegionStore.planningTodos()` caches wrappers over the same database; its Map contains no Todo data. Existing tool injection remains a reference to that same authority. Deleting those wrappers/parameters would expand caller changes without removing another business implementation, so this batch retains them.

## UI state and role configuration

- Persisted project/configuration state is owned by Engine APIs and `Store`/`Configuration`; the Alpine UI holds view selection, filters, selected items, and edit drafts. Small browser-persistent preferences/selections are listed below; they do not replace server-owned domain state.
- The graph UI consumes the current `/v2/projects/:project/graph` response directly; `project` and `fgs` reference the same object. `fgsSelection` owns node selection and Step actions read the selected native Step. A failed current-graph request reports its error and retains only the previous snapshot of that same graph; opening another graph clears the old canvas/data/log state. It never switches to the legacy project response. The old Intent canvas, synthetic Replay, client timeline generator and `nativeProject()` projection are removed. Server-side YAML/Timeline exports remain independent HTTP contracts.
- `GET /worker-config` serves `Configuration.snapshot()` and is consumed directly by `static/index.html` `loadWorkerConfig()` → `applyWorkerSnapshot()`. The bundled UI uses the current snapshot's arrays, model objects, polling configuration, and common-environment entries without a legacy-shape adapter. `GET /console/tools` separately supplies `roleGroups` to the tool-permission UI in `static/console.js`.
- Worker role choices and task-timeout sections now derive from the configuration snapshot's `role_groups`, sourced from DSH `MODE_ROLES`; older Planner/Worker/Reporter labels remain historical display concepts, not configurable roles.
- API wrappers in `static/index.html`, `static/capabilities.js`, `static/audit.js`, and `static/operations.js` target different route/error semantics. Do not merge them solely because they all issue HTTP requests.

### UI components and design tokens

- The UI uses Alpine, locally loaded Tailwind utilities, and view-specific scripts/styles rather than a separate shared component package. `static/index.html` owns the `redtraceApp()` composition root and combines `window.redtraceFgsView` and `window.redtraceWorkbench`; `fgs-view.js` owns the single canvas projection/style set. View styles live in `audit.css`, `operations.css`, `console.css`, `legion.css`, and `workbench.css`.
- `static/redtrace-theme.css` defines the `--rt-*` palette, font faces and the eight consumed `--ops-*` aliases scoped to `.operations-shell`. The sole product HTML loads it after `operations.css`, which owns view rules but no separate palette. The overwritten dark/light/contrast defaults and unused `--ops-surface-raised` alias are deleted after computed-style comparison. Tailwind `brand.*` remains a distinct utility palette; no equivalent semantics have been established for merging it.
- The shared danger-confirmation entry point is `window.redtraceConfirm`, registered by `redtraceApp()` and consumed by Operations actions. Other dialogs own distinct forms and lifecycles; keep them local unless a behavior-level duplicate is demonstrated.

### UI persistence and cache boundaries

- Durable configuration, graph/workbench entities, tasks, evidence, resources, and audit records remain server/API/Store-owned. Current browser storage uses side-panel width (`redtrace.sidePanelWidth`), selected project conversation (`redtrace-conversation-${projectId}`), and last global-chat selection (`redtrace-global-chat`); these are view preferences/selections, not alternate business records. Route state also appears in the URL hash.
- Audit SSE/dedup, workbench event cursors and `event_uid` dedup, console directory/expansion maps, operations polling, and plugin-status polling have distinct transport/freshness contracts. Keep them separate unless an endpoint-specific lifecycle test demonstrates safe consolidation.
- Common-environment settings load only from `/worker-config`; `/runtime/config` remains the DSH runtime-refresh endpoint for its actual consumers. Initial UI state contains empty provider/worker arrays and polling state; real empty-provider choices and optional model-number form defaults remain local UI behavior.

## Logging and identity/authorization boundaries

- Production log ownership is Cordis `ctx.logger`. `compat/console.mjs` subscribes to a bounded lifecycle-event allowlist and maps failures/unknown outcomes to warnings; `/console/logs` formats buffered records and redacts configured secrets plus common Bearer/query-token/URL-userinfo forms. `test/model-log-fixes.test.ts` covers formatting, those redaction cases, and avoiding model-session reads. At the HTTP boundary, `Router` preserves `HttpError` status/message mappings, converts unexpected route exceptions to a generic 500 and logs only the error type; the outer `serveEngine()` rejection handler also sends a generic 500 but does not log. Config reload and LLM failover have their own narrow log paths. These are distinct error/log paths.
- `serveEngine()` binds to `127.0.0.1` by default; a non-loopback host is explicit. In the inspected Engine routes, no single API authentication middleware was found. `x-redtrace-worker` is used as caller-supplied worker actor/provenance and for route behavior; it is not an authentication credential and must not be treated as such.
- Project-scoped Operations resource/task routes check ownership and return not-found for cross-project access; requests carrying `x-redtrace-worker` are rejected from global-scope routes. `GET /projects/:project/c2/listeners/:listener/oneliner-kinds` now uses the same project ownership rule as adjacent payload routes. C2 listener registration returns `secret_once` but also retains the plaintext listener token in `secret_json` for payload generation; C2 session check-in returns a token while storing only its digest. Both validate supplied tokens with a digest and constant-time comparison. Project deletion uses a hashed, project/actor-bound, expiring one-use confirmation token. These are distinct scope, credential, and deletion contracts.

External or LAN binding authentication remains a deployment/product decision. The loopback default and per-resource ownership checks do not establish that remote callers are authenticated; reverse-proxy and deployment-level controls were not audited here.

## Test and build ownership

- Runtime benchmark `--baseline` selects the frozen `42d6b795` inline-listener fixture by default; explicit revisions must meet that existing source-shape contract. The ordinary no-flag path imports current `recordRunEvent`. Agent/Graph benchmark defaults remain HEAD. This is a historical unit comparison, not a whole historical product checkout or real target acceptance; do not add another modern-handler adapter to the historical path.

- Root `package.json` owns build/test orchestration (`dsh:install`, `dsh:build`, `dsh:test`); `packages/redtrace-engine/package.json` owns Engine type-check/test entry points and runs the native build as the test pre-hook; `packages/redtrace-dsh/package.json` owns the DSH test entry point. Tests and their fixtures are kept with their owning package.
- `.github/workflows/dsh-mainline.yml` is the integration gate: it installs root and Engine dependencies with npm, installs the vendored DSH workspace through `scripts/dsh-pnpm.mjs`, builds, then runs Engine checks/tests, DSH tests, and launcher smoke checks across Windows/macOS/Linux and Node 24/26.
- `scripts/build-native.mjs` fingerprints native sources and builds/checks the Engine addon. `scripts/update-dsh.mjs` and `scripts/check-dsh-runtime.mjs` own the vendored DSH update/compatibility workflow.
- Root and Engine installations use their npm lockfiles and explicit npm commands; Batch53 deleted the unused root pnpm declaration (ADR 0025 supersedes ADR 0006). Vendored DSH owns its separate pnpm version/lockfile, selected by `dsh-pnpm.mjs`. Node support is repeated in manifests and launcher/runtime checks; ADR 0007 retains these checks and records the existing automated consistency coverage. The Windows CMD rejection branch is not independently exercised with unsupported versions.

## Configuration and environment ownership

- `packages/redtrace-engine/src/config.ts` is the authority for configuration parsing, normalization, secret-at-rest handling, commits, and snapshots. `config-api.ts` validates request shapes and delegates writes to `Configuration`; it is not a second configuration model.
- Provider form numeric limits remain empty when absent; the UI request omits falsey values and the Provider API supplies persisted defaults. Raw YAML model limits are optional and snapshots preserve absence; `Configuration.resolve()` produces required runtime limits. Do not merge these representation boundaries by filling snapshot fields or repeating numeric defaults in the UI request.
- `scripts/run-redtrace-node.mjs` imports `BRAVE_API_KEY` into the same `raw.common_env` path. DSH `src/domain.ts` owns the single `applyCommonEnv()` forwarding implementation for Worker shells, invoked during the Cordis refresh flow and covered by `packages/redtrace-dsh/test/common-env.test.mjs`.
- Engine `toolEnvironment()` and `knowledgeEnvironment()` intentionally differ: shell tools strip credential-shaped ambient variables and overlay explicit common environment, while knowledge lookup retains path/data lookup inputs and its query server performs its own credential stripping. `compat/console.mjs` redacts sensitive names for a different console-display boundary; similar regular expressions are not evidence of a shared policy.

Do not extract a cross-language sensitive-name helper or merge these environment builders without first preserving each boundary's threat and data-flow semantics.

## Role vocabulary across TypeScript and Rust

DSH `src/roles.ts` owns the current TypeScript `MODE_ROLES` contract and legacy role normalization. Rust `native/src/runtime/missions.rs` intentionally repeats the valid mode/role combinations at the N-API boundary before generating the Mission. The duplication is a boundary validation contract, not an internal copy that can be deleted without changing invalid-input behavior. `test/native-runtime.test.ts` now iterates the DSH role contract against the real Native Mission entry point and checks rejection of invalid/retired roles, preventing quiet drift without introducing code generation or a shared JSON layer.

Historical `planner`, `worker`, and `reporter` values remain meaningful in migration, persisted Step/report handling, or reporting/UI history. They are not current configurable mode roles; do not rewrite history/display concepts to match `MODE_ROLES`.

## Error and retry ownership

- Engine `src/model-recovery.ts` is the task-level recovery authority (`RECOVERABLE_MODEL_FAILURES`, classification, delay, and recovery-worker selection). Scheduler watchdog handling, Store planner retry state, and the project-stop guard consume that policy for different lifecycle decisions.
- Engine `src/models.ts` owns `RETRYABLE_MODEL_FAILURE_CODES`, used both by provider-call `retryPolicy.retryableCodes` and `compat/llm.mjs` when preserving an exhausted pre-content failure for native bounded retry. `compat/llm.mjs` separately decides broad cross-provider failover eligibility: it includes this shared set plus other auth/quota failures and status rules. `model-recovery.ts` covers completed task/run recovery, route rotation, backoff, and unknown-side-effect safeguards. DSH's vendored `llm-retry` mount remains below this Engine task boundary.
- Existing tests cover provider failover without replay, Worker recovery/route rotation, non-recoverable scheduling failures, planner backoff/reset, and project-stop blocking on recoverable work. These policies intentionally differ; no duplicate recovery policy was found that is safe to delete now.

## Store extraction seam

`Store` remains the authority for SQLite schema, transactions, graph/run mutations, and lifecycle invariants. Its pure `conversationAuditEvents` projection lives in `src/audit-projection.ts`; `audit-api.ts`, `workbench.ts`, and Store's internal audit path import that canonical module directly. No database or transaction code moved.

## Operations task completion contract

`operations.ts` owns the terminal task status set (`terminalTasks`) used by queue waiters and lifecycle routes. Capability dispatch consumes that same set when deciding between a completed result and a pending-task response; it does not define a parallel list. Resource kinds remain owned by `operations.ts`, while Agent verbs/adapters and backend execution stay in their separate capability and execution modules.

Project-scoped audit-event deletion and C2 audit cleanup filter on the route's project; the explicit `_global` scope retains cross-project behavior. The C2 predicate is parenthesized before project filtering so its `OR` branches cannot escape the scope.

`Scheduler` is exported from the private Engine package root and exposes only its four consumed constructor arguments. The production critical-event gate is applied by Cordis at the `graphUpdate()` call site; no Scheduler gate parameter or pass-through remains.

## Not established yet

- Whether each plugin path can be expressed through a smaller stable host interface without a new forwarding layer.
- Windows/WSL execution and lazy native platform branches across the supported source/code/runtime root combinations; finite built-in JavaScript resolution is documented above.
- Whether any of these runtime bridges are redundant or part of an external/plugin contract.

## Product DSH install/build boundary (Batch51)

`profiles/redtrace/dsh-packages.json` owns explicit runtime plugin seeds and build/type-only seeds. `planDshRuntime()` closes dependencies/peerDependencies/optionalDependencies; development dependencies do not expand product selection. `prepareDshRuntime()` projects the upstream pnpm workspace and Host TS solution, removes out-of-product workspace dev edges and unused patch files/declarations, and retains four root build tools. The YAML is the only workspace membership authority (root package.json workspaces removed).

`dsh-pnpm.mjs` remains the sole pinned pnpm runner; no new installer, filters or script-skipping path is introduced. Shell/npm/staged update builds call `dsh-runtime.mjs build`: existing native host addon build, exact Host tsc solution, then tsdown API workspace include before package-local config loading. Package-local worker/runner/dual-format outputs remain owned upstream. Source trees outside the product closure remain for provenance/update review but are not installed or compiled; the old full Host/client build scripts are removed from the projected package root.

The configuration-contract test replaces the obsolete full-workspace Vite retention assertion. It checks exact membership and TS-reference closure, four tools, native subprocess lifecycle and the retained PTY patch. Clean external installation/build and real launcher/Host fixtures provide behavior evidence; static membership is not an end-to-end Agent or cross-platform proof.


## Current DSH registry and admission boundary (Batch52)

The pinned runtime is `dsh-v0.2.3-alpha.3`; `upstream.json` records its release and the projected/patched source digest. `redtrace-dsh/src/tool-registry.ts` extends upstream NativeToolRegistry only for role/settings visibility and raw management catalog access. `ctx.tools.register`, native registry/disposer ownership, per-Agent Web readiness, exact ToolStep declaration identity and tool dispatch remain upstream. Retired `definitions/schemas/resolve` and `platformToolOptions` APIs have no production adapter caller.

Commander/Worker tool refresh consumes existing state/configuration callbacks, session refresh, step completion and graph notifications; it never replaces definitions in `agent/request` after native capture. Management catalog creation isolates tools, the product root registry and systemPrompt, and mounts tools through an injected child; in-flight host prompt assembly keeps its own sections and declared tools. Audit renders native section-admission blocks verbatim with paragraph separators; native admission projection owns replacement/retirement state. The local API fallback and plugin route registration explicitly select `auth:'anonymous'` under the upstream required-auth default; this preserves the existing local contract and does not decide LAN authentication.

Native file tools use existing `applyPatch:false` at both host/session composition sites; write/edit remain canonical. The product closure stays runtime112, now build122/TS118/bundle116 with the type-only agent-preset-registry seed. All current Node manifests, guards, launch/deploy/build paths and CI minima use `^24.22.3 || >=26.13.1`; third-party engine requirements and historical measured runtime versions remain their own facts.


## Installation authority (Batch53)

Root and Engine npm lockfiles own their explicit npm install/ci paths. The root manifest has no package-manager pin: the retired pnpm11.7.0 field had no owning script. DSH's vendor manifest/pnpm lock remain an independent install boundary; `dsh-pnpm.mjs` reads that selected root's pin, currently11.28.5, and no root declaration. Do not add a second root workspace/installer to unify these separate dependency trees.

## Mission isolation mutation (Batch61)

The workspace uses `PATCH /v2/projects/:project/steps/:node` with native `executionProfile`, `expectedVersion` and revision `mode`. Unclaimed Steps amend in place; previously claimed ordinary Steps use Store's existing replacement lifecycle and the UI selects the returned Step ID. A paused Run with pending tools remains `unknown`, its replacement remains `blocked`, and existing resolution releases it. Claimed bootstrap Steps cannot be replaced; unclaimed bootstrap settings remain editable. The legacy execution-profile route has no remaining caller and is deleted. The separate conclude route retains its atomic claim/Fact/finish contract; it is not a generic Step edit.

## Project metadata responses (Batch62)

`Store.rename()` and `Store.setStatus()` return the authoritative updated Project directly through their sole native routes; Batch70 deleted the legacy writers. Reopen keeps its native transaction and Hint, then projects only the Project record with `legacyProjectInfo()`. `legacyProject()` remains a full Graph/Run projection for the actual export caller; metadata-only responses do not call it. No separate mutation mapper or graph cache is required.

The project list likewise passes each authoritative `Store.projects()` row into `legacySummary()`; that helper owns count aggregation and uses `legacyProjectInfo()` for metadata, without refetching a supplied Project (Batch63).

## Conversation query ownership (Batch64)

Conversation polling returns audit/events, cursors, usage, planning state and scoped mailbox messages. Its UI reads Worker display data from the existing workbench/history state; the unread conversation `workers` payload is deleted. Mailbox membership needs only eligible Run IDs scoped by Project and optional Graph/Run, followed by filtering the existing latest-500 project message window. Worker labels, assignment/evidence projection and history paging remain owned by `readWorkerInstances()` and the real roster/workbench consumers. A selected Run is read once after Graph validation and reused for ownership and Step-event filtering within the synchronous handler.

## Manual Step creation (Batch65)

Manual HTTP creation uses `POST /v2/projects/:project/steps` and native `sourceIds`/`executionProfile`; Store owns Step creation and Scheduler owns execution claims. The unused legacy `POST /projects/:project/intents` route and its implicit claim/bootstrap creation conventions are deleted. The separately consumed Intent conclude route retains its atomic claim/evidence/finish transaction and legacy representation. Legacy list/detail/export projections also retain actual consumers; deleting creation does not transfer or remove their responsibilities.

## Project creation (Batch66)

UI and HTTP fixtures create Projects through the single `POST /v2/projects` registration, using native `bootstrap` and the returned Graph's `project.id`. Store owns persisted creation; the HTTP boundary preserves nullable Hint normalization. The old POST and its create-only `bootstrap_enabled` alias are deleted. Legacy list/detail/export metadata fields remain separate consumed read contracts. Form reset, list refresh, navigation, Hint trimming and actor provenance retain their existing UI behavior; creation no longer constructs a discarded legacy graph/Run projection.

## Project detail reads (Batch67)

`GET /v2/projects/:project` is the sole Project detail route and returns the Store-native Graph or Benchmark Project/Graph overview. Standard defaults to its main Graph; Benchmark absence of `graphId` returns its overview, while a present `graphId` selects through the existing Store view (including the distinct empty-string behavior). The legacy detail GET and `legacyProject()` import in `graph-api.ts` are deleted. `legacyProject()` remains owned by `legacy.ts` for the actual YAML/Timeline export caller in `audit-api.ts`; Project listing, DELETE, and other legacy mutation contracts remain separately owned.

## Export projection inputs (Batch68)

The existing `legacyProject(Graph, Run[])` is a pure projection. `audit-api.ts` owns export queries and passes one selected Graph to both the legacy and FGS projections. `legacyIntent.from` owns its projected ID array so reusing a Graph does not add YAML aliases between Intent and FGS fields. YAML retains the selected Run history for heartbeat fields; Timeline passes no Runs because its renderer consumes only Graph/Step fields. Benchmark overview owns its separate per-Graph projection and remains unchanged. No Store-owning overload, cached Graph, compatibility facade or second export implementation remains.

## Project metadata and Hint writers (Batch70)

`PUT /v2/projects/:project/{title,status}` and `POST /v2/projects/:project/hints` are the sole registrations for these writes. The bundled UI and completed-Project Hint fixture use them directly; old registrations and metadata response projection branches are deleted. Title/status return Store's Project and keep `view(c)` evaluation before body parsing. Hints keep body parsing before `commanderInput()`, including Standard's default Graph, Benchmark selected/overview behavior and the explicit empty-Graph-ID Commander-only branch. Existing UI selected-Graph injection, selection-change behavior, form effects and parallel stop-all remain owned by their current methods. Listing and conclude/complete/reopen have distinct consumed contracts; reopen still uses `legacyProjectInfo()`.

## Project list (Batch71)

`GET /projects` is the sole list route. `Store.projects()` owns ordered Project rows; `legacySummary()` projects metadata and the existing active-node aggregation without rereading each Project or hydrating Graphs/Runs. The bundled UI consumes five counts and `created_at`. `fact_count` includes the root Goal alias; running counts only running Steps, and unclaimed counts pending/paused Steps. Counts span the whole Project, including Benchmark Graphs. The unused raw `GET /v2/projects` and dual-prefix loop are deleted; native POST on that path still creates a Graph, and native detail retains its separate shape. No new response mapper, compatibility alias or per-Project request is required.

## Workbench projection ownership (Batch72)

The direct Workbench route and Commander composition share `projectWorkbench()`. Its consumed records own Graph planners and Worker history/status; `LegionStore.board(snapshot)` reads only Project, Graphs, Goals and Steps. The unused top-level `capacity`, `planners` and `anomalies` projections and their dedicated Step-limit read are deleted. Store admission and planning-context callers retain the canonical `planningCapacity()` capability. Summary paging, selected/active Worker retention, labels, conversations, usage, pending agents and board composition keep their existing owners. No cache, payload switch or parallel response implementation is required.

## Bounded tool roster (Batch73)

`readWorkerInstances()` is the shared Worker history reader for Workbench, history paging and Benchmark rich rosters; the unbounded forwarding export is deleted. Rich rosters use its existing 100-item page without active-Run expansion. Complete scoped position indexing still owns numbering and assignment validation before detail paging, so old active Runs do not displace recent rows and page-external missing assignments still fail. Production `graphTools()` supplies the task General's Graph Store; Commander retains its Project Store. Five old fixtures now use the same known Graph context. The Standard project coordinator's active-only roster remains a separate consumed contract, not a compatibility implementation.


## Audit task-list statistics (Batch74)

`GET /audit/tasks` owns list metadata and three scalar audit statistics. Its Project-indexed aggregate returns count, latest timestamp and running count without projecting full Run JSON into JavaScript. A missing/null timestamp retains the previous list's null result; empty-string and empty-Project behavior remain unchanged. `tokenUsage()` exclusively owns role/cache/campaign accounting, and `/audit/tasks/:project/runs` retains its consumed full metadata reader. List order, Graph-aware detail routes, response shape and errors keep their existing owners; no shared-row cache or second accounting implementation is introduced.

## Scoped Project inventory (Batch75)

`Store.projects()` owns raw Project JSON in ID order. Its existing truthy `projectScope` selects the indexed SQL row before parsing; global and empty-scope inventory remain global. It does not call `project()`, inject legacy fields, count Hints or change `forProject()`'s 403/404 checks. An existing scoped view returns `[]` after deletion. Foreign malformed JSON no longer breaks this scoped read; selected and global malformed JSON still fail. Chief tools and Legion board/campaign callers share this reader without wrappers. Workbench summary's global Token inventory remains separate work.

## Project selection for Token usage (Batch76)

`Store.projects(projectId?)` owns the existing raw inventory and optional truthy Project selection. A truthy selector intersects the Store Project scope; a conflict returns `[]`. Absent/empty selectors retain the existing inventory behavior and raw JSON decoder. `tokenUsage()` calls this reader directly and deletes its full-inventory JS filter. Its audit selection, role/cache buckets and coordinator campaign replacement remain unchanged; Graph/Run selection and scope do not gain implicit filters. Explicit valid Project usage no longer parses foreign malformed Project JSON; selected/global malformed rows still fail. No alternate ledger, compatibility query or validation layer is added.


## Audit usage selection (Batch77)

`tokenUsage()` constructs one SELECT from the supplied nullish Project/Graph/Run predicates, allowing existing Project/Run indexes to select rows before decoding. Empty strings remain real filters; absent selectors keep the global ledger. Role order, numeric buckets, campaign replacement and raw Project ownership are unchanged. No index, query cache or alternate accounting path is added. Indexed selection need not evaluate unrelated malformed audit JSON; writer-produced JSON is the data contract.


## Audit detail Run selection (Batch78)

The local Runs reader requires its actual Project ID; its uncalled global branch is deleted. The detail route keeps the complete consumed Run metadata and ordering. Graph Events select existing `audit_events` candidates with the original Project/cursor/limit bindings and use a correlated `EXISTS` lookup by the existing `audit_runs` primary key for Graph membership. No global Run-ID set, second query path, new index or cache remains. SQL paging still precedes the unchanged conversation projection and response sort. Graph validation, no/empty-Graph behavior and existing 404/403 errors keep their owners. Writer-produced JSON remains the contract; no promise is made that indexed selection evaluates unrelated malformed Run JSON or that every event-density distribution has the same cost.


## User FGS writes (Batch79)

Users change the FGS only through Main-written Hints. Deleted: `POST /v2/projects/:project/{goals,steps,facts,findings,observations}`, `PATCH /v2/projects/:project/{goals,steps}/:node`, `POST /projects/:project/intents/:node/conclude`, `POST /projects/:project/complete`, and the matching console entries (Goal acceptance, Goal/Step cancel and retry, execution-profile toggle, Mission creation and conclusion). Kept: `POST /v2/projects/:project/hints`, `POST /projects/:project/reopen`, `POST /v2/projects/:project/findings/:node/report`. Store methods (`addStep`, `addFact`, `addFinding`, `addInput`) remain the only writers; tests and child-process fixtures seed data through them.
