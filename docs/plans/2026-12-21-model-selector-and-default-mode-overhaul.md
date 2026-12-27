# Model Selector, Default Mode, and Session-Switch Persistence Overhaul

**Proposed · Rechecked 2026-12-21 · Cross-layer design**

Architecture / Chat, Agent Runtime & Provider Routing · `dev` · Model Selection & First-Run Reliability

> **Recommendation.** Keep the five work packages. Resolve the effective engine and model for the execution target before showing a default or building a turn. Keep an accepted selection bound to its original conversation.
>
> Two parts of the earlier design would regress behavior. A cold Gateway needs a live ticket before task startup. A live external agent must accept the model before Cognia commits it. Both changes need tests at the execution boundary.
>
> The first release should cover routing safety, first send and session switching together. Leave additional controls and automatic changes to shared preferences behind the decisions in §6.

**Review basis.** The reported symptoms were checked against the local working tree at `bb44e55ff6` including uncommitted edits, existing tests and local probes. §2 distinguishes code paths from observed outcomes. §5 records the baseline. No feature implementation, deployment or product approval is implied. The original visual companion (not published with the repo) is design context only and was not revalidated in this review.

**Governing decisions.** [Provider execution](../content/docs/en/adr/0043-llm-provider-execution.md), [Gateway](../content/docs/en/adr/0090-unified-agent-execution-and-gateway-compatibility.md), [composition](../content/docs/en/adr/0117-composed-agent-modes-and-creator.md), [Router + Fusion](../content/docs/en/adr/0188-a-routed-turn-spends-only-what-its-ledger-reserved.md), [Rust boundaries](../content/docs/en/adr/0196-a-library-crate-links-tauri-only-when-asked.md), [capability grants](../content/docs/en/adr/0198-a-runs-capabilities-are-granted-not-patched.md), [credential storage](../content/docs/en/adr/0256-provider-credentials-leave-the-settings-row.md), [engine choice](../content/docs/en/adr/0268-daily-coding-drives-official-harnesses-through-one-converged-loop.md) and [Welcome](../content/docs/en/adr/0270-the-home-starts-a-new-task-and-every-entry-has-one-place.md).

## 1. A picker should describe the next turn and the scope of the change

An engine determines how a turn runs. A model selection can be a concrete provider/model pair, an alias, Auto, or an external agent's own choice. Composition and the official engine's mode have different owners. “Default” below means an inherited choice, never permission to change another scope. Catalog membership, a configured credential and a successful upstream request are three different facts.

| Goal                 | Required outcome                                                                                                                                                                            | Acceptance                                                                                 |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| G1 · Defaults        | A clean device with no usable route offers setup. One eligible provider with no competing intent supplies its own model. A pinned but unavailable model stays identifiable and recoverable. | WP-2 verifies the chip, effort, attachment/context checks and resolved send together.      |
| G2 · Desktop         | A supported local task that needs protocol translation can run without creating a reusable Gateway key. Manual Gateway behavior and explicit engine choices remain intact.                  | WP-1 verifies a real loopback request, failure cleanup and unchanged manual configuration. |
| G3 · Engine and Auto | Standalone UI, composition, routing and send agree on the engine. No ineligible candidate reaches provider execution through a mapping or fallback.                                         | WP-1 and WP-4 compare preview, selected route and actual dispatch.                         |
| G4 · Persistence     | Refused selections never become defaults. Navigation cannot redirect a pending write or silently send with a stale selection. Welcome consumes exactly the intended draft.                  | WP-3 checks persisted fields, Host settlement and the next outbound options.               |
| G5 · Other surfaces  | Slash commands, sheet, Settings and Inbox share labels and eligibility where appropriate while keeping their own write targets.                                                             | WP-5 verifies the destination, error handling and absence of unrelated writes.             |

**Non-goals.** No new provider or external agent protocol, automatic credential creation, silent switch to a different engine or paid provider for a pinned choice, global reset of aliases, changes to the frozen plugin mirror or public SDK, or expansion of Welcome's controls without a product decision. This plan does not guarantee upstream availability.

## 2. Recheck of the 16 findings

**Observed** means exercised by a local check. **Confirmed** means the implementation contains that behavior. **Conditional** identifies a path or risk whose end-user frequency and full reproduction are unmeasured. **Policy** marks deliberate behavior or a proposed change. Work-package priority in §3 reflects the consequences of a wrong send.

