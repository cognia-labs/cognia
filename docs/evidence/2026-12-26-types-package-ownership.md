# Evidence ledger: types and package ownership

- Status: verifying
- Lane: standard
- Created: 2026-12-26
- Updated: 2026-12-26
- Related: [ADR-0250 §14](../content/docs/en/adr/0250-the-runtime-is-a-headless-kernel-the-desktop-embeds.md), [package audit](../reports/2026-12-19-duplicate-implementation-audit/03-packages.md), ce1681009a, d7d2545299

## Original request

> 那你全面检查一下 types 和 packages，看看之前的分包还有哪些没做完，哪些又出现了退化，确认有问题的直接修复，不要只看 document

## Knowledge

| ID  | Statement                                                                                                                                                     | State    | Basis                                                                                                 | Depends on |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ----------------------------------------------------------------------------------------------------- | ---------- |
| O1  | At intake the SDK root loaded a host function and a new contract test imported a host fixture.                                                                | Verified | 2026-12-26, sdk-standalone-baseline.json and pnpm plugin:sdk:standalone on dev plus local changes     | -          |
| O2  | At intake the app document declarations omitted engine, structure, sourceSegments and tables.                                                                 | Verified | 2026-12-26, types/document/document.ts and packages/document/src/types.ts                             | -          |
| O3  | The prior removal of 202 forwarders and the root barrel remains effective.                                                                                    | Verified | 2026-12-26, historical path set and TypeScript resolution over the working tree                       | -          |
| O4  | The static check covered 22 source packages and checked dependency declarations in three. Expanding both checks reproduced 38 source references in violation. | Verified | 2026-12-26, `scripts/gates/check-package-boundaries.mjs` before and after on the same package set     | -          |
| O5  | The headless task lease dropped two capability fields and restored OpenCode form input counted UTF-16 units.                                                  | Verified | 2026-12-26, `lib/gateway/host-task-lease.test.ts` and `packages/agent-opencode/src/v2-client.test.ts` | -          |
| G1  | Keep shared contracts independent and remove verified drift while preserving runtime and public surfaces.                                                     | Agreed   | User request, 2026-12-26                                                                              | -          |

## Problem frame

Check the dependencies and type owners of every package and application type directory. Preserve explicit port contracts and intentional isolation. Repair reproducible violations and add checks against their recurrence (O1–O3, G1).

## Ownership and migration results

The scan covered 57 manifests, including 54 source packages and three platform binaries. The root had 157 TypeScript files, including 37 ports. No historical forwarding path had returned. A TypeScript resolution check over 32,523 working-tree files found no stale or unresolved references to the removed type paths.

| Area                 | Owner and change                                                                                                                                                                                                                                                 |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Documents            | `@cognia/document/types` owns parser results and knowledge files. Nine parsers import their result contracts. The chunk type comes from the embedding package. App storage, versions and formatting remain local.                                                |
| Providers and traces | Protocol adapters and tool routes resolve to `provider-types`. Provider registry logic lives in `provider-core`. Span types come from `agent-trace`. These changes retain the backend selector and hook span kind.                                               |
| Gateway and agents   | `agent-contracts/gateway-task` owns shared metadata. The headless lease preserves decisions and endpoint lists, leaving pricing on the host. The form and runtime share Unicode length checks. Work submission reuses the execution validator's result type.     |
| SDK                  | `plugin-contract` owns effort selection, renderer types and MCP block helpers. The app and SDK share the logic. `provider-types` owns the offline capability data and lookup. Sync, Tauri resources, sidecar and the headless bundle check use the new location. |
| RAG and vector       | A shared readiness registry factory creates two independent stores. Provider IDs such as `constructor` now receive a string label.                                                                                                                               |
| Router + Fusion      | The host and the engine share token estimation in `primitives`. The CLI registers public fetch without loading web evidence. The prompt catalog loads all eight role definitions on demand.                                                                      |
| Other regressions    | The pet tool type includes `pet_deliver`. Node can import the redaction package and the compiled schema validator. The synthetic memory evaluation explicitly opts in to learning. Production defaults remain unchanged.                                         |

The duplicate scan grouped exported type aliases and interfaces by name across top-level package and app type directories. For normalized declarations of at least 65 characters, the count of names with identical copies fell from 109 to 10. This metric identifies candidates, not behavioral equivalence. The remaining matches cover two overlay option types with different registry defaults, two independent agent client wire types, the hooks source union and five generation types kept independent by the web-search package. The last group has parity tests.

