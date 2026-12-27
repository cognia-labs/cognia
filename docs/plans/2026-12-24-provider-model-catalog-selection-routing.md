# One owner for provider, model, selection and routing facts

Status: implemented, in review · 2026-12-25 · Evidence: [ledger](../evidence/2026-12-24-provider-model-routing-overhaul.md)

Continues [the 2026-12-21 selector plan](2026-12-21-model-selector-and-default-mode-overhaul.md). That plan's task-Gateway work (its WP-1 local listener) is not repeated here.

## Problem

Four questions are answered in several places with different inputs, so the answers differ.

| Question                                                  | Today                                                                                                                                                                                       | Owner after this change                                                                 |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Which models does a provider offer, and what can each do? | `collectModelOptions` + `resolveModelMeta` for the UI, `collectOptions` + `resolveCandidateMetadata` for routing, a third price lookup in the Gateway snapshot, a fourth list in comparison | `packages/provider-routing/src/provider-model-catalog.ts`                               |
| Can this provider run now?                                | A React hook inside `model-select.tsx`; send, Auto and Settings each guess                                                                                                                  | `lib/ai/provider-availability.ts`                                                       |
| Which pair does this turn use?                            | `resolveEffectiveBuiltInModelSelection`, but callers pass different inputs and the no-candidate branch builds a plan by hand                                                                | the same resolver, fed by the two owners above; every fallback is planned by the engine |
| May this attempt move to the next candidate?              | Five loops, each with a different subset of the rules                                                                                                                                       | `packages/provider-routing/src/routing-attempt-controller.ts`                           |

## Rules fixed before implementation

1. **Offered models.** `enabledModels` with entries is the exact set, plus the provider's own `defaultModel`. Absent or empty means every model the provider has. `allModelsDisabled: true` means none. Discovery adds metadata, never membership, once a set exists. Old rows keep their meaning.
2. **Auto eligibility.** A model may be offered but kept out of Auto (`autoExcludedModels`). The reverse, hidden but used by Auto, is not offered: Auto would run something the user turned off.
3. **Unknown is not false.** A capability is yes, no or unknown. No rejects. Unknown passes for a pair the user named (manual, alias entry) and is used by Auto only when nothing known to fit is left. Streaming is rejected only when it is known to be absent.
4. **Provider state.** `ready`, `needs_setup`, `unknown`, `disabled`, `missing`. Auto, aliases and derived defaults skip the last two and `needs_setup`. `unknown` is never cached and never drives a derived default.
5. **Default pair.** Disabling or removing the default provider clears the pair. Nothing picks a successor. With no stored default and exactly one ready provider, that provider is used in memory only. With none ready, or several without Anthropic, the user is asked to choose; a run with nobody to ask fails and says so. A synced default naming a provider this device lacks counts as no default and is not rewritten.
6. **Auto order.** Category alias, the matching tier, cheaper tiers, stronger tiers, live catalog, then the configured fallback tier, fallback provider and app default. A user who gave a request to a cheap tier should not pay for a stronger one while another cheap one can serve it. Each step applies the same hard constraints. A tier emptied by its own price ceiling keeps that ceiling for the live catalog. For the last two steps a too-small context window is recorded, not refused, because the runtime can compact. Policy and known-missing capabilities still refuse.
7. **Fallback.** One decision: global switch, error class, retry policy, refusal, billing boundary, abort, visible output or tool call. Context overflow goes only to its own chain. The budget counts dispatched attempts. Each candidate gets its own credentials, headers, endpoint and engine.
8. **Identity.** Health, breaker, price and session pin use the pair that was sent. The model id a provider reports is stored beside it.
9. **Writes.** A provider write is a patch merged onto the current row inside the store queue. A result that arrives late is dropped when the configuration it was made for has changed.

10. **A model is stored with its provider.** Every setting, preset, agent role, member, schedule and bot keeps the pair, taken from one picker. An alias or Auto is stored without a provider. The highest source that names a model or a provider decides as a pair, so a run puts both into one source.
11. **A key belongs to one address.** It is never sent to an address or header set of another row, including a diagnostic, a discovery request or an import.

## Shared parts