| ID  | Evidence               | Current behavior and implication                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| F01 | Conditional            | [Send builder](../../lib/claude/build-options.ts) uses `prepareExternalAgentGatewayRoute` when Claude Code needs translation. [Local preparation](../../lib/gateway/mint-session-ticket.ts) starts a stopped listener via `gatewayStart`. [Rust startup](../../crates/cognia-gateway/src/lib.rs) can return `TokenMissing` without a usable Gateway key. A required route then rejects the send. A running listener, native/direct Anthropic-compatible endpoint, AI SDK or remote lease follows a different path. No desktop process crash was established. |
| F02 | Observed               | [UI collector](../../lib/ai/model-options.ts) and [routing collector](../../packages/provider-routing/src/model-option-source.ts) add a missing Anthropic row to support implicit credentials. Each returned 13 Anthropic options in both empty and OpenAI-only settings, zero with explicit Anthropic disable in the local fixture. This measures enumeration only.                                                                                                                                                                                         |
| F03 | Confirmed              | [ModelSelect](../../components/shared/model-select.tsx) already has badges, Configure and an optional ready-only filter. Its shared item handler checks `gm.disabled`, records Recents, then calls the picker. `needs_setup` alone cannot prevent the selection. `useModelOptions(open)` defers its Tauri probes, while other surfaces have their own credential checks.                                                                                                                                                                                     |
| F04 | Confirmed              | [Effective selection](../../lib/ai/app-default-model.ts) promises `provider: string` and defaults to Anthropic. `resolveSendOptions` separately rebuilds `providerId` and can leave `model` unset. UI and context readers can still substitute a Claude ID for a different provider. A displayed label cannot prove the dispatched model.                                                                                                                                                                                                                    |
| F05 | Confirmed              | [Settings mutations](../../stores/settings/settings-store.ts) can leave a disabled default. Custom removal picks by enabled flag. [Onboarding](../../lib/onboarding/connect-provider.ts) calls `setDefaultProvider` explicitly. [Sync categories](../../packages/agent-config-types/src/settings-sync.ts) share the default pair across devices while provider configuration, mappings and Auto are desktop-only.                                                                                                                                            |
| F06 | Conditional            | [Device store](../../stores/agent/agent-runtime-store.ts) starts with Claude. [Session creation](../../lib/chat/start-session.ts) already calls [newThreadRuntimeChoice](../../lib/agent/session-runtime-choice.ts) and applies seed, project and device choices. Unchosen Welcome and creation can disagree. A probe error returns Claude and can latch `signedIn`. The existing test intentionally preserves Claude when a device cannot tell.                                                                                                             |
| F07 | Confirmed              | [Catalog](../../lib/ai/agent/runtime-catalog/catalog.ts) lists Claude without a standalone restriction. [RuntimeSelector](../../components/agent/mode/runtime-selector.tsx) may persist repairs for settled blocks. The send builder coerces standalone built-ins to AI SDK after composition and some routing decisions already read the engine.                                                                                                                                                                                                            |
| F08 | Observed / conditional | [Seeding](../../lib/routing/seed-default-mappings.ts) produced five Anthropic-only tiers locally and kept them after adding OpenAI. [Routing](../../packages/provider-routing/src/provider-routing-engine.ts) also has a live candidate path. Nonempty mappings alone do not prove Auto always fails. [Picker](../../components/chat/composer/model-picker.tsx) can enable Auto globally. Removing that write alone would make a disabled Auto pick resolve as inherited.                                                                                    |
| F09 | Conditional            | `saveExternalSelection` applies, checks cancellation, then writes. Replacing the mounted lane or changing runtime can abort. Mere unmount releases UI ownership. [Existing tests](../../components/chat/composer/model-picker.test.tsx) require refusal safety, serialized applies, stale-lane cancellation and completion after unmount. A successful apply with no committed row is a risk under specific timing.                                                                                                                                          |
| F10 | Observed ordering      | [Desktop](../../components/desktop/desktop-chat-workspace.tsx) and [mobile](../../components/app-shell-mobile.tsx) copy the draft before [createSession](../../lib/db/sessions.ts) waits. A delayed null-lane write reproduced a stale copy. A synchronous manual draft pick need not race.                                                                                                                                                                                                                                                                  |
| F11 | Policy / risk          | [Welcome](../../components/onboarding/welcome-model-notice-source.tsx) already handles confirmed missing access. An unknown probe does not hold send. [ChatPane](../../components/chat/chat-view.tsx) separates Welcome from history. A pane-specific unavailable pin and misleading [effort fallback](../../lib/ai/effort-surface.ts) require separate treatment.                                                                                                                                                                                           |
| F12 | Conditional            | `hostPendingSource` is tracked on paired paths. Local reconciliation may accept any changed row reference. An unrelated title change can create a new object. A reference alone cannot establish that a model write succeeded.                                                                                                                                                                                                                                                                                                                               |
| F13 | Policy / conditional   | [Draft reset](../../stores/chat/new-chat-draft-store.ts) on focus change is intentional and tested. [Host enqueue](../../lib/db/mobile-outbound-queue.ts) depends on capability and scope. A queued intent, Host acceptance and a matching local row are distinct. A paired [direct send](../../hooks/chat/host-state-send-eligibility.ts) may still read old options.                                                                                                                                                                                       |
| F14 | Conditional            | [Held pane](../../hooks/chat/use-held-pane-session.ts) keeps the previous row. `ChatPane.heldPaneActions` already refuses shell callbacks. Picker-owned writes and already-open menus need their own guard. Runtime cache hydration in [useSessions](../../hooks/chat/use-sessions.ts) follows render.                                                                                                                                                                                                                                                       |
| F15 | Confirmed              | [ProviderModelList](../../components/settings/provider/provider-model-list.tsx) uses provider headings and model IDs. It serves several wrappers, including external-agent fields. [Inbox](../../components/inbox/provider-model-switcher.tsx) already uses friendly menu labels and a clear action, but its trigger uses IDs and the menu lacks grouped search.                                                                                                                                                                                             |
| F16 | Confirmed              | [Built-in command](../../lib/slash-commands/builtin.ts) opens General. [SessionSettingsSheet](../../components/chat/session-settings-sheet.tsx) has account recovery, credential lookup and preset model write logic but no inline picker in the account section. Session-only engine and Fusion controls are a scope choice.                                                                                                                                                                                                                                |

## 3. Design and delivery dependencies

The picker and send builder need the same inputs. Only execution resolves secrets. An earlier eligibility check never authorizes a later send.

```text
Stored intent + pane or Welcome draft + current execution target
                     |
         effective runtime and composition (WP-1)
                     |
   precedence and eligible provider/model pairs (WP-2)
                     |
      picker and route preview, including Auto (WP-4)
                     |
   scoped save and acknowledgement for changes (WP-3)
                     |
   reread state, revalidate eligibility and route the turn
                     |
  direct provider / isolated task Gateway / external agent
```

| Package                  | Owner                  | Depends on                                                    | Release boundary                                                                     |
| ------------------------ | ---------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| WP-1 · F01, F06, F07     | Agent runtime          | Target identity and current credential probes                 | P0 engine parity. Gate keyless translation independently on listener isolation.      |
| WP-2 · F02–F05, F11      | Provider configuration | WP-1 target semantics                                         | P0 effective defaults and unavailable states. Q1 affects presentation only.          |
| WP-3 · F09, F10, F12–F14 | Chat persistence       | Existing write barriers, WP-1 runtime and WP-2 pair semantics | P0 includes paired dispatch and held-pane protection. Q2 governs optional retention. |
| WP-4 · F08               | Provider routing       | WP-2 eligibility and WP-3 write ordering                      | P0 hard constraints and safe refusal. P1 generated tiers and explicit enable flow.   |
| WP-5 · F15, F16          | Chat surfaces          | WP-2 through WP-4 selection contract                          | P2 add entry points once they cannot bypass the same rules.                          |

### WP-1. Resolve the engine early and authorize a task before opening a listener