The root `types/plugin` compatibility entry serves the pinned plugin mirror. `types/browser-companion` exposes selected client types. Mixed app extensions and module ports still have active consumers. A2UI and Feishu remain source-only per `pnpm-workspace.yaml` until the authoring kit is repinned.

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                   |
| ------------ | ------ | --------------------------------------------- |
| scale        | high   | App and workspace packages                    |
| technical    | medium | Type resolution and package exports           |
| coupling     | high   | SDK, app, CLI, independent builds             |
| requirement  | low    | Preserve consumer behavior                    |
| verification | medium | Headless gates plus scoped builds             |
| risk         | medium | Shared working tree and public type contracts |

## Risks

| ID  | Risk (impact)                                            | Severity | Source | Claim                                                        | Refuted by                                                                         |
| --- | -------------------------------------------------------- | -------- | ------ | ------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| R1  | Consumers depend on the host or a missing workspace edge | medium   | O1     | Packages resolve without host source                         | Host import or undeclared edge                                                     |
| R2  | Stale copies hide fields or change behavior              | medium   | O2     | Consumers use the owning shapes and retain runtime semantics | Divergent parser results, missing exports or shared state across isolated adapters |
| R3  | A local clean check hides a broader integration failure  | medium   | O3     | Prior failures remain attributable                           | New diagnostics or files outside the owned scope                                   |

## Verification obligations

| ID  | Risk   | Method                                                        | Independence | Evidence                                                                                                                                                                    | Coverage                                                                          | Status |
| --- | ------ | ------------------------------------------------------------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ------ |
| V1  | R1     | Scan all source packages, SDK standalone and dependency gates | tool         | Package, SDK standalone, router-fusion and brain gates passed. The SDK baseline shrank to zero. The frozen workspace install passed.                                        | 54 source packages, runtime and type imports, source aliases, new star forwarders | passed |
| V2  | R2     | Co-located behavior and contract tests                        | tool         | 1,187 package and type suites passed, 16,932 tests passed and one skipped. An additional 24 host suites passed with 386 tests. Node checks passed 71 tests.                 | Host, app, CLI, package and sidecar consumers                                     | passed |
| V3  | R3     | Build, typecheck, lint and compare pre-existing failures      | tool         | Package builds, sidecar typecheck, 111-file ESLint and Prettier checks, i18n and CLI author declarations passed. Root typecheck and broader gates failed as recorded below. | Shared checkout                                                                   | failed |
| V4  | R1, R2 | Install and execute packed SDK                                | real-env     | 55 typed exports, ESM and CJS, isolated Deep Research compile, 94 author declarations and SDK performance checks passed                                                     | Local consumer without host aliases                                               | passed |

## Decisions

| ID  | Date       | Decision                                                                     | Action    | Based on               | Reversal trigger                                                     |
| --- | ---------- | ---------------------------------------------------------------------------- | --------- | ---------------------- | -------------------------------------------------------------------- |
| D1  | 2026-12-26 | Use existing package owners and enforce independence through existing gates. | implement | G1, O1, O2, O3, O4, O5 | A package needs host state or a compatibility consumer loses its API |

## Residual risks

| ID  | Residual                                                | From | Why still open                                                                                                                                                                                        | Next action                                                                                                                                                            | Status |
| --- | ------------------------------------------------------- | ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| X1  | The shared checkout fails root typecheck                | V3   | Nine existing diagnostics in the pinned workflow plugin tests and a missing memberSessionId in the concurrently edited room test                                                                      | Align the upstream plugin fixtures, regenerate and validate the authoring kit before repinning it, and finish the separate room change. Do not edit the plugin mirror. | open   |
| X2  | Other repository gates remain red                       | V3   | Module ownership, settings store count, a private CLI import of sidecar proxy policy, and a missing team-files hook test. The static export reviewer also found existing SQLite boundary diagnostics. | Resolve the unrelated shell, SQLite, proxy and hook issues with their owners.                                                                                          | open   |
| X3  | Five wider prompt tests fail outside the migrated roles | V3   | Missing pet watch-news override coverage and missing labels for pet news and team autonomy in both locales. The eight migrated roles pass their identity and order check.                             | Add those independently owned prompt tests and translations.                                                                                                           | open   |
| X4  | Live host integration remains unverified                | V2   | The actual elicitation dialog was exercised in an isolated browser in both languages. Full desktop, mobile and live OpenCode sessions were outside the local checks.                                  | Confirm behavior in a release build with a bound host.                                                                                                                 | open   |

## Outcome

| ID  | Signal                                                             | How / when measured                             | Result                                                                                                                   | Status |
| --- | ------------------------------------------------------------------ | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------ |
| M1  | Packages no longer require host source and known type copies agree | Re-run the inventory and packed consumer checks | Zero source boundary violations and zero SDK host references. The expanded gate caught all three negative fixture cases. | met    |
