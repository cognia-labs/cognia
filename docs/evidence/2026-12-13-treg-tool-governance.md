# Evidence ledger: treg tool governance

- Status: verifying
- Lane: deep
- Created: 2026-12-13
- Updated: 2026-12-14
- Related: [Plan](../plans/2026-12-13-treg-tool-governance.md)

## Original request

> 完整实现，遇到问题就修复，及时清理死代码和过时代码

## Knowledge

| ID  | Statement                                                                                                        | State    | Basis                                                                                                      | Depends on |
| --- | ---------------------------------------------------------------------------------------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------- | ---------- |
| O1  | Before the change, routing had only tests as callers. Typed output consumers require complete objects.           | Verified | 2026-12-13 source review of integrations-bridge, workflow, plan, routing and 85 plugin manifests           | -          |
| O2  | Before the change, releases shipped archives and checksums. Stop already handled in-flight cancellation.         | Verified | 2026-12-13 release.yml and supervisor.test.ts, four Stop tests passed                                      | -          |
| G1  | Implement the six reviewed workstreams and retire obsolete paths.                                                | Agreed   | User follow-up 2026-12-13                                                                                  | -          |
| C1  | Retain authorization and typed downstream data. Preserve explicit user choices and prior working tree changes.   | Verified | ADR-0246, ADR-0250 and AGENTS.md 2026-12-13                                                                | -          |
| O3  | On a fixed sample, a summary and a field page reduced model-facing JSON bytes without a second upstream request. | Verified | 2026-12-13 [direct and deferred results](2026-12-13-tool-entry-matrix.md#recovery-on-a-single-ai-sdk-host) | O1         |

## Problem frame

G1 covers the execution paths in the review. O1 makes a general provider waterfall premature. Support bounded recovery on the execution Host. Preserve the reviewed exclusions for third-party billing, custody and production deployment.

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                                      |
| ------------ | ------ | ---------------------------------------------------------------- |
| scale        | high   | Separate Host, sidecar, browser, CLI and release jobs            |
| technical    | high   | Lifetime and output contracts differ across runtimes             |
| coupling     | high   | Consent, retrieval, workflow data and provider selection         |
| requirement  | medium | Use the reviewed rollout and keep side effects explicit          |
| verification | high   | Real device, OAuth and release checks require external state     |
| risk         | high   | Credential handling, duplicate writes, publication compatibility |

## Risks

| ID  | Risk (impact)                                        | Severity | Source     | Claim                                                  | Refuted by                                                                |
| --- | ---------------------------------------------------- | -------- | ---------- | ------------------------------------------------------ | ------------------------------------------------------------------------- |
| R1  | Inconsistent request behavior                        | high     | P0-1, P1-4 | Bounded requests and consistent controls               | A rejected operation dispatches or response exceeds its bound             |
| R2  | Unrecoverable model output                           | high     | P0-2       | Readers recover fields without corrupting consumers    | Wrong session, broken page or changed machine output                      |
| R3  | Misrouted requests                                   | high     | P1-3, P2-5 | Discovery respects permissions and choice              | Replayed writes or unreviewed grouping                                    |
| R4  | Lost data, implicit authorization or broken installs | high     | P2-6       | Explicit OAuth, field checks and consistent signatures | Unrequested grant, silent missing fields or incomplete signed publication |

## Verification obligations

| ID  | Risk        | Method                                     | Independence | Evidence                                                                                                                                                                                                                                                                                            | Coverage                                                                                                                                       | Status  |
| --- | ----------- | ------------------------------------------ | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| V1  | R1          | Transport and dispatch                     | tool         | 2026-12-13 network tests passed in Jest, native HTTP and plugin bridge tests passed (46 and 77), and the [entry matrix](2026-12-13-tool-entry-matrix.md) passed all 12 local cases.                                                                                                                 | Synthetic responses, local managed proxy and Bun, eight entry points with explicit evidence boundaries.                                        | passed  |
| V2  | R2          | Execute direct and deferred MCP            | tool         | 2026-12-13 [AI SDK tests](../../sidecar/src/runtimes/ai-sdk/index.test.ts) and [archive](../../sidecar/src/runtimes/ai-sdk/tool-result-archive.test.ts) passed. Both modes reduced 9703 bytes to 155 plus a 92-byte page, one source call each.                                                     | UTF-8 serialized model outputs, held permissions, PII review, expiry, discarded results, unavailable reader and disabled compaction.           | passed  |
| V3  | R3          | Exercise the gateway, send path and search | tool         | 2026-12-13 [routing](../../lib/external-services/routing.test.ts) and [search](../../sidecar/src/tools/adapters/ai-sdk-tool-search.test.ts) passed. Four fixed queries had two first-choice hits before grouping and four afterward, with zero provider calls.                                      | Synthetic duplicate providers, session isolation, stale and missing observations, unchanged explicit names and live refresh on retained turns. | passed  |
| V4  | R4          | Preset, field and signing checks           | tool         | 2026-12-13 browser preset component, temporary CLI home, [offline field checks](../../lib/plugin/eval/eval-runner.test.ts) and 71 Node release checks passed. A temporary signer and a verifier built with its public key verified all five fixture names and rejected wrong or missing signatures. | Local rendering and callback, inactive and activated CLI key paths, one real local archive and four fixtures.                                  | passed  |
| V5  | R1,R2,R3,R4 | Service, device and CI acceptance          | real-env     | Only isolated local trials were performed.                                                                                                                                                                                                                                                          | Packaged desktop, mobile, paired Host, live consent, production release.                                                                       | blocked |
| V6  | R1,R2,R3,R4 | Shared checkout gates                      | tool         | 2026-12-14 see [follow-up checks](#follow-up-checks).                                                                                                                                                                                                                                               | Repository-wide checks include work by concurrent sessions.                                                                                    | failed  |

## Decisions

| ID  | Date       | Decision                                                                      | Action     | Based on    | Reversal trigger                          |
| --- | ---------- | ----------------------------------------------------------------------------- | ---------- | ----------- | ----------------------------------------- |
| D1  | 2026-12-13 | Separate the controls by execution owner, preserving existing stop semantics. | implement  | G1,O1,O2,C1 | Failing entry parity                      |
| D2  | 2026-12-13 | Measure model payload recovery on a single Host before further distribution.  | experiment | G1,C1       | Incompatible output or unsupported reader |

## Residual risks

| ID  | Residual                                                                                                                      | From | Why still open                                                | Next action                                                                                                                                                  | Status |
| --- | ----------------------------------------------------------------------------------------------------------------------------- | ---- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------ |
| X1  | Browser requests cannot pin DNS. Public native destinations must also resolve locally under the current managed proxy policy. | V5   | Platform limits and existing proxy policy.                    | Verify the configured deployment on each target device and proxy before rollout.                                                                             | open   |
| X2  | A device or session switch does not transfer active result handles.                                                           | V5   | Archives are deliberately local and expire.                   | Compare cancellation and recovery on paired devices and both engines before broadening support.                                                              | open   |
| X3  | Live authorization and production signatures remain unverified.                                                               | V5   | No live consent, payment, production key or release was used. | Exercise catalog-only consent, then follow the [release procedure](../../crates/cognia-cli/README.md#rolling-out-archive-signatures) with the release owner. | open   |
| X4  | Repository-wide checks include independent changes.                                                                           | V6   | Other jobs are modifying the same checkout.                   | Run the failed checks again after the owning changes settle. Keep existing baselines.                                                                        | open   |

## Outcome

| ID  | Signal                                                                                     | How / when measured                                 | Result                                                                 | Status |
| --- | ------------------------------------------------------------------------------------------ | --------------------------------------------------- | ---------------------------------------------------------------------- | ------ |
| M1  | The reviewed operations run with explicit choices, bounded results and no duplicate calls. | Local regression and release fixtures on 2026-12-13 | The local cases in V1 through V4 passed. Live acceptance remains open. | met    |

## Follow-up checks

On 2026-12-14 the expanded Jest run passed 2,193 tests in 49 suites with the offline prefix check enabled. A separate serial sidecar run passed 540 tests across 21 targeted suites with local Bun, including all six OAuth suites. These are overlapping selections relative to the 2026-12-13 runs. No production service, metered model, signing account or paired device participated.

- **R1 and R3.** [Grant tests](../../lib/integrations/action-runner.consumer-grants.test.ts) exercise revocation before and during body consumption. [Integration tests](../../lib/integrations/action-runner.test.ts) cover Slack argument rejection, empty 200 responses and malformed 503 responses with a single dispatch. The [MCP tool tests](../../sidecar/src/mcp/client/tools.test.ts) use the SDK timeout error. [Search tests](../../sidecar/src/tools/adapters/ai-sdk-tool-search.test.ts) retain alternatives within a UTF-8 byte limit and check schema cursors.
- **R2.** [Single and dual slot checks](2026-12-13-tool-entry-matrix.md#follow-up-on-2026-12-14) exercise the recovery path under the smallest positive setting. Local sessions retain reviewed handles until expiry or eviction. Paired requests clear handles and invalidate pending conversions.
- **R4.** Both installed MCP clients ran against deterministic local discovery and registration responses. The [CLI](../../cli/src/mcp/oauth-flow.test.ts) and [desktop helper](../../sidecar/src/mcp/oauth/flow.test.ts) captured only `treg:catalog` on registration and consent when the simulated server proposed additional scopes. The tests stop before live consent. [Grant checks](../../lib/mcp/oauth-tauri.test.ts) refuse wider and unverified stored grants for scoped configurations. Unscoped configurations keep their existing behavior.
- **Settings.** An isolated browser page with outbound connections disabled mounted the actual Chinese and English preset grids and editor. Renaming Treg, toggling JSON and saving kept it disabled with its scope in the saved object and portable JSON. Explicit scope deletion retained a separate timeout field. The full panel, filter reset, delayed Dexie snapshot and copy restrictions have Jest coverage. The complete packaged settings route remains unverified.
- **Native grants.** The [desktop](../../crates/cognia-companion-rpc/src/mcp_oauth/mod.rs) and [headless](../../crates/cognia-companion-rpc/src/mcp_oauth/headless.rs) tests first received null in place of the saved scope. Both paths now project the granted scope alongside status or access data. The [helper](../../crates/cognia-companion-rpc/src/mcp_oauth/helper.rs) discards entries on failure, including a rejected refresh that echoes a stale grant. The previous saved entry remains intact. All 14 tests passed with `cargo test --locked -j 2 -p cognia-companion-rpc --lib mcp_oauth::` using in-memory test storage. No live keychain or desktop callback was exercised.
- **Review.** Independent local checks covered wiring, co-located tests, i18n, model-bound data and Rust response projections. The UI checks found no new untranslated strings. The existing model output review remains in place. The Rust review identified the failed refresh above. The regression test reproduced it before the fix. Static export review confirmed the shared module resolves for both clients.

### Repository checks on 2026-12-14

Repository-wide ESLint passed. The scoped ESLint and Prettier checks also passed across 50 TypeScript files. The CLI type check, standalone sidecar type check, agent contracts build, bilingual generation and sort, i18n lint, static export audit, Rust architecture audit and co-located test gate passed. Rust formatting passed on all three modified files. The original co-located test and type diagnostics recorded below have cleared.

The last root `pnpm typecheck` reported three TS2554 errors at `lib/scheduler/task-scheduler.test.ts` lines 266, 5833 and 5859. Each test invokes a callback with one argument where the current signature requires two. That file is under concurrent modification and was left intact. No type diagnostics remain in the reviewed files.

Three architecture audits still flag unrelated changes. The four sidecar import findings and three unmanaged fetch findings were byte-for-byte identical before and after this follow-up. The module audit contained no additional issue rows relative to the initial run. It still includes SSH workspace ownership, undeclared dependencies in eval and media, import boundaries, vendor checks and the settings importer count. No baseline was raised. The full app export, native feature build, device and production OAuth checks remain open.

## Validation notes

On 2026-12-13 the combined Jest run passed 2005 tests in 37 suites with the optional offline prefix measurement enabled. The serial sidecar run passed 578 tests in 28 suites with Bun enabled. These counts overlap the entry matrix and individual reruns. No coverage report was requested. The first concurrent run had timeouts in two process tests. Both passed at the original deadlines on the serial run. The Bun transport case also passed ten isolated repetitions.

The browser check ran the actual Chinese preset grid in an isolated React page with HTTP connections disabled. Searching for `价格` and selecting Treg returned `auth=oauth`, `https://treg.to/mcp/` and `scope=treg:catalog`. The full settings route was not verified. An unrelated filename broke a Tailwind glob in Turbopack and the webpack fallback did not complete within available resources. The panel and CLI tests separately verified disabled creation and explicit authorization.

The static export audit, Rust architecture gate, CLI typecheck, scoped ESLint, changeset validation and bilingual generation, key parity and sort checks passed. Repository-wide failures during the final pass involved module ownership, co-located tests, sidecar imports and network transports outside these changes. The new direct build-options import of external services was removed. The kernel now consumes the existing MCP runtime gateway. No gate baseline was increased.

### Historical shared checkout findings on 2026-12-13

These results describe the 2026-12-13 checkout. The existing gate baselines remained in place.

| Check                        | Observed result                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript                   | The CLI project passed. Checking all sidecar production sources and the 28 selected suites passed. The full root program reported a missing `NODE_ENV` and consequent child-process overload errors in [coding-loop.bundle.test.ts](../../cli/src/cli/coding-loop.bundle.test.ts#L152). The separate full sidecar program reported the missing `emit` argument in [ai-sdk.test.ts](../../sidecar/src/tools/adapters/ai-sdk.test.ts#L376). |
| `audit:modules`              | The direct build-options to external-services dependency was removed and no longer appears in the rerun. Remaining examples include SSH workspace ownership and build-options dependencies on memory and skill recording.                                                                                                                                                                                                                 |
| `audit:colocated-tests`      | The two reports are `crates/cognia-collab-server/src/store/directory.rs` and `src-tauri/src/pi_sessions.rs`.                                                                                                                                                                                                                                                                                                                              |
| `audit:sidecar-architecture` | Five import reports involving the hook handler, code-index benchmark, Claude conformance fixture and AI SDK prefix measurement support.                                                                                                                                                                                                                                                                                                   |
| `audit:network-egress`       | Three remaining direct fetch sites in `composer-submit.ts`, `use-composer-ocr.ts` and `packages/hooks-kernel/src/http.ts`.                                                                                                                                                                                                                                                                                                                |

The local release checks covered 28 Rust CLI tests and three additional desktop release-key tests with a temporary pin. The [signature tests](../../scripts/release/plugin-cli-signing.test.mjs) cover stale, missing, incorrect and mismatched signing material. With the placeholder pin and no signing configuration, verification still uses checksums and reports that limitation. Provisioning and stable-release publication are separate steps.