**Engine selection.** Extend [first-engine detection](../../lib/agent/session-runtime-choice.ts) and [lane hooks](../../hooks/agent/use-lane-runtime-ref.ts). Once settings, target and capabilities settle, project the same unchosen default for Welcome and `startNewSession`. Preserve explicit draft, character, project and device choices and the existing creation precedence. Keep an unresolved display neutral. A local confirmed Claude login or usable key can select Claude. A confirmed local miss selects AI SDK. Distinguish transient probe failure from a confirmed login and from an unknown paired Host. Keep the paired policy in [the runtime tests](../../lib/agent/session-runtime-choice.test.ts) until the Host answers.

- Scope cached results to the current device/account, runtime target and credential revision. Invalidate on lock, sign-out, provider or subscription changes and target replacement. Recheck these and newer explicit choices after awaits in both hydration and `newThreadRuntimeChoice`. A derived default must leave `runtimeRefChosen` false.
- Use the same standalone predicate as `preferredFirstEngine` and the send builder. Exclude CLI and headless hosts. Wait for undecided mobile mode. In standalone Web and Capacitor BYOK, project AI SDK for an inherited built-in, explain unavailable Claude and reject an explicit unsupported route with a recovery action. Preserve the stored choice across reconnect. Separate platform restrictions from deleted-agent repair in `RuntimeSelector` so a disabled row cannot trigger a persistent fallback or repair loop.
- Treat a present [session runtime](../../packages/plugin-contract/src/types/agent-config/index.ts) as thread intent. The stored field has no provenance to distinguish a seeded value from a later pick. Apply the standalone default before creation or on a legacy row without a runtime. For a stored unsupported engine, offer an explicit switch or reconnect. A late local probe failure stays unknown and retryable. Test the same Claude value with and without a stored thread choice.
- Apply the effective engine in [catalog input](../../hooks/agent/use-agent-runtime-catalog.ts), toolbar and selector, [addressed turns](../../lib/chat/turn-route/resolve.ts), continuations and [send options](../../hooks/chat/agent-chat-send-options.ts) **before** `claudeCodeEngineMode` and Router + Fusion eligibility. Keep room routing, external agents, explicit capabilities and official-engine modes intact.

**Local task Gateway.** A direct replacement of `gatewayStart()` cannot work. `GatewayState::start_for_task(host, ticket_id)` checks liveness, then uses the shared server configuration and keys and persists `enabled = true`. [Server bind and authentication](../../crates/cognia-gateway/src/server.rs) permit configured LAN binding and API keys. [Route tickets](../../crates/cognia-gateway/src/route_ticket.rs) have a default 12-hour TTL and can authorize multiple requests. Returning a secret once does not make it single-use. These facts establish no unauthenticated access.

Use the ordering in [ensure_task_listener](../../crates/cognia-companion-rpc/src/rpc/gateway_plane.rs) as a reference. The proposed local-only path needs additional isolation.

1. In `prepareExternalAgentGatewayRoute`, separate local task preparation from the remote lease flow and the optional `mintSessionRouteTicket` path. Capture target, owner, account generation, session and settings revision. Validate credentials, endpoints, selected accounts, deployment bindings, operations and budget. Build the enriched snapshot and require acceptance for the captured owner before minting. Keep private overrides confined to the task.
2. Prefer one **new** local IPC operation, `gateway_prepare_local_task`, to mint and acquire the listener in Rust. Its input carries the checked mint request plus expected generation and owner. Validate those claims against native state and restrict allowed task operations. Under the captured authority, mint a scoped ticket first, then ensure a transient loopback listener. An arbitrary live ticket ID must never authorize startup. Return a typed object with ticket ID, secret, actual port, generation and an opaque lease handle. Treat the secret as ephemeral. Use the returned loopback endpoint, never the earlier manual status port.
3. Reuse Gateway request validation and routing with a distinct local task listener, ticket namespace and lifecycle. Bind only loopback on an allocated port. Reject manual keys, other tickets, invalid hosts and disallowed origins. Prevent task credentials working on the manual listener and vice versa. Do not change manual `enabled`, bind settings, stored keys or running state, even if a manual LAN listener already exists. Retain the API-key requirement on `gateway_start`. Keep remote and person-partition policy separate.
4. Serialize listener acquisition per authority, verify the actual binding and recheck ownership after awaits. Avoid holding a synchronous guard across an await. Deduplicate client request IDs within the owning generation and reject reuse with different inputs. Until first authenticated use, Rust owns a short, bounded claim deadline independent of ticket TTL. Expire and revoke abandoned acquisitions even if the IPC response is lost. Verify this with a controlled clock. Clean up a failed start, cancellation or stale result. Remint can rotate a secret under the same ticket ID. Use a generation-bound lease for release, or issue independent task tickets, so stale teardown cannot revoke a newer task. Track live users until the owning runtime releases the lease, including abort, replacement, exit, expiry and account lock. Stop the last listener without stopping the manual server. Cover both `resolveSendOptions` and the [external manager](../../lib/ai/agent/external/manager.ts).
5. Put logic in `crates/cognia-gateway`, command adapters behind `tauri-host` in [commands.rs](../../crates/cognia-gateway/src/commands.rs) and typed calls in [the Tauri adapter](../../lib/tauri/gateway.ts). Register acquisition and scoped release in [the app handler](../../src-tauri/src/lib.rs). Inspect [generated ACL handling](../../src-tauri/build.rs) and trusted-window capabilities. Follow the existing `gateway_start` internal/local command classification, manifest or disposition, and Host surface policy. Reject remote invocation. On unavailable IPC or failed validation, fail the required route with an actionable error. Never fall back to an unapproved provider or start a manual server.

### WP-2. Derive local availability without overwriting shared preferences

**Separate discovery from execution.** Keep the two collectors usable for catalog search, stored pins, provider configuration and alias editing. Preserve OpenRouter discovery, custom provider aliases, lifecycle and explicit disable rules. A missing Anthropic settings row can still have a usable subscription, sidecar login, CC Switch relay or eligible Host credential. Feed both UI and routing a secret-free eligibility snapshot through existing inputs. Keep `packages/provider-routing` independent of React, global stores and browser APIs.

