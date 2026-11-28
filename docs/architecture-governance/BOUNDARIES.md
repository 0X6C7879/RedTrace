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

DSH resolves several host-owned capabilities through declared paths rather than ordinary TypeScript imports:

- `packages/redtrace-dsh/src/plugins.ts` declares Engine feature modules for scheduling, offline knowledge, operation execution, and pivot runtime.
- `packages/redtrace-dsh/src/spill.ts` loads Engine's native helper binary; `tool-domains.ts` also lazy-loads that binary and reads the native domain catalog JSON.
- `packages/redtrace-dsh/src/execution-tools.ts` resolves the Engine-installed web-search dependency.
- `packages/redtrace-engine/compat/cordis.mjs` is the host composition point; DSH's own scheduler comments that the Engine owns the production loop.

These bridges are real dependencies and currently make the package boundary host-integrated rather than independently publishable. Keep them intact until loader resolution, lifecycle, native build, and all callers are traced; a direct-import allowlist does not police these string-based paths.

## Not established yet

- Whether each plugin path can be expressed through a smaller stable host interface without a new forwarding layer.
- The complete graph of computed module loading, generated JavaScript, native linkage, and dependency package resolution.
- Whether any of these runtime bridges are redundant or part of an external/plugin contract.