| Fact or control                             | Owner                                                                                            |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Offered models, capabilities, window, price | `packages/provider-routing/src/provider-model-catalog.ts`                                        |
| Sign-ins and readiness                      | `lib/ai/provider-availability.ts`                                                                |
| The pair a turn starts from                 | `lib/ai/app-default-model.ts`; `agentModelTarget` for an agent's roles                           |
| The composer and conversation lists         | `useComposerModel`, `useSessionModelLanes`, `sessionModelNow` outside React                      |
| A conversation's model write                | `buildCoherentSessionModelPatch` + `chooseSessionModel`                                          |
| Routing                                     | `lib/ai/routing/` (the former `lib/routing` is folded in), one entry `planRoute`                 |
| Trying the next candidate                   | `lib/ai/routing/run-attempts.ts` on `routing-attempt-controller.ts`                              |
| Provider writes                             | `lib/settings/provider-mutations.ts` inside the store queue                                      |
| The picker                                  | `model-select-rows.ts` (data), `model-select-panel.tsx` (windowed list), `ModelField` (settings) |
| Model settings read by React                | `hooks/ai/use-model-settings.ts`                                                                 |

## Packages

| Package               | Scope                                                                                                                                                                                                    | Items                                                                                                | Acceptance                                                                                                                                                                                |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P0 Foundation         | Catalog, metadata, registry memo, settings identity, availability store                                                                                                                                  | B01-B07, B09-B11, B15, F02-F05, F07, N-perf 01-06, 12, N-routing 07, 14                              | One fixture table gives the same models, capabilities, window and price to picker, Auto and Gateway. An unrelated save runs no collector. N consumers and one event cost one probe round. |
| P1 Engine             | Tiers, rungs, conditions, distribution, strategies, plan identity                                                                                                                                        | B12, D04, D07, D12, D13, D16, N-routing 01, 06, 08-11, 24, 26, 27                                    | A powerful tier starts with a stronger model than fast. An emptied tier continues. The plan carries the original request, alias and pin.                                                  |
| P2 Selection and send | Effective default, session creation, fallback planning                                                                                                                                                   | C01-C05, D01, D02, D15, N-sel 06-10, 12, 14, 15, N-routing 12, 13                                    | Chip, session label, plan, options and record name one pair.                                                                                                                              |
| P3 Provider settings  | Store writes, dialogs, import and export, comparison                                                                                                                                                     | A01-A12, B02, B08, B13, B14, B16-B19, C08, F06, N-prov 01-17, N-routing 03, 21, 22, 25, 28, G05, G06 | Reverse-order writes keep both edits. No key is lost or sent to another origin.                                                                                                           |
| P4 Execution          | Attempt policy, records, auxiliary calls, spend                                                                                                                                                          | D03, D08-D11, D14, N-exec 01-09, 11, N-routing 05, 23                                                | One test table passes for chat, standalone, Room, Squad, Agent and workflow.                                                                                                              |
| P5 Diagnostics        | Targets, matrix, confirmation, endpoints                                                                                                                                                                 | E01-E07, N-exec 10                                                                                   | The confirmed target is the executed target. No key reaches an endpoint it was not configured for.                                                                                        |
| P6 Gateway            | Snapshot and Rust planner                                                                                                                                                                                | D05, D06, N-routing 02-04, 09, 15-20, 30                                                             | Shared fixtures give the same choice in TypeScript and Rust. Every value the forms accept passes validation.                                                                              |
| P7 Pickers            | Virtual list, keyboard, secondary pickers, paired pending state                                                                                                                                          | C06, C09-C17, F01, T01, N-sel 01-05, 11, 13, 16, 17, N-perf 08-11, G02-G04                           | Under 100 mounted rows at 5,000 models. Enter right after opening keeps the current model.                                                                                                |
| P8 Tests              | Broken suites                                                                                                                                                                                            | T01-T03                                                                                              | The suites pass without weaker assertions.                                                                                                                                                |
| P9 Integration        | Every surface that names a model, found after the first pass: eval judge, agent runs, Squad lead, embedding connection, dictation, regenerate, `/model`, agents, presets, agent builder, schedules, bots | N-int 01-17, N-sel 18                                                                                | Each stores a pair from `ModelField` and resolves it through the shared resolver.                                                                                                         |

Order: P0, then P1 and P2, while P3 to P6 start on files P0 does not touch. P7 needs P0. Independent review follows, then fixes and a second run of every check.

## Out of scope

Real provider calls, new protocols, the services repository, and the task Gateway listener of the earlier plan. The plugin contract only gains optional fields (`TeamMember.providerOverride`, `AgentModelRouting.planProviderId` and `utilityProviderId`, `SystemPromptPreset.providerId`, the eval judge's provider) and loses the unused `providerUsageStats`.

Left for a decision:

- A paired owner's device resolves its turns itself instead of on the Host, so an alias of the desktop is unknown there.
- A Codex or Claude sign-in that is not marked as a subscription may still fall back to a metered key.
- A refused key (401) no longer opens the circuit breaker: only faults that pass by themselves count.