- Extend `resolveProviderAvailability`, [credential status](../../hooks/chat/use-credential-status.ts) and [live setup status](../../hooks/onboarding/use-setup-status.ts). Reuse [provider resolution](../../lib/ai/provider-resolution.ts) and the runtime eligibility rules in [provider attempts](../../lib/ai/providers/provider-attempt-options.ts). Consult [Host-key policy](../../lib/host-secrets/remote-host-keys.ts) including endpoint, provider type, own key and preferred account. A Host-keyed ID alone is insufficient. Validate custom URLs, account choice, key pools and supported keyless/local paths. Configuration is no guarantee of network reachability.
- Share and deduplicate probes across open and closed controls per scope and revision. Discard late results. Keep account and credential data out of the projection. No key rotation, persistence, provider completion request or per-row IPC on render. Explicit disabled, forbidden, non-chat or lifecycle-ineligible models cannot be selected for a new chat. Preserve visible historical pins, explicit-only, member, gateway and agent-native group restrictions.
- Keep `ready`, `needs_setup` and `unknown` distinct. A confirmed ready pair may be used for its authorized operation. A setup row offers Configure. Pending, failed or unavailable probes expose retry or authoritative validation and cannot drive automatic promotion or destructive cleanup. A device-wide unknown must not block a valid Host or external send. Before dispatch, revalidate with the actual execution authority. A built-in with no legal route stops before outbound work and retains the draft.
- Guard the trigger **and** selection handler in normal results, search, Favorites and Recents for pointer and keyboard input. Recheck capability and scope before writing and recording Recents. Keep custom leading groups and their own disabled reasons. Rejected or stale choices must not enter Recents.

**Use one effective decision.** Keep `resolveAppDefaultModel`'s foreign-marker handling. Extend `resolveEffectiveBuiltInModelSelection` or its immediate consumer with an explicit resolved, pending or unavailable result. Its current narrow settings input lacks readiness data and consumers assume a string provider. Pass the scoped input explicitly and narrow the result at each consumer. Remove the independent terminal Anthropic fallback in the send builder.

1. Preserve per-field overrides from grants and IM, session pins, member, mode, bot and character defaults, aliases, inherited Auto, default presets and external-agent ownership. Keep explicit Fusion roles independent of a manual model. Never send a foreign external model ID to a provider. Never pair an explicit provider with a different provider's default model.
2. With no specific intent, use the eligible app pair, then the sole eligible provider and its eligible default. With multiple providers and no established choice, offer a chooser before sending to a new destination. For a chosen provider use `resolveSyncedDefaultModelForProvider`'s `keep/set/clear` distinction and validate the resulting pair against allowed models. If no legal default exists, offer a choice. Preserve an unavailable explicit pin with switch, reset and setup actions.
3. Update `ModelPicker`, [both toolbar layouts](../../components/chat/composer/bottom-toolbar.tsx), [Workflow](../../components/chat/composer/workflow-bottom-toolbar.tsx), [A2UI](../../components/a2ui/generation-options.tsx), [context window](../../hooks/chat/use-session-context-window.ts), [video checks](../../components/chat/composer/hooks/use-composer-video-route.ts) and [session identity](../../lib/chat/session-model-identity.ts). Pending or unresolved selections use neutral labels and unknown capabilities. Auto remains Auto until routed. Avoid attributing a Claude context size to a different model.
4. Respect ADR-0270's first-run choices, notice priority, subsequent strip, writable draft and paired runtime gate. With history, show a pane-local warning for the actual blocked target and keep switching accessible. Do not broadcast Welcome notices to every session. Gate built-in effort at [the composer](../../components/chat/composer/effort-surface.ts) and [session reader](../../lib/ai/effort-surface-session.ts). Preserve `offered`, `levels` and `external` in the [public type](../../packages/plugin-contract/src/lib/ai/effort-surface.ts) and retain valid Auto and external tiers.

**Settings writes.** Recommend deriving the first usable default in memory. Keep explicit onboarding and “Set as default” writes. Within `enqueueProviderMutation`, compute a coherent pair against the latest row for deliberate default changes, disable/removal, custom add/upsert/update and endpoint changes. Never enqueue and await `setDefaultProvider` inside that queue. Preserve discovery invalidation, scoped mirroring, subscription markers, secret splitting and Anthropic environment/restart behavior. If an explicit edit invalidates a shared default, show the impact and offer a replacement or clear both fields together. No silent promotion on probe completion, unlock failure or sync. See Q4.

### WP-3. Keep pending work bound to its original conversation

Extend [the selection queue](../../lib/chat/model-selection.ts) and reuse `pendingSessionChoice`. Capture database/account epoch, runtime target, session or Welcome generation, agent configuration revision and operation identity at selection time. Use [session persistence scope](../../lib/chat/session-archive-writes.ts) and [outbound queue scope](../../lib/db/mobile-outbound-queue.ts) as precedents. Revalidate before side effects and inside writes. A component losing focus only detaches its UI. A changed authority, deleted session, changed runtime on that session or replaced Host revision invalidates the old operation.

**Local and external choices.** A send waits for the latest applicable selection and reads the resulting committed state.

```text
Live model pick on A -> serialize on A -> apply to A's live agent
   refused or stale -> keep prior committed choice, reconcile live state
   accepted         -> verify A's scope -> updateSessionAgentModel(A)
       save failed  -> mark unresolved, resync or restart A before retry
       saved        -> acknowledge A's choice -> allow a send on A
Navigate A to B     -> detach A's UI, never retarget its pending operation
```

