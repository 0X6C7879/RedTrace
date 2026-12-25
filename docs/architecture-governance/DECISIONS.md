# Architecture decisions

## ADR 0001 — Keep current runtime ownership; remove composition-root type coupling

- **Status:** accepted
- **Context:** Engine `config-api.ts` depended on the package composition root (`index.ts`) only to consume the `ProbeModel` callback type. The root already imports `config-api.ts` to assemble the service, creating an unnecessary reverse type dependency. Engine and DSH also share runtime contracts whose ownership has not yet been fully classified.
- **Decision:** Keep Agent execution in DSH and persistence/scheduling in Engine. Put the probe callback contract in the module that consumes it (`config-api.ts`) and re-export it from the package root. Defer moves of shared role/tool catalogs until their real consumers and compatibility semantics are documented.
- **Consequences:** The `config-api.ts` → `index.ts` type-only edge is removed without changing the public `ProbeModel` type path or runtime behavior. This does not claim that the broader Engine/DSH integration boundary is fully decoupled.

## ADR 0002 — Engine implementation modules do not import the package root

- **Status:** accepted
- **Context:** The package root assembles implementation modules. An implementation-to-root dependency reverses that direction and can create cycles or hide ownership behind the public barrel.
- **Decision:** Engine source modules other than `index.ts` must not import, re-export from, dynamically import, or `require` that root. Public consumers may continue to use the root export.
- **Consequences:** A focused AST test guards this boundary. It prevents this specific dependency inversion only; it does not enforce all Engine/DSH or Engine-internal layering rules.

## ADR 0003 — Keep the current Engine-to-DSH source allowlist explicit

- **Status:** accepted
- **Context:** Engine imports role semantics and tool-domain behavior from DSH source. Those modules are used by both runtime sides and contain the current canonical definitions; copying them into Engine would create competing authorities. DSH also loads several Engine-owned capabilities through host plugin paths and native helpers. The former task-plugin catalog dependency belonged to retired per-Step declarations and is removed under ADR 0016.
- **Decision:** Keep the two direct DSH source dependencies (`roles.ts` and `tool-domains.ts`) and guard the allowlist. DSH retains ownership of its task-plugin catalog without an Engine import. Do not treat this as general permission for Engine to depend on DSH implementation modules. Document runtime path bridges separately and leave them unchanged until their resolution/lifecycle contracts are mapped.
- **Consequences:** Engine code remains integrated with DSH and is not independently packaged. The guard prevents unreviewed direct-source imports, but does not prove the dynamic/runtime graph has no unwanted coupling.

## ADR 0004 — Serve canonical role groups to worker configuration UI

- **Status:** accepted
- **Context:** Worker role checkboxes and task timeout sections in `static/index.html` repeated the fixed role list even though DSH `roles.ts` owns the mode groups. The tool-permission UI already receives the groups from `/console/tools`, but worker configuration reads a different endpoint.
- **Decision:** Add the canonical `MODE_ROLES` as `role_groups` to the existing `/worker-config` snapshot and derive worker-role choices and task-timeout sections from that data. Keep historical role labels and reporting separate.
- **Consequences:** A new fixed role appears in the worker UI from one source; the `/worker-config` response gains an additive field. No new endpoint or duplicate role list is introduced.

## ADR 0005 — Extract only the pure audit conversation projection from Store

- **Status:** accepted
- **Context:** `Store` is a transaction/persistence boundary with widespread direct callers. Splitting its mutation methods would leak invariants. `conversationAuditEvents` is a pure event projection used by Store, audit API, and workbench.
- **Decision:** Keep Store persistence and lifecycle code together. Move the pure projection and its kind allowlist to `audit-projection.ts`; all consumers import that canonical module directly. Do not retain a Store re-export: the private Engine package has no repository caller or root export that requires it.
- **Consequences:** The projection has a clear owner and Store loses unrelated formatting logic without a compatibility layer, while SQL, transaction behavior, and the package's actual public surface remain unchanged. Larger Store decomposition remains deferred.

## ADR 0006 — Defer root package-manager migration (superseded)

- **Status:** superseded by ADR 0025 after caller review established that the root pnpm declaration was unused.
- **Context:** The root declares `packageManager: pnpm@11.7.0`, while root/Engine lockfiles, CI, Dockerfile, README, and ordinary scripts use npm. The vendored DSH runtime has its own pnpm workflow and is deliberately installed separately.
- **Decision:** Do not change the declaration, lockfiles, CI, or scripts as part of architecture cleanup. Treat the root package-manager choice as an explicit migration decision requiring one owner and one lockfile strategy.
- **Consequences at the time:** The mismatch remained visible pending investigation. Batch53 subsequently deleted the unused declaration while retaining the existing root/Engine npm and DSH pnpm workflows; there was no install-system migration.

## ADR 0007 — Retain runtime Node checks and verify the declared range

- **Status:** accepted
- **Context:** Root and Engine package manifests declare the same Node range (`^24.11.0 || >=26.0.0`), while Engine and launcher entrypoints also reject unsupported versions at runtime. Removing a check could change startup behavior; leaving all values duplicated allows drift.
- **Decision:** Keep the manifest and runtime checks; use `launcher.test.ts` to verify the manifests against their lockfiles and the JavaScript/Unix runtime guards against supported and rejected versions. Keep Windows CMD execution in the Windows CI path; a separate negative-version test for that batch branch is not currently justified.
- **Consequences:** Startup safeguards and declared support remain unchanged. The range is mechanically checked at the existing seams without a new shared module, dependency, or Agent-facing configuration. Duplicate runtime literals remain, and a future change may remove them only if it reduces complexity without changing startup behavior.

## ADR 0008 — Reuse the canonical operation terminal statuses

- **Status:** accepted
- **Context:** `Operations` already exports the terminal task statuses that its waiters and lifecycle routes use, while capability dispatch had copied the same four values to classify completed versus pending results.
- **Decision:** Keep `Operations.terminalTasks` as the sole status list and have capability dispatch consume it. Keep resource registration, Agent verb/adapter, and backend execution contracts in their existing ownership modules.
- **Consequences:** Status meaning and ordering do not change; no schema, route, or task lifecycle behavior changes. A future terminal status update now has one source for Operations and capability dispatch.

## ADR 0009 — Remove the inert Scheduler gate pass-through and parameter

