# Architecture governance task pool

## Next

- [ ] Inventory Engine↔DSH static and dynamic imports; classify shared contracts, host adapters, and runtime-owned implementation imports.
- [x] Guard the confirmed Engine rule that implementation modules do not import the package composition root.
- [ ] Inventory Engine↔DSH imports before considering broader import-boundary enforcement.
- [ ] Trace role/tool vocabularies across TypeScript, `static/`, Rust, schemas, and persisted configuration; record canonical source per concept and preserve legacy/API semantics.
- [ ] Decide whether the repository's package-manager declaration or CI/lockfiles are authoritative before changing installation workflows.
- [ ] Map Store persistence/migration/query seams and identify a cohesive extraction candidate with direct callers and behavior tests before splitting.
- [ ] Inspect DSH plugin lifecycle/catalog and Engine operation/action contracts for demonstrated duplicate logic and ownership boundaries.
- [ ] Extend architecture maps for configuration, errors/retries, logging, auth, UI state, caching, tests and build tooling with source-backed ownership and known contracts.
- [ ] Reassess import cycles using dynamic loading and generated/native boundaries; the current TypeScript scan is not a complete runtime graph.

## Completed

- [x] Move `ProbeModel` ownership from the `index.ts` composition root to `config-api.ts`, preserving the public root export.