- Keep `persistModelSelection` around **both** steps. Separate captured RPC execution from the mutable hook scope in [useExternalAgentModels](../../hooks/agent/use-external-agent-models.ts). Preserve agent-reported truth. Commit a draft, session seed or next-turn Cognia binding directly only when no live apply is required. Serialize successive picks including A → B → A. A delayed success or failure cannot replace a newer pick. On timeout, partial failure or cancellation after dispatch, reconcile with the live process or require a restart. Do not treat an aborted promise as proof the agent stayed unchanged.
- For built-ins, compute the prior provider and account from the latest committed state **inside** the queued operation. Keep same-family account pins only when valid. Clear stale accounts across providers and align Auto/reset with [Host handling](../../lib/sync/host-state-store.ts). Preserve context handoff and choose the correct in-place update or runtime reset. If the process and row disagree, surface recovery and block a stale send. Retire optimistic state on a matching effective patch or a demonstrably newer authoritative edit, including preset changes. A changed object reference or timer is insufficient.
- Use `updateSession` for explicit clears. Verify `model`, `providerOverride` and `accountId` on `sessions`. Check only projected fields on [sessionList](../../lib/db/session-list.ts), which excludes `accountId`. Keep the encrypted middleware and projection in the same transaction. §5 found no reason to introduce a second deletion mechanism.

**Welcome.** Both `handleFirstTurn` paths must share one ordering contract for direct and team conversations.

1. Preserve the existing active-session branch. For a new send, acquire a single submission for the current draft, bind the account, target, project, navigation and room scope, and prevent a second create. Wait for `waitForModelSelection(null)` **before** `newChatDraftSeedOf(readNewChatDraft(), ...)`. Keep the database barrier for its other callers. Never queue the waiter behind itself.
2. Invalidate a submission on navigation or target change. Recheck after the wait and asynchronous checkout or execution selection. Take one stable snapshot including the no-session permission. Freeze further edits for that submission or detect revision changes and restart the snapshot. A late write cannot recreate a cleared draft. Preserve input and explain refusal on rejection, cancellation or timeout.
3. Preserve `withDraftSeed`, default preset application, member policy and post-create `newChatDraftRowPatch` in `startNewSession`. Use the resulting ID for the send. For local creation, consume only that revision after successful creation and patching. If patch or send fails after creation, recover the existing row and content without a duplicate. Do not consume a Welcome draft on unrelated background creation. Keep focus-reset semantics unless Q2 changes them.
4. For a paired first turn, retain the result of [createSessionOnPairedHost](../../lib/chat/host-session-create.ts). Today `startNewSession` awaits it but discards `local`, `host` or `pending`. Keep `local` only for a supported local path. Track the queued creation by job and session ID on `pending`. Preserve a recoverable draft until the Host confirms the row and required choices. Handle immediate refusal with existing cleanup, and late refusal with reconciliation before retry. Avoid a second create or blind deletion of a row with user work.
5. `hostSessionSeed` carries model and provider but omits built-in engine, composition and engine mode. After Host creation and character resolution, sequence any required, supported `session.runtime` intent via `chooseSessionChoices`. Confirm the resulting state before a Host-built turn. Preserve member restrictions and device-only lanes. A local queue tail, `sync-failed` or `unsupported` is insufficient evidence of Host acceptance. On incompatibility retain input and explain how to recover.

**Paired and held panes.** UI and dispatch must use the same settlement rules.

- For manual, Auto and reset, distinguish no compatible channel, queued, accepted, reflected in the authoritative session, rejected and expired. Reuse `watchHostStateIntentSettlement`, hydrate from active jobs and reconcile by scoped session, job and sequence. Keep the queue's cap and timeout. The picker's wait timeout means **pending**. Re-read authoritative state on reconnect or reload, handle conflicts, dead letters and removed jobs, and release watchers on terminal events or scope exit. Avoid copying credentials or writing a second durable model preference.
- A normal paired [Agent RPC](../../hooks/chat/agent-chat-send.ts) constructs local options. Until the latest accepted change is reflected in the row it will read, hold that send or report a retryable pending state. If acceptance precedes the sync echo, continue reconciling. Never replay a rejected pick. Member sessions must use the Host-authorized path and its allowed models, including `enqueueHostStateIntentWhenAvailable` where required. A missing channel cannot downgrade a Host-only change to a local write. Preserve [device-local external choices](../../lib/sync/handlers/sessions.ts).
- Extend `ChatPane`'s existing hold through both [Composer](../../components/chat/composer.tsx) layouts and Workflow. Close open menus and reject model, Auto, reset, runtime, repair-effect and shortcut actions while held. Guard callbacks as well as buttons. Keep the other pane usable. Use the reactive equivalent of `sessionRuntimeRef`'s pending write → row → cache → device order in toolbar and external-model hooks. Welcome retains its distinct project and draft precedence.

### WP-4. Make Auto safe even with old mappings

**P0 routing constraints.** In [the engine](../../packages/provider-routing/src/provider-routing-engine.ts), apply operation-specific eligibility to manual, alias, Auto, retry and special fallbacks as a hard constraint, including when `filterChain` is empty. Preserve explicit-only provider restrictions, data policy, account, capability, budget and circuit checks. Fix [preview](../../packages/provider-routing/src/build-preview-engine.ts) so a missing built-in row cannot enable a disabled custom provider. Audit [role resolution](../../lib/ai/routing/auto-model-resolution.ts) and [cheap-tier selection](../../packages/provider-routing/src/cheap-tier.ts) for direct alias/collector reads. Preserve Router + Fusion's opt-in, explicit refusal, ledger and migration semantics.

- Preflight Auto with eligible candidates and valid fallbacks for the target. Disable with a reason and recovery action if none qualify. Recheck at send when prompt-dependent constraints are known. Never send the literal `auto`. For `RoutingNoCandidatesError`, evaluate fallback tier once, configured fallback provider, then app default under the same constraints (ADR-0043). Today the provider and app branches are alternatives. Skip an ineligible candidate without relaxing policy. Record `auto-no-candidates-fallback` on success. Otherwise refuse explicitly.
- Keep `autoRouting.enabled` distinct from `defaultSelection` and session `model: "auto"`. While globally disabled, preserve existing stored-Auto inheritance. Recommend an explicit enable action explaining its device-wide effect before offering a new Auto selection. Keep the global default unchanged unless explicitly promoted. Gate paired choices on the executing Host's support. Do not assume a local settings write enabled the Host. Test cancellation, failed saves and concurrent toggles. See Q5.

**P1 tier management.** [Generated mappings](../../packages/provider-routing/src/default-mappings.ts) already carry `isDefault`, new IDs and timestamps. The [alias editor](../../components/settings/provider/routing/model-alias-editor.tsx) can retain that flag after edits. Rebuilding every flagged entry can overwrite user work. Keep preset adaptation separate from runtime filtering.