- **Status:** accepted
- **Context:** The private Engine package root exports `Scheduler`, whose optional fifth constructor callback was unused. The production critical-event gate is applied by Cordis when it calls `graphUpdate()`, while Engine construction passed an inert callback that captured the same adapter gate.
- **Decision:** Remove the unused internal pass-through and its optional constructor parameter. The Engine package is private and no repository caller supplied the fifth argument; the critical-event gate remains at Cordis's `graphUpdate()` call site.
- **Consequences:** No scheduling or critical-notice behavior changes. The constructor now exposes only the four arguments it consumes, deleting an inert compatibility surface.

## ADR 0010 — Keep resource registration help aligned with its schema

- **Status:** accepted
- **Context:** The `resource_register` schema already accepted `host` and `entry` through the canonical `resourceKinds` list, but its user-facing description omitted them.
- **Decision:** Update only the description and regression coverage; keep the schema and resource ownership unchanged.
- **Consequences:** Agent-facing help now names every non-server-owned registerable kind without changing validation or persistence behavior.

## ADR 0011 — Preserve separate configuration, environment, and recovery boundaries

- **Status:** accepted
- **Context:** Configuration writes, Worker-shell environment forwarding, knowledge lookup environment, console redaction, provider-call retry (`models.ts`/LLM polling, `compat/llm.mjs` failover/retention, and DSH's vendored retry), and Engine task recovery have related names but different owners and lifecycle/security semantics.
- **Decision:** Keep `Configuration`, `applyCommonEnv()`, the distinct Engine environment builders, console redaction, the provider retry/failover layers, and `model-recovery.ts` as separate authorities. Document their seams instead of introducing a cross-language helper or merged retry policy without a demonstrated duplicate behavior.
- **Consequences:** Existing security and retry semantics remain unchanged; future changes have explicit owners and must preserve the boundary-specific contracts.

## ADR 0012 — Keep Rust role validation and test it against DSH roles

- **Status:** accepted
- **Context:** DSH TypeScript owns `MODE_ROLES`, while the Rust N-API Mission entry point repeats mode/role acceptance to validate direct native inputs. Historical role strings also remain in persisted-data migration and reporting.
- **Decision:** Preserve Native boundary validation and historical role semantics. Add a behavior test that feeds the current DSH role matrix to the real Native Mission entry point and verifies both accepted combinations and invalid/retired role rejection.
- **Consequences:** No generated cross-language schema is added, and existing valid/invalid runtime behavior is unchanged. A DSH role change that is not reflected in Rust now fails a focused contract test.

## ADR 0013 — Preserve distinct UI, logging, and identity boundaries

- **Status:** accepted; external-bind authentication remains pending product decision
- **Context:** Browser caches/preferences, API request helpers, Cordis logs, server error responses, project ownership checks (including audit deletion), worker provenance, C2 credentials, and deletion confirmations have different lifetimes and security purposes. Listener and session token persistence also differ.
- **Decision:** Document their current owners and keep them separate absent a demonstrated behavioral duplicate. Do not treat `x-redx-worker` as authentication or infer a remote-access policy from loopback default binding. Resolve API authentication requirements before endorsing non-loopback exposure.
- **Consequences:** The oneliner-kinds route now checks the requested project's resource ownership, and audit-event/C2 cleanup is project-scoped except through `_global`; authorized response shapes and global semantics are unchanged. Other storage, logging, and client-cache behavior is unchanged. Remote-bind deployments remain outside the assurance established by this map; reverse-proxy and deployment controls require separate review. Listener/session token storage differences remain explicit.

## ADR 0014 — Share the retryable model failure-code set

- **Status:** accepted
- **Context:** `src/models.ts` placed six provider retry codes in the DSH `retryPolicy`, while `compat/llm.mjs` repeated the same set when preserving an exhausted pre-content error for DSH's bounded retry. The compatibility layer also has a broader provider-failover policy, and Engine task recovery has separate lifecycle semantics.
- **Decision:** Own the six common codes once as `RETRYABLE_MODEL_FAILURE_CODES` in `src/models.ts`; use it for the provider retry policy, exhausted-error retention, and as a subset of broad failover eligibility. Keep additional failover codes/status rules and task-level `model-recovery.ts` separate.
- **Consequences:** The repeated literals are removed without changing routing, retry limits, statuses, payloads, or Agent-visible context. Each provider profile receives its own array copy, so downstream config mutation cannot alter the shared source list.

## ADR 0015 — Consume the current configuration snapshot directly in the bundled UI

- **Status:** accepted
- **Context:** Engine serves both the bundled UI and `/worker-config` through the same handler. `Configuration.snapshot()` supplies provider/model objects, workers, polling state, current role groups, runtime/task settings, and common-environment entries, while the UI still rebuilt those values through legacy defaults, string-model normalization, and a `/runtime/config` fallback.
- **Decision:** Assign the canonical snapshot directly and remove the obsolete shape adapter, runtime-config fallback, retired role placeholders, and repeated empty-array/polling fallbacks. Initialize the UI's empty arrays and polling state once. Keep real no-provider choices, dirty edit drafts, and form defaults for optional raw model numbers. Keep `/runtime/config` for its DSH runtime-refresh consumers.
- **Consequences:** The UI has one configuration contract and no parallel legacy normalization path. Backend APIs, persistence, runtime refresh, Agent context, and execution behavior do not change; using this UI against an older independent host is not a supported compatibility contract.
- **Numeric input boundary:** Empty model limit fields are omitted from the UI request; Provider POST/PUT supplies persisted defaults. Directly edited YAML may omit these fields, so raw types keep them optional and `Configuration.resolve()` supplies required runtime values. Snapshot preserves raw numeric absence. These are different representations; do not rewrite snapshots from the resolved model to remove that distinction.

## ADR 0016 — Retire per-Step capability and plugin declarations

- **Status:** accepted
- **Context:** The active host already selects Execute tools from the canonical catalog, tool settings, and live plugin/adapter availability. `Step.requires` and `Step.plugins` had no production consumer that selected tools or plugins, but retained Engine schema/validation, request forwarding, DSH task fields, ignored parameters, and an unused channel projection.
- **Decision:** Delete the per-Step fields and their schema, validation module, forwarding, dead `channelsFor()` function, and unused `verbTools()`/`availableForTask()` arguments. Remove Engine's task-plugin catalog dependency and keep DSH's actual catalog and host/session lifecycle. Do not add replacement selectors, compatibility paths, special rejection, or persisted-JSON cleanup.
- **Consequences:** Tool and launch contracts no longer advertise inert declarations; valid existing execution continues through the same catalog and gates. HTTP requests follow the framework's existing unknown-field behavior: a retired `plugins` value formerly rejected by that field's validation is now ignored rather than returning 422. Old database JSON may retain these uninterpreted properties. No runtime speedup or measured Token reduction is claimed.

## ADR 0017 — Keep one live Execute tool-registration path

- **Status:** accepted
- **Context:** `executeDsh()` registered current tools through `setup.refreshLiveTools()`, while two exported helpers had no production consumers and an earlier `graphTools()` construction was discarded. That factory reads knowledge metadata and initializes Legion tables; it is not pure.
- **Decision:** Delete the unused helpers, their isolated test scaffolding, and the discarded construction. Retain fresh construction in `refreshLiveTools()` when tool settings, planning ownership, or plugin state changes. Keep Engine's `LegionStore` initialization and execution-time ownership/availability checks.
- **Consequences:** One production registration path remains. Dynamic prompt and ownership tests are retained; the factory rewrites descriptions using one mode read per synchronous construction. Deleting the unused pre-setup call may defer its construction errors to actual setup; no full `executeDsh()` or Benchmark result is claimed by factory/catalog checks.

## ADR 0018 — Remove retired Independent Reason launch branches

- **Status:** accepted
- **Context:** `decide` remains in persisted/history-facing Run data, but Store rejects new decide claims, Scheduler only launches `execute`/`plan`, and `graphTools()` rejects independent Reason execution. `executionContext()` still contained decide-only root-Goal/cursor and all-Step Hint branches; its channels argument had no non-empty caller. `criticalNotice()` had no consumer, while live critical events already flow through `graphUpdate()` and Native `NativeGraphNotice`.
- **Decision:** Delete the unreachable decide-only launch/limit branches, the unused `criticalNotice()` helper, and the empty channels parameter. Make prompt and limit helpers accept only values that affect their current behavior. Keep historical Activity types/records, Store sequence state, Planner contexts, Hint scoping, and native graph notices.
- **Consequences:** Active Execute/Planner payloads preserve their scoped Hint selection and shape; no current production caller or model input uses the removed fields. Historical decide records remain readable. No replacement compatibility layer, additional test, runtime control, or performance claim is introduced.

## ADR 0019 — Use one runtime code-root variable

- **Status:** accepted
- **Context:** `REDX_CODE_ROOT` was only a launcher-derived alias for `REDX_DSH_ROOT`, while `scripts/dsh-pnpm.mjs` also used `REDX_DSH_ROOT` for its vendor-package working directory. The WSL layout installs Engine dependencies in the runtime code root, but the loader routed them to the source checkout; adapter compilation also resolved Node types from the source checkout.
- **Decision:** Use `REDX_DSH_ROOT` as the runtime code root throughout runtime loaders, update routes, staged tests, and benchmarks. Rename the package-manager helper override to `REDX_DSH_PACKAGE_ROOT`. Route Engine `node_modules` through the runtime loader root and compile the adapter with Node types from the selected DSH root. Keep `REDX_SOURCE_ROOT` for project assets and user plugins.
- **Consequences:** Removes the redundant internal root alias and fixes the two verified split-root failures. Existing source-root behavior and same-root deployments remain unchanged. The internal helper override name changes; no documented external contract used it.


## ADR 0020 — Resolve user plugin export shapes at one boundary

- **Status:** accepted
- **Context:** User-module validation accepted default-exported functions and apply objects, but activation forwarded the ESM namespace to Cordis, whose registry accepts only a function or top-level apply object. Named apply modules already had precedence in validation and activation.
- **Decision:** Replace the boolean predicate with `resolvePluginModule()` and use its result for activation as well as its validation in `add()`. Keep direct function/named apply precedence before supported default exports; reject invalid shapes with the existing PluginError. Do not add another module loader, mount wrapper, fallback, or alternate activation path.
- **Consequences:** Default-only user plugins activate through the existing mount lifecycle on add/start/boot. Managed plugins, manifest persistence, stop/uninstall behavior, configuration, and failure reporting stay at their existing owners. One real Cordis lifecycle regression in the existing plugin test file prevents validator/activation drift.

## ADR 0021 — Keep execution lifecycle at the host owner

- **Status:** accepted
- **Context:** `RuntimeTask` retained unused Reason-era revision/configuration fields, write-only lifecycle copies and a `committed` flag that always changed alongside local `finished`. Tool consumers and audit projection use explicit identity/audit fields; no whole-task persistence or reflection consumes the removed properties. Native inbox IDs and durable Graph cursors already own notification progress.
- **Decision:** Delete the unread fields and notification epoch, reuse existing local `finished`, `concludeOnly`, Agent `handle` and AbortSignal, and remove the unused Legion context task parameter. Keep shared tool identity/audit data, the existing active error propagation and actual persistent Run/Project state. Do not add an adapter, alternate state store or compatibility fields.
- **Consequences:** Task creation and fixtures no longer carry a parallel execution lifecycle. Native activation, completion, pause/resume, cleanup, tool schemas and Agent context keep their existing contracts. Repository-external code naming retired RuntimeTask fields must migrate; no supported external consumer was found.


## ADR 0022 — Keep configuration at its actual consumers

- **Status:** accepted
- **Context:** Domain stored a complete `RuntimeOptions` object on shared state, but no caller read that object. Five startup checks existed only to qualify this unread storage. RuntimeConfig also advertised unused scheduling/path fields; Host already owns Engine creation, task identity, snapshot refresh and execution paths.
- **Decision:** Delete the stored config, `RuntimeOptions`, dead RuntimeConfig fields and Domain's five prerequisites as one chain. Give Domain only its actual `mcpConfigs` input and initialize shared state without arguments. Keep PluginManager/Spill sessionRoot validation, Host Engine/server/skills paths and the complete RuntimeSnapshot HTTP contract at their real consumers. Migrate existing tests without a compatibility layer.
- **Consequences:** A standalone Domain can mount with MCP configuration alone; missing unrelated paths no longer reject that operation. Real MCP create/update/remount/disable and native Session lifecycle retain the same owners and behavior. Repository-external code using removed internal launch fields must migrate; no supported external consumer was found. No new default, fallback, runtime control or model input is introduced.

## ADR0023 — one product dependency closure for DSH installation and build

- Decision: use explicit product runtime/build seeds plus manifest production/peer/optional dependency closure. Project upstream membership once during vendoring, and use it unchanged for installs, tsc and tsdown. Keep upstream package-local build configuration and native lifecycle.
- Rejected: pnpm `--filter` alone still discovers/resolves the full workspace and does not narrow TypeScript. tsdown CLI filtering loads unrelated local configurations first (including Vite). Recursing through all development dependencies expands back to 303 packages. A second installer, JSONC parser or source-regex dependency discovery would duplicate authority.
- Migration/deletion: all npm, shell and staged-update build entry points now use the same command. Remove full host/client root scripts, duplicate root workspaces, excluded workspace dev dependencies and seven unused patches; no old build fallback or compatibility wrapper.
- Verification: 121 selected packages /117 TS/115 bundle paths; clean frozen install and full narrowed build, real launcher and local Host/MCP/resume fixtures passed; independent closure review found no missing live import. Exact patch reconstruction and external rollback cover original bytes/modes/deletions and restore the full-workspace boundary result. No measured real Agent speedup or Windows/WSL acceptance is claimed.


## ADR 0024 — Keep one native tool pipeline on current DSH

- **Status:** accepted
- **Context:** DSH `0.2.3-alpha.3` replaces ToolExecutor registration/transform APIs with native registries and per-Agent readiness, captures exact tool declarations before request hooks, changes native system-section admissions and raises the Node minimum. Preserving old API adapters would leave two lifecycle/dispatch authorities.
- **Decision:** Update the vendor directly and migrate every caller/fixture. Use one small NativeToolRegistry subclass for product role/settings visibility; keep native definitions, registration, disposers, readiness and ToolStep dispatch. Inspect management schemas through separate native tools/root/prompt services, without Agents or shared prompt providers. Refresh at existing configuration/session/step boundaries and remove request-time rebuilding. Use exact native section admission blocks in audit, without a second effective-section state machine. Keep write/edit as the file mutation interface by disabling the new duplicate apply_patch through existing upstream configuration. Declare the new Node range in owning launch/build/deploy surfaces.
- **Consequences:** There is no old API shim or alternate execution path. The product closure gains only the required build seed; the existing installer/build authority remains. Existing local Web routes explicitly request anonymous access to preserve their current contract; external binding/authentication remains a product/deployment decision. Real local requests keep identical tool counts and Schema/system byte sizes; these fixtures do not establish remote-provider performance or Benchmark acceptance.


## ADR 0025 — Keep package-manager authority at each actual install root

- **Status:** accepted
- **Decision:** Root and Engine use their existing npm lockfiles and explicit npm entry points. DSH alone uses its vendor manifest/pnpm lock and the existing pinned `dsh-pnpm.mjs` runner. Delete the unconsumed root pnpm11.7.0 declaration; do not introduce a replacement version flag, installer or compatibility route.
- **Evidence:** CI, Docker, Unix/Windows build and launch consumers agree on this split; existing package-manager test passes before/after/external rollback. Lockfiles and dependency resolution remain unchanged. External manual root Corepack usage no longer gets the obsolete pin.

## ADR 0026 — Keep Host and session modules in the selected runtime

- **Status:** accepted
- **Context:** The loader selects `REDX_DSH_ROOT` for compiled DSH/session code, but a generated profile selected Engine Host modules from the launcher's own root. When source, launcher and runtime roots differ, byte-identical Host/session `state.js` files are distinct ESM instances. Actual native dispatch reproduced a missing live task and failed before its local API request.
- **Decision:** Change the existing Engine profile rewrite to the selected runtime code root, matching vendor/session resolution. Keep source-owned assets, the existing profile and loader, native state lifecycle, and the launcher's native build owner. Reject a `globalThis` state bridge, another loader, fallback or new root setting.
- **Consequences:** Default and WSL root alignment is unchanged; a separate complete runtime now supplies both Host and session adapters. A real-launcher profile regression plus actual native Context/Agent/tool execution checks the two boundaries. Mixed-root whole-Engine/native-builder and Windows/WSL execution remain unverified; arbitrary user modules remain outside the finite built-in path inventory.

## ADR 0027 — Keep one native FGS graph UI

- **Status:** accepted
- **Context:** A failed native graph request silently fetched the legacy project view and activated a second Intent canvas and synthetic Replay. Healthy native requests could never reach that UI, but its projection, selection state, graph styles, timeline generator and actions remained bundled alongside the native implementation.
- **Decision:** Delete the fallback and its exclusive UI/state/code. Use the native graph response directly, one node-selection state and native Step records for actions. Keep native canvas styles at `fgs-view.js`, migrate required inherited style properties, and use its existing status action as the only Step cancellation path, preserving confirmation and version checks. Preserve server-side YAML/Timeline exports and historical HTTP/data contracts with real consumers.
- **Consequences:** Native graph errors are visible; they do not activate an alternate data model. Same-graph refresh keeps its last successful snapshot, while graph switching disposes the old canvas and clears its state before loading. Existing polling can initialize a fresh canvas after a failed first load. The retired Replay is not replaced with another historical-state engine; current FGS has no historical replay contract. No new compatibility path, retry, dependency or model input is introduced.

## ADR 0028 — Persist task TodoLists through one implementation

- **Status:** accepted
- **Context:** Production TodoLists already use SQLite, but `CommanderTodos` also allowed an independent Map when constructed without a Store. Only two tests and the read-only schema catalog used that branch. Optional storage also retained a clone before serialization and a clone after parsing on the real path.
- **Decision:** Require Store/Project ownership, delete the Map branch and rely on JSON serialization for snapshot isolation. Bind the catalog to its existing disposable Store/Project and migrate existing snapshot/role tests. Keep completion/evidence validation, verifier errors, Project/Graph keys and FGS separation at their existing owner. No data migration or compatibility store is needed.
- **Consequences:** Every caller now exercises the production persistence path. Existing LegionStore wrapper caching and tool injection remain because they share the same SQLite data; removing them would only expand the signature migration. Tool schemas, descriptions, role prompts, concurrency and scheduling stay unchanged. No new dependency, runtime control or permanent test case is introduced.

## ADR 0029 — Resolve worker tools from the live Session task

- **Status:** accepted
- **Context:** Host already registers complete RuntimeTasks by Session ID before Agent activation. Worker-facing family tools used that index but could also construct a second identity/server from five environment variables. Only the family-tool fixture supplied those variables; no tracked production setter or documented caller contract exists. Missing, unknown or disposed task state could therefore be hidden by ambient values.
- **Decision:** Delete the environment construction and server fallback. Resolve the existing Agent ID in the shared task index, preserve role checks and return the original task. Use that task's server, with an explicit error when absent. Migrate the fixture to real state registration and the current Soldier role. Keep RuntimeTask.server optional for definition-only/audit construction; catalog inspection registers schemas without executing tools.
- **Consequences:** Live Host/session ownership is explicit, and missing runtime context fails before HTTP. No new permission policy, configuration, retry, lock, queue, wrapper or model input is added. The launcher's shared runtime-root fix remains the identity owner; environment state no longer masks an incorrect module root. Actual native execution and matched rollback evidence remain separate from direct helper/HTTP-fixture coverage.

## ADR 0030 — Keep Operations colors at the theme owner

- **Status:** accepted
- **Context:** The sole product page loads `operations.css` before `redx-theme.css`. Nineteen dark/light/contrast token declarations in the view stylesheet are overwritten by the theme's scoped aliases; one alias has no consumer.
- **Decision:** Delete the old declarations, their duplicate shell background/text rules and the unused raised-surface alias. Keep the eight consumed aliases at the theme owner and all existing view references. Do not merge Tailwind utility colors or rewrite unrelated layout, hover, focus and accessibility rules.
- **Consequences:** Operations has one palette mapping with no standalone historical palette fallback. Browser comparisons cover the eight Operations pages under normal, high-contrast and reduced-motion conditions using the actual product HTML/CSS. This CSS fixture does not validate live Engine APIs or establish runtime/Token gains; no production control, dependency or test is added.

## ADR 0031 — Freeze the historical Runtime benchmark default

- **Status:** superseded; the historical Runtime baseline was removed with the RedX rename
- **Context:** The documented Runtime historical mode extracts the original inline Run listener, but its bare `--baseline` default followed HEAD. HEAD now delegates to the canonical `recordRunEvent`, so this mode failed its source-shape assertion before running the fixture. The documented fixed historical revision still completes the workload.
- **Decision:** Default only Runtime's bare historical flag to the existing `42d6b795` baseline and explain its boundary in the performance document. Keep explicit revisions and the existing shape assertion. Reject a second modern-handler adapter, automatic revision detection and removal of a functioning documented comparison. Current execution already imports the canonical handler directly.
- **Consequences:** The bare flag runs the intended historical fixture; ordinary execution and Agent/Graph defaults remain unchanged. Existing benchmark assertions provide direct verification, without another test file or runtime mechanism. The historical mode substitutes selected old units into the current fixture, and is not a complete historical product or remote-target benchmark.

## ADR 0032 — Build native code at the selected runtime owner

- **Status:** accepted
- **Context:** The launcher selected Host/session code from `REDX_DSH_ROOT` but imported the native builder from its own directory first. A complete selected runtime was blocked when only the launcher's unrelated native addon was missing. Actual mixed-root Engine execution reproduced the wrong Cargo manifest and exit 37.
- **Decision:** Resolve the existing code root before importing its existing builder. Copy that same script into DSH update staging, which already supplies Engine sources and compiled adapters. WSL already copies this script with the launcher. Reject a second builder, root resolver, fallback to launcher sources or another environment setting.
- **Consequences:** Native compilation and consumers share one runtime owner. Strengthen the existing split-root launcher test rather than add a parallel test. Actual same-input Engine boot and executable rollback cover the missing-launcher-addon case; existing staged compatibility smoke covers local plugins, Provider hot reload and Web UI. No tool schema, prompt, concurrency or scheduling changes are involved, and these checks do not establish Windows/WSL execution or remote-target performance.

## ADR 0033 — Use the native Step mutation for Mission isolation

- **Status:** accepted
- **Context:** Mission isolation still called a legacy snake-case route that could amend an unclaimed Step but could not supply the mode/version required after a claim. The UI offered the action for paused Steps; actual Benchmark UI-to-HTTP execution returned 409 without changing the profile. The native Step PATCH already owns version checks and replacement lifecycle.
- **Decision:** Migrate the sole UI caller directly to the existing native endpoint and camel-case field, carrying the selected version and Graph. Amend unclaimed Steps; replace claimed ordinary Steps and select the returned Step. Exclude claimed bootstrap edits using the existing eligibility helper. Delete the obsolete route outright. Reject another endpoint, compatibility wrapper or parallel replacement implementation; keep conclude because its atomic evidence/Run contract differs.
- **Consequences:** Store remains the only lifecycle authority. Paused Runs with pending tools retain unknown/blocked reconciliation; no UI status override, automatic replay, new schema or model input is added. The existing Step-action regression covers the migration and bootstrap distinction; external UI VM/HTTP/SQLite transactions verify behavior without claiming full browser or remote-target acceptance.

## ADR 0034 — Project only the metadata a mutation response returns

- **Status:** accepted
- **Context:** Legacy title/status/reopen handlers called `legacyProject(...).project`, hydrating every graph node and Run and constructing discarded Intent projections. A populated real HTTP fixture read 203–205 nodes and 100–101 Runs per response while returning only metadata. The existing `legacyProjectInfo()` already defines that response shape; rename/status already return the updated native Project.
- **Decision:** Use those native mutation results directly, applying the canonical metadata projector only at the legacy representation boundary. After reopen, project the single Project record and return the original Hint. Keep the full legacy projection for actual detail/create responses. Reject a full-graph cache, a new mutation abstraction and unrelated API migration.
- **Consequences:** Mutation response construction no longer scales with accumulated graph/Run history. No persistence, transaction, status policy, schema, compatibility layer, model input or production control changes. Local HTTP counters and matching three-state contract checks substantiate removed work; individual request timing samples do not establish end-to-end gains.

## ADR 0035 — Reuse the Project already owned by the list

- **Status:** accepted
- **Context:** `/projects` loaded each Project, passed only its ID to `legacySummary()`, then read and parsed that same record again. A 20-Project HTTP fixture observed 20 redundant point reads; the native list read none.
- **Decision:** Pass the canonical Project into the existing summary helper, retain the aggregate count SQL and project only through `legacyProjectInfo()`. Migrate the sole production caller and existing regression. Reject a cache, another summary path and compatibility overloads.
- **Consequences:** One metadata read/parse per listed Project disappears. The synchronous route has no interleaved mutation between row loading and projection. Response/count semantics and the Store's transaction ownership remain unchanged; no new runtime mechanism or model input.

## ADR 0036 — Query conversation membership without projecting Worker history

- **Status:** accepted
- **Context:** A single-Run incremental poll hydrated every eligible historical Worker solely to derive mailbox IDs and returned a `workers` field unused by the only bundled consumer. With 1,000 unrelated historical Runs it hydrated 1,001 records. The initial 100-event page also read the same selected Run 102 times, repeatedly parsing its hidden checkpoint.
- **Decision:** Delete that payload and full-history projection from the conversation route; query only eligible Run IDs within its existing Project/Graph/Run scope. Keep the latest-500 mailbox selection before membership filtering. Capture the selected Run after the existing Graph validation and reuse it for ownership and event filtering. Retain the canonical Worker projection for actual roster/history callers. Reject a cache, response compatibility field, new helper layer and filtering messages before their existing window.
- **Consequences:** Conversation polling no longer constructs discarded Worker metadata or rereads the selected Run per event. Its consumed fields, validation order, event cursors, mailbox window and the real roster contract remain the acceptance boundary. No new controls, schema, dependencies or model input; local endpoint measurements do not establish remote Agent/Benchmark gains.

## ADR 0037 — Retire unused legacy Intent creation

- **Status:** accepted
- **Context:** Production UI already creates native Steps; the old Intent creation endpoint had only two test fixtures. It maintained a second request schema, snake-case mapping, implicit claim and magic bootstrap convention. The historical protocol still described it as available despite its broader retirement notice.
- **Decision:** Delete the route without forwarding compatibility. Migrate the lifecycle fixture to native Step creation and remove the duplicate plugin-declaration fixture already covered by native cases. Explicitly retire old creation in the historical protocol. Keep the used conclude transaction and legacy list/detail/export projectors; their responsibilities differ from creation.
- **Consequences:** One HTTP creation contract remains. Unused implicit claim/bootstrap creation semantics are intentionally retired rather than added to native schema. Store behavior, execution lifecycle, consumed conclude behavior and model/tool inputs remain unchanged. A real HTTP retired-route assertion prevents accidental reintroduction; no speed gain is claimed for an unused endpoint.

## ADR 0038 — Give Project creation one native HTTP contract

- **Status:** accepted
- **Context:** UI Project creation still used old POST and `bootstrap_enabled`, while consuming only `project.id`. That response discarded Store's native Graph and rebuilt a legacy projection, adding one graph read and one Run-history read. Native POST already returns the required identity and state.
- **Decision:** Migrate UI and the remaining HTTP fixture to native POST/`bootstrap`; register creation once outside the dual-prefix read/mutation loop and delete old POST plus its creation alias. Keep nullable Hint normalization and the consumed legacy read fields. Reject a forwarding route, compatibility field mapping or second creator.
- **Consequences:** Project creation has one request vocabulary and one response implementation. Existing UI form/navigation effects, mode, bootstrap, hints and actor provenance remain the behavior boundary. Unknown fields retain the existing schema policy; removing the alias does not introduce a new rejection. Query counters prove removed work, not end-to-end speed or Token gains.

## ADR 0039 — Retire the legacy Project detail GET

- **Status:** accepted
- **Context:** The bundled UI already reads the native graph route. The old Project detail GET remained only in lifecycle/test fixtures and rebuilt a legacy Intent/Fact projection; the same route path still has separately used DELETE and metadata/lifecycle contracts. `legacyProject()` also has a real YAML/Timeline export caller.
- **Decision:** Register the existing native `GET /v2/projects/:project` behavior once, delete only `GET /projects/:project`, and migrate the remaining detail-read fixtures/waiters to the native route. Keep the actual export projection in `legacy.ts`; do not forward the retired detail route or merge native overview/Graph shapes.
- **Consequences:** General and Benchmark `graphId` behavior is unchanged, including the current distinction between absent and empty `graphId`. Old detail reads return 405 while the same path's DELETE remains; deletion waiters read native active/deleting/removed state. No legacy detail response alias remains, while actual YAML/Timeline export callers retain their distinct contract.

## ADR 0040 — Make the consumed export projection pure

- **Status:** accepted
- **Context:** After retiring old detail GET, export is the sole production `legacyProject()` caller. Its query-owning projection hydrates a Graph that export immediately reads again; Timeline also loads full Run/checkpoint history although its renderer does not consume the sole Run-derived field, `last_heartbeat_at`. YAML/Timeline are actual UI and documented export contracts.
- **Decision:** Change the existing projector directly to `legacyProject(Graph, Run[])`, migrate all three callers and delete the old signature. Export owns one scoped Graph read, passes no Runs for Timeline and retains real history for YAML. Give `legacyIntent.from` its own ID array: sharing the selected Graph's `sourceIds` would introduce YAML aliases that did not exist when the two projections read separate Graphs. Keep the same projector and response shape; reject Store/Graph overloads, optional cached input, forwarding facades or a parallel Timeline representation.
- **Consequences:** Query ownership is explicit and discarded hydration is removed. Benchmark overview, Graph isolation, format/error order, Store transactions and exported fields stay at their existing owners. The change adds no model input, concurrency policy, runtime control, dependency or permanent test case.

## ADR 0041 — Bound runtime closure at built-in owners and extension inputs

- **Status:** accepted
- **Context:** Earlier maps left computed/generated/native loading pending as one open-ended task. Catalog display labels, finite executable targets, platform-selected native dependencies and arbitrary user modules have different owners and cannot share one exhaustive loadability rule.
- **Decision:** Close the finite built-in inventory with current-source AST edges, byte-verified generated DSH owners, actual definition imports and native loader/package provenance. Classify the two type-containing syntax SCCs separately from runtime dependencies. Keep user plugin modules and Cordis patches/includes as extension inputs; keep platform execution and transitive vendor-cycle analysis as explicit evidence limits. Reject a generic runtime scanner, blanket catalog assertion, plugin restriction or new CI mechanism without a demonstrated defect.
- **Consequences:** The map has a finite, reviewable boundary without pretending to enumerate user code. No production code, module ownership, loading behavior or existing architecture guard changes. macOS definition/native-binding probes do not establish Windows/WSL execution or every plugin activation stack.

## ADR 0042 — Give Project metadata and Hint writes one HTTP contract

- **Status:** accepted
- **Context:** Three bundled UI writers still used old title/status/Hint paths while equivalent native registrations already existed. The UI consumes only native `title`/`status` or ignores Hint response data; one completed-Project Hint fixture was the remaining old-path caller. Historical protocol sections also described retired claim/lease behavior.
- **Decision:** Migrate all four callers to the existing native paths and register each native writer once. Delete the old registrations and metadata projection branches directly. Keep the two list shapes and separately used conclude/complete/reopen contracts; retain reopen's metadata projector. Preserve evaluation/error order, Graph event ownership, explicit empty `graphId` and UI concurrency. Reject forwarding aliases, new version controls and response compatibility mapping.
- **Consequences:** One write path remains per operation, with native Project vocabulary and the existing Commander/Hint transaction. Correct the three protocol sections to actual Store behavior. No new schema, model input, runtime control, dependency or alternate implementation.

## ADR 0043 — Keep one consumed Project list contract

- **Status:** accepted
- **Context:** The remaining prefix loop exposes a raw native Project list with no current repository caller alongside the UI's summary list. UI cards consume five counts and `created_at`; raw Project rows cannot replace that summary without losing data or adding per-Project queries. `fact_count` also includes the root Goal alias, so relabelling it as a native Fact count would change meaning.
- **Decision:** Delete only `GET /v2/projects` and register `GET /projects` directly with the existing summary projector. Keep native POST creation, native detail and the consumed summary semantics. Reject forwarding aliases, a new camelCase format, per-Project UI requests and deleting summary fields solely for their legacy names.
- **Consequences:** One list implementation remains without a caller migration or query increase. Retired GET returns 405 while POST still owns the same path. Real summary bytes, UI values and read-only state are the acceptance boundary; external clients not present in the repository have not been observed. No measured runtime speed or Token gain is claimed for deleting an unused endpoint.

## ADR 0044 — Delete unread Workbench projections at their shared owner

- **Status:** accepted
- **Context:** Both the direct Workbench route and Commander composition use `projectWorkbench()`. Neither the bundled UI nor `LegionStore.board(snapshot)` consumes its top-level capacity, planners or anomalies. The snapshot repeats Graph planner data and Worker status already owned by the consumed records; capacity additionally performs a Project read and active-Run COUNT per Graph on every poll.
- **Decision:** Delete those three fields and their dedicated local Step-limit read directly from the shared projector. Preserve native Graph planners, Worker status/history/labels, all other snapshot fields and the existing board contract. Keep `planningCapacity()` at actual Store admission and planning-context consumers; reject a capacity cache, optional payload flag, compatibility fields or a second Workbench format.
- **Consequences:** Polling no longer performs the unused per-Graph capacity queries or repeats planner/error projections. Actual UI/HTTP/SQLite behavior and retained response fields define parity; no lifecycle, error boundary, scheduling, input schema or model context changes. Repository caller proof does not establish arbitrary external-client usage.

## ADR 0045 — Read bounded tool rosters through the existing Worker pager

- **Status:** accepted
- **Context:** Benchmark Commander/General `legion_roster` returned the latest 100 Workers after hydrating every historical Run through an unbounded forwarding helper. The existing Workbench reader already preserves full ordinal/assignment indexing while hydrating only a requested page. Production task tools enter through `graphTools()` with a Graph Store; five old fixture constructions bypassed that context.
- **Decision:** Export the existing `readWorkerInstances()` directly, delete `workerInstances()` and migrate all callers. Rich rosters request its existing 100-item page with no active-Run expansion, retain their role filter and delete the redundant final slice. Migrate the five fixtures to their known Graph Store, matching production; keep General-mode Commander on its distinct active-only roster. Reject a new Graph selector, validation, compatibility branch, alternate pager or bounded-after-Project-filter approximation.
- **Consequences:** Rich roster output and tool declarations stay unchanged while full Run details are bounded to 100. Full position indexing remains before paging, preserving historical numbering and missing-assignment errors even outside the page. Commander remains Project-scoped; task General remains Graph-scoped. No tool schema, prompt, lifecycle or scheduling policy changes.


## ADR 0046 — Aggregate task-list statistics without projecting audit history

- **Status:** accepted
- **Context:** `/audit/tasks` parsed every audit Run and allocated/sorted/filter arrays solely for three statistics. The separate canonical `tokenUsage()` ledger still needs audit rows for role/cache buckets and campaign replacement; the Run-detail route genuinely consumes full metadata.
- **Decision:** Replace only the list statistics with one Project-indexed scalar aggregate in the existing handler. Preserve missing/null timestamp behavior using the count comparison, keep final list ordering and all response fields, and retain the detail reader and single usage implementation. Reject cached-row parameters, a parallel usage total, a new facade and compatibility branches.
- **Consequences:** Statistics stop returning full metadata rows to JavaScript. SQL still scans that Project's audit entries, and usage still reads its own ledger; this does not remove all history work or establish an end-to-end latency gain. The existing list case now asserts actual Store output rather than SQL string counts.

## ADR 0047 — Select scoped Project inventory before JSON hydration

- **Status:** accepted
- **Context:** Chief tools and Project-scoped Legion views called `Store.projects()`, which fetched and parsed every Project before filtering the selected identity. Production creation/update paths keep SQL and JSON identities equal.
- **Decision:** Push the existing truthy scope into `WHERE id=?` and delete the post-parse filter. Preserve raw JSON, ID order and global reads. Reject `project()`/`forProject()` substitution, caches, duplicated parsers and compatibility for manually conflicting identities.
- **Consequences:** Scoped reads hydrate only their own row and stop inheriting foreign JSON parse failures. Selected/global parse errors and scope-validation contracts remain explicit; deleted views still return `[]`. No database write, tool-schema, context or scheduling change.

## ADR 0048 — Select Token usage Projects through the raw inventory owner

- **Status:** accepted
- **Context:** `tokenUsage(projectId)` parsed the full Project inventory before filtering to one ID, multiplying inventory hydration in task lists and Commander summary polling. The raw inventory owner already enforces Project scope and production SQL/JSON identity.
- **Decision:** Give `Store.projects()` one optional truthy selector, intersect it with its existing scope, and migrate `tokenUsage()` directly. Delete the JS filter. Reject a normalized `project()` substitution, a second parser, inferred scope for audit SQL, caches and compatibility branches.
- **Consequences:** Selected usage hydrates only its selected raw Project. Global/empty-selector reads, all four Token buckets and campaign replacement remain separate unchanged contracts. Conflicting selectors yield an empty inventory; selected/global parse errors still propagate while unrelated foreign corruption stops leaking into a selected read. No schema, model input or lifecycle change.


## ADR 0049 — Use direct predicates for canonical audit usage

- **Status:** accepted
- **Context:** Optional-OR predicates forced Project/Run usage reads to scan all audit history despite existing indexes. The canonical ledger and its accumulation order remain necessary.
- **Decision:** Replace the optional-OR statement with one inline nullish predicate builder. Preserve empty-string filters, raw row order and the existing decoder/accounting. Reject new indexes, caches, helpers and compatibility scans for unrelated malformed JSON.
- **Consequences:** Actual task-list audit fullscan steps fall from 7,112 to zero; global reads still scan their required rows. No response, schema, lifecycle, model input or concurrency change, and no end-to-end speed claim.


## ADR 0050 — Resolve audit-event Graph membership by the existing Run key

- **Status:** accepted
- **Context:** Graph Events materialized Run IDs by scanning all audit Runs before selecting an event page. The local Run-detail reader also retained an uncalled global branch, although its sole caller always supplies the validated Project.
- **Decision:** Use one correlated `EXISTS` predicate on the existing Run primary key, retain the original binding tuple and delete the optional Project/global Runs branch. Reject a second implementation, new index/cache/helper and the Project-filtered `IN` alternative: it still materializes Run IDs and measured worse on the fixture's dominant Project. Keep the real full-metadata Runs contract rather than imposing a new page.
- **Consequences:** Five actual populated Graph pages retain exact raw responses and ordered event rows while fullscan steps change 1,016→0→1,016 across baseline/modification/rollback. Scope checks, event paging/projection, schema, model input and concurrency remain unchanged. This is measured SQLite work on a fixed fixture, not a universal latency claim.

## ADR 0051 — Publish Session ownership after native durability

- **Status:** accepted
- **Context:** JSONL Session creation is lazy. Live first activation failed to load the external runtime's native flock addon after RedX had already published `hasSession:true`, leaving no durable history and correctly blocking historical-session recovery.
- **Decision:** Initialize newly created Campaigns with `hasSession:false`; await the existing native Session flush before publishing `true`. Preserve the thrown dependency error code. Keep recovery's refusal to recreate missing recorded history; repair only the observed zero-execution record as an explicit operator action. Build missing runtime artifacts through the existing upstream build, without fallback or a second builder.
- **Consequences:** One native durability barrier per fresh activation, no extra model input or concurrency control. Real offline failure/fix/rollback verifies ownership and recovery with zero model requests. The Commander concurrency fixture uses only canonical `workspace-root/change`, retaining cwd and Session continuity assertions.

## ADR 0052 — Omit absent knowledge fields at their producer

- **Status:** accepted
- **Context:** The real local `knowledge_query` returned an explicit `database:undefined` when its optional offline data package was absent. JSON text omitted it, while the native DSH result snapshot correctly rejected the raw non-JSON value.
- **Decision:** Omit the absent optional property in `vulnerabilitySearch()` and keep the existing missing-data diagnostic. Reject a bridge-wide serialization round trip, fallback, retry or second result implementation.
- **Consequences:** The same local production-tool query fails/passes/fails at baseline/fix/executable rollback. One assertion in the existing FTS test covers the JSON boundary; schemas, role prompts, concurrency and configuration are unchanged.

## ADR 0053 — Admit queued reports at the owning planning activation

- **Status:** accepted
- **Context:** Native `concludeTurn` drains next-step input. A report arriving during General completion therefore started extra model steps after RedX had marked the activation finished. Merely requeuing the report also exposed a first-launch ordering defect: it could miss the first native claim and remain pending behind an acknowledged event.
- **Decision:** Requeue only unread Legion references at planning completion, remove their native queued copies, and attach the mailbox before constructing the next launch. The initial scan injects without waking; the caller's one launch claims that input. Later idle/running delivery keeps its existing steer/inject behavior. Retain the completion guard, message identity and original event/cursor ownership; reject new queues, polling, wake events, prompts and compatibility paths.
- **Consequences:** The actual offline Host, Scheduler and DSH reproduce four/two/four model requests and one/zero/one post-completion rejections at baseline/fix/executable rollback. One report is admitted once in the next activation's first step, using the same Run/Session and original event. Existing mailbox tests and independent cursor-order review pass. No live speedup or new remote-session capability is claimed.

## ADR 0054 — Inherit the local environment and make explicit overrides reversible

- **Status:** accepted
- **Context:** Configured Benchmark Python/PATH values selected a project virtual environment instead of the user's local environment. Removing a common-env override also deleted an original ambient value, breaking native subprocess Python lookup. Deployment exported private installer paths and caches into the launched service.
- **Decision:** Both platform adapters call inherited `python3`; delete the dedicated interpreter selector. Remember an environment key's original value only for its explicit override lifetime, restoring it on removal. Keep installer exports in a subshell, prepare the SDK from its existing requirements in the local Python environment, and retain only the container's build-owned Python on the container PATH. Do not add a second environment resolver, fallback, configuration option or global tool-path injection.
- **Consequences:** Real subprocess baseline/fix/rollback loses/restores/loses local PATH and virtual-environment state; adapter subprocesses choose dedicated/local/dedicated Python with unchanged CLI arguments. Existing tests cover both owners. Credential filtering and explicit forwarding, role/tool schemas, concurrency and model input remain unchanged. Explicit versioned environments for specialized tools are retained without becoming the service's general Python environment.

## ADR 0055 — Ship LeanREA as an ordinary shared Skill

- **Status:** accepted; supersedes the task-plugin catalog retained by ADR 0016
- **Context:** `redx-reverse` registered no tools. It mounted a second skill-filesystem Provider for one Skill and prepended `node_modules/.bin` to PATH, while requiring its own catalog, availability gate and read-only plugin-Skill path in Engine and UI.
- **Decision:** Move the Skill, licenses and upstream pin to `skills/leanrea/`; delete the plugin, `TASK_PLUGINS`, `availableForTask()` and plugin-owned Skill handling. Set PATH in `mountExecutionTools()`. Keep `ghidra-headless` separate: it is hidden when Ghidra is absent, while LeanREA covers targets that do not need it.
- **Consequences:** LeanREA is enabled, disabled and edited on the Skill page like any other Skill. A previous `redx-reverse` stop or uninstall is dropped from the manifest, so LeanREA becomes available until disabled there. The Commander's temporary shell now lists it too. Tool schemas are unchanged.