- Prefer deriving eligible tier candidates at resolution time for provably system-managed defaults. Generate initial defaults only once an eligible source exists. Use [certified tier candidates](../../packages/provider-core/src/providers/routing-candidates.ts) and retain live candidates when a local or custom provider has no certified tier.
- Preserve IDs and ordering on unchanged content. Require reliable provenance before refreshing stored rows, covering edits, disabled aliases, deletion, imported mappings and preset merge, overwrite and undo. Treat ambiguous legacy rows as user-owned. Offer an explicit preview and restore-defaults action for stale tiers. Never silently recreate deleted tiers. If deletion and first access cannot be distinguished, require opt-in for that case. Keep P0 safe without rewriting any legacy row.

### WP-5. Share presentation and preserve each surface's write contract

- **`/model [query]`.** Route the built-in in [runComposerSlashCommand](../../components/chat/composer/composer-turn-handlers.ts) through a composer-owned action for the originating pane. [SlashContext](../../packages/plugin-contract/src/lib/slash-commands/builtin.ts) has no picker callback. Keep the action internal and out of plugin contexts. Reuse [openModelPicker](../../components/chat/composer/hooks/use-composer-textarea.ts) and handle its `false` result. No argument opens the enabled picker. A unique, exact eligible ID or qualified pair can select through WP-3. Fuzzy or ambiguous matches only filter a list for confirmation. No match, streaming, held, missing trigger or unsupported runtime produces localized feedback with no write. Never log free-text arguments.
- **Session sheet.** Show the selected session's effective model, source, Auto and account state. Respect external, inherited character, preset and member routes. Integrate manual changes and reset with the existing `modelDirty`, `buildCoherentSessionModelPatch` and preset save flow. Preserve the selected provider for duplicate IDs. Stage changes until Save, submit via the same scoped writer as the composer and retain failed edits. Cancel and unrelated form saves must leave model fields alone. Avoid a second local patch after a Host intent. Keep account recovery and the explicit promotion action separate.
- **Settings.** Extend `ProviderModelList` and its [controlled field](../../components/settings/common/provider-model-picker-field.tsx), [default picker](../../components/settings/agent-runtime/parts/default-model-picker.tsx) and [routing combobox](../../components/settings/provider/routing/provider-model-combobox.tsx). Add friendly searchable labels, capability indicators and availability reasons without losing IDs, active pair, footer or clear semantics. A configuration editor may need to inspect a stored unavailable entry. Preserve the separate agent vocabulary and routing universe.
- **Inbox.** Keep the [desktop guard](../../components/inbox/conversation-control-groups.tsx), `collectOptions` consumers and `mutateConversationOverride` by conversation key and session ID. Reuse grouped search and status while preserving clear, pending, failure and callback behavior. The raw settings row omits provider secrets. Use scoped readiness. Never write a chat-session model, app default or Auto toggle from this control.

## 4. Compatibility, failure containment and rollback

| Environment                                     | Release gate                                                                                                                                                                                                       |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Browser and standalone phone                    | Verify a static export, cold load, local BYOK and unavailable sidecar. No Node imports in browser code, Next.js runtime server or desktop-only sign-in prompt.                                                     |
| Tauri desktop                                   | Verify implicit login, explicit Claude, direct compatible relay and translated task paths. Inspect the actual listener, manual settings, capability grants and cleanup on lock, failure and restart.               |
| Paired browser and Capacitor on iOS and Android | Check target switches, old Host capabilities, offline replay and a delayed sync echo. Distinguish single-user RPC from member-only intents. Verify an unsupported client can recover without a wrong-target write. |
| CLI, headless, external agents and plugins      | Verify standalone detection excludes Node hosts. Exercise shared routing helpers, official modes, agent refusal and legacy markers. Preserve plugin contracts and public effort fields.                            |

- **Storage and sync.** Reuse current tables and wire contracts where possible. No schema change or backfill is proposed. Any added persisted provenance requires typed presence/absence semantics, sync, import/export and older-reader tests before adoption. A changed store or index goes through the repository's Dexie version and governance process. Keep secrets in existing vaults. Never replicate local credentials in pending state.
- **Boundaries.** Keep declared module APIs and dependencies. Never patch resolved grants or bypass `hasNoLeakingPii` on outbound model or embedding paths. Preserve authentication, session ownership, allowed endpoints and data policy on every retry. Do not expose local commands via Companion. Avoid changes to `plugins/`, the authoring kit and the public contract.
- **UX.** Use existing compact and wide controls, localized accessible names, focus return, announced failure and retry. Test keyboard-only operation and disabled items in open popovers. Add split `en` and `zh-CN` keys and regenerate aggregates. A pending save or failure keeps unsent input visible.
- **Diagnostics.** Use existing redacted diagnostic and routing surfaces. Count outcomes by shell, lane kind and bounded reason such as unavailable, rejected, pending, stale or startup failed. Do not log prompts, command arguments, identifiers, endpoints, tickets, secrets or RPC bodies. Verify no extra model calls and at most one concurrent probe per scope and revision. The package owner investigates any unexpected write, stale dispatch, authorization leak or manual Gateway mutation and halts rollout on the first occurrence.
- **Rollback.** Ship separately reviewable changes with co-located tests and a `cognia-next` changeset for each user-facing increment. Keep new task startup independently disableable. Roll back callers before native support, release only their leases and keep manual Gateway configuration intact. Stop new pending writes and reconcile existing jobs before disabling a writer. Preserve saved choices and aliases. Reverting code cannot undo accepted Host operations, settings sync or model calls. Restore a changed preference only through an explicit user action.

## 5. Verification separates the current baseline from release acceptance

### Local checks on 2026-12-21

| Check               | Result and limit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Catalog and seeding | Direct calls to both collectors with no Host keys produced the F02 counts. `seedDefaultMappingsIfNeeded({ id: "singleton" })` produced `fast`, `balanced`, `powerful`, `reasoning` and `coding`, each Anthropic-only and marked `isDefault`. Adding enabled OpenAI and reseeding returned the same settings object. No live provider request was made.                                                                                                                                            |
| First-turn ordering | Hold a `persistModelSelection(null, …)` operation, copy the empty draft, release a write of `model: "auto"`, then await `waitForModelSelection(null)`. The first snapshot stayed empty, while a fresh snapshot contained Auto. This exercised the real queue, draft store and seed helper outside React.                                                                                                                                                                                          |
| Field clearing      | Four checks passed using the in-memory SQLite IndexedDB test runtime, real `CogniaDB`, `updateSession`, plain and encrypted account databases. From a pinned model, provider and account, explicit `undefined` removed all three on reset. Auto retained `model: "auto"` and cleared provider and account when both were included in the patch. The list projection matched and never contained `accountId`. This does not cover native browser storage or prove all callers supply those clears. |
| Jest                | The first 66 suites below ran together with `--runInBand --runTestsByPath`. **62 suites passed, 4 failed. 3,197 tests passed, 7 failed, 1 skipped.** Six additional suites passed all 135 tests in a separate run. All seven failures also reproduced in narrower runs. An earlier `InvalidStateError` in the encryption suite did not recur in its smaller rerun or the combined run.                                                                                                            |
| Gateway crate       | `cargo test --locked -p cognia-gateway --features tauri-host --lib` initially passed 577 of 578. `failed_durable_cleanup_revokes_live_auth_and_retains_recovery_for_retry` failed a persisted-key assertion. A serial rerun with `-- --test-threads=1` and a repeat with original settings both passed 578 of 578. The first failure remains unexplained.                                                                                                                                         |
| Limits              | The baseline predates implementation. It includes no new IPC, native shell exercise, paired-device acceptance, browser E2E, live provider or production build.                                                                                                                                                                                                                                                                                                                                    |

**Outstanding test failures.** [ChatPane](../../components/chat/chat-view.test.tsx) has three failures involving a missing `usePluginSlotHasExtensions` function and one cold-history notice assertion (`undefined` versus `null`). This leaves the notice and held-pane integration baseline incomplete. The other failures concern [workspace confinement](../../lib/claude/build-options.test.ts), [theme persistence](../../stores/settings/settings-store.test.ts) and [the pet command hint](../../lib/slash-commands/builtin.test.ts). Recheck these before each affected package. None demonstrates a model-selection failure by itself. Do not weaken assertions to turn this baseline green.

### Required implementation tests

Start with a failing behavioral check for each change. Existing suites below are starting points. Add tests beside each affected source, including Rust in-file tests. When a product decision changes a tested policy, record the decision and test the new behavior while retaining protection for the old failure cases.

| Package | Required new evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| WP-1    | Delayed hydration versus user pick, project override, sign-out, paired unknown, legacy versus stored runtime, standalone reconnect, mention and continuation. Cold mint before bind, no manual key, invalid/expired/wrong-owner ticket, concurrent starts, stale release, unclaimed lease expiry and deduplicated retry after a lost response, existing LAN listener, denied manual key on task port and denied task credential on manual port. Verify a real request reaches only the intended test upstream. |
| WP-2    | Empty, disabled, OpenAI-only, no-row Claude login, subscription expiry, invalid custom endpoint, local offline, Host key mismatch, retired model, duplicate IDs and pinned account. Compare closed trigger, search, Recents, keyboard, send resolution, effort, context and A2UI. Assert no writes or provider calls from stale probes.                                                                                                                                                                        |
| WP-3    | Deferred live accept/reject, unmount, A → B → A, two rapid choices with first failing, unrelated title update, late preset, account switch, held open menu and split pane. Fast Welcome direct/team sends on both shells, double-submit, navigation, encrypted clears, delayed Host creation, runtime handoff, late refusal, delayed Host echo, timeout, rejection and reconnect. Assert the exact destination and next sent options.                                                                          |
| WP-4    | Global switch off, explicit opt-in, no candidates, pending probes, disabled custom provider, stale alias with filters disabled, valid fallback after a blocked tier, policy denial, custom-only live route and Fusion off/on. Preserve edited defaults, deletions, imports and presets across reload.                                                                                                                                                                                                          |
| WP-5    | Command with no match, ambiguous, exact and disabled targets. Verify the originating pane. Test sheet preset, cancel, save and reset with duplicate IDs, failed Host mutation, Settings-only configuration, agent fields and Inbox override clearing.                                                                                                                                                                                                                                                          |

<details>
<summary>Reproduce the 66 baseline suites by work package and six follow-up suites</summary>

```sh
# WP-1
pnpm test -- --runInBand --runTestsByPath \
  lib/gateway/mint-session-ticket.test.ts \
  lib/agent/session-runtime-choice.test.ts \
  lib/ai/agent/runtime-catalog/catalog.test.ts \
  hooks/agent/use-agent-runtime-catalog.test.ts \
  stores/agent/agent-runtime-store.test.ts \
  lib/tauri/gateway.test.ts \
  components/agent/mode/runtime-selector.test.tsx \
  lib/chat/turn-route/resolve.test.ts \
  lib/chat/start-session.test.ts \
  hooks/agent/use-lane-runtime-ref.test.ts

# WP-2
pnpm test -- --runInBand --runTestsByPath \
  lib/ai/model-options.test.ts \
  packages/provider-routing/src/model-option-source.test.ts \
  lib/ai/app-default-model.test.ts \
  components/shared/model-select.test.tsx \
  stores/settings/settings-store.test.ts \
  components/settings/provider/provider-detail-panel.test.tsx \
  lib/ai/provider-resolution.test.ts \
  lib/ai/providers/provider-attempt-options.test.ts \
  hooks/chat/use-credential-status.test.ts \
  hooks/onboarding/use-setup-status.test.tsx \
  hooks/chat/use-session-context-window.test.ts \
  components/chat/composer/hooks/use-composer-video-route.test.ts \
  components/a2ui/generation-options.test.tsx \
  components/chat/composer/workflow-bottom-toolbar.test.tsx \
  components/chat/composer/bottom-toolbar.test.tsx \
  lib/ai/effort-surface-session.test.ts \
  components/chat/composer/effort-surface.test.ts \
  lib/chat/session-model-identity.test.ts \
  lib/ai/effort-surface.test.ts \
  components/onboarding/welcome-model-notice-source.test.tsx

# WP-3
pnpm test -- --runInBand --runTestsByPath \
  components/chat/composer/model-picker.test.tsx \
  components/desktop/desktop-chat-workspace.test.tsx \
  components/app-shell-mobile.test.tsx \
  lib/db/sessions.test.ts \
  hooks/agent/use-external-agent-models.test.ts \
  hooks/agent/use-cognia-gateway-models.test.ts \
  hooks/chat/agent-chat-send.test.ts \
  hooks/chat/host-state-send-eligibility.test.ts \
  lib/db/mobile-outbound-queue.test.ts \
  lib/db/session-list.test.ts \
  lib/db/encrypted-content-middleware.test.ts \
  lib/sync/host-state-store.test.ts \
  lib/sync/handlers/sessions.test.ts \
  stores/chat/chat-store.test.ts \
  stores/chat/new-chat-draft-store.test.ts \
  components/chat/chat-view.test.tsx \
  lib/chat/model-selection.test.ts \
  lib/chat/new-chat-draft.test.ts \
  hooks/chat/use-held-pane-session.test.ts \
  hooks/chat/use-sessions.test.ts

# WP-4
pnpm test -- --runInBand --runTestsByPath \
  lib/routing/seed-default-mappings.test.ts \
  lib/claude/build-options.test.ts \
  packages/provider-routing/src/default-mappings.test.ts \
  packages/provider-routing/src/provider-routing-engine.test.ts \
  packages/provider-routing/src/build-preview-engine.test.ts \
  packages/provider-core/src/providers/routing-candidates.test.ts \
  lib/ai/agent/agent-executor.test.ts \
  components/chat/composer/welcome-defaults-control.test.tsx

# WP-5
pnpm test -- --runInBand --runTestsByPath \
  lib/slash-commands/builtin.test.ts \
  components/chat/session-settings-sheet.test.tsx \
  components/settings/provider/provider-model-list.test.tsx \
  components/inbox/provider-model-switcher.test.tsx \
  components/chat/composer/composer-turn-handlers.test.ts \
  components/chat/composer/hooks/use-composer-textarea.test.ts \
  components/settings/provider/routing/provider-model-combobox.test.tsx \
  components/settings/common/provider-model-picker-field.test.tsx

# Follow-up checks for paired creation, execution, Host credentials and aliases
pnpm test -- --runInBand --runTestsByPath \
  lib/chat/host-session-create.test.ts \
  hooks/chat/agent-chat-send-options.test.ts \
  lib/host-secrets/remote-host-keys.test.ts \
  packages/provider-routing/src/cheap-tier.test.ts \
  lib/ai/routing/auto-model-resolution.test.ts \
  components/settings/provider/routing/model-alias-editor.test.tsx
```

</details>

**Integration gates before release.** Run `pnpm typecheck`, `pnpm lint`, `pnpm audit:colocated-tests`, `pnpm audit:modules`, `pnpm lint:static-export`, `pnpm i18n:build`, `pnpm i18n:build:check` and `pnpm lint:i18n`. Check package consumers via `pnpm build:packages`. For WP-1, run `pnpm audit:rust-architecture`, the Gateway tests above and `cargo check --manifest-path src-tauri/Cargo.toml` for app registration and generated permissions. When the command manifest changes, regenerate with `pnpm companion-api:gen` and run `pnpm companion-api:check`, `pnpm audit:companion-command-manifest`, `pnpm audit:command-grammar`, `pnpm audit:host-parity` and `pnpm audit:rpc-semantic-parity`. Inspect actual capability grants and test a denied caller.

Add a Playwright flow for first send, switch, reset and delayed saves under `tests/e2e/`. Run the relevant Chromium and mobile projects via `pnpm test:e2e` and repeat against `pnpm test:e2e:build` followed by `pnpm test:e2e:static`. The [existing catalog spec](../../tests/e2e/settings/model-catalog.spec.ts) covers settings navigation and search only. Capture the route and displayed result for each shell in §4. Browser emulation cannot establish native IPC or paired Host acceptance.

## 6. Decisions and review record

The following are recommendations pending approval. P0 investigation and regression tests can proceed without deciding the optional UI changes.

| Decision                    | Recommendation                                                                                                                                                   | Alternative and consequence                                                                                                                                                                                                                                                                                          |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q1 · Unconfigured providers | Keep a collapsed, disabled section with Configure after eligible results.                                                                                        | Hide until configured for a shorter list with less discovery.                                                                                                                                                                                                                                                        |
| Q2 · Selection scope        | Keep changes per conversation and reuse [explicit promotion](../../components/chat/composer/welcome-defaults-control.tsx). Retain current reset-on-leave for P0. | If draft retention is approved, key it by account, target, workspace and direct/team scope. Keep permission, character, runtime, composition, effort and agent choices together. Clear on explicit discard, successful consumption, lock or logout. Global promotion on each pick would require revisiting ADR-0270. |
| Q3 · Release                | Ship P0 then P1 in separate changes. Require all P0 guards before enabling a new dispatch path.                                                                  | P0 alone defers tier management. Add P2 after shared writes and recovery are proven. A blocked native listener keeps keyless translation disabled and G2 open.                                                                                                                                                       |
| Q4 · Shared defaults        | Derive a sole eligible default locally. Persist only a deliberate shared choice or confirmed repair.                                                             | Automatic shared promotion on a Settings edit would require explicit cross-device impact and conflict rules. Never infer consent from a background probe.                                                                                                                                                            |
| Q5 · Auto activation        | Require explicit global opt-in when disabled, with no automatic change to the default selection.                                                                 | A truly session-only Auto override while the master is off needs a separate policy for old rows, creation, agent execution and paired Hosts.                                                                                                                                                                         |

| Date       | Reviewer or owner                                        | Record                                                                                                                                                    |
| ---------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-12-21 | Runtime, provider routing and chat persistence reviewers | Independent source review reconciled against the working tree. Corrected listener ordering, effective engine resolution, routing and save semantics.      |
| 2026-12-21 | Plan maintainer                                          | Local baseline and limitations recorded in §5. Product decisions remain open. Each package owner supplies the missing acceptance evidence before release. |
