/**
 * Built-in skill contracts (ADR-0026).
 *
 * A "built-in skill" is a code-reviewed first-party MCP tool the chat
 * assistant can call. Distinct from:
 *   - user-installable Skills (`lib/db/skills.ts`) — untrusted-content,
 *     prompt-only, NOT executable tools.
 *   - plugin tools (`lib/plugin/...`) — third-party loadable plugins
 *     that contribute tools via `ctx.agent.registerTool()`.
 *
 * Built-in skills live in-tree under `lib/skills/built-in/<family>/` and
 * self-register at module load via `registerBuiltInSkill()`. The renderer
 * holds the credentials and audit trail; the sidecar sees them as
 * synthetic MCP tools whose execution proxies back to the renderer via
 * the existing plugin-tools IPC channel.
 *
 * Trust model (matches ADR-0026):
 *   - `"read"`         skills: `imAccess: "always"`, no HITL, PII gate + audit only.
 *   - `"write"`        skills: HITL via A2UI confirm card by default;
 *                      `ConversationOverrideRow.requireHitlForWrites = false` opts out.
 *   - `"destructive"`  skills: HITL always; channel must opt-in via
 *                      `ConversationOverrideRow.allowedBuiltInSkillIds`.
 */

import type { z, ZodTypeAny } from "zod"

import type { OutboundAuthorization } from "@/lib/policy/action-review/plan-delivery"
import type { PlatformKind } from "@cognia/plugin-contract/types/connectors/platform-kind"
import type { Capability } from "@cognia/plugin-contract/types/connectors/capability"
import type {
  BuiltInSkillMutation,
  PlatformSkillCapability,
} from "@cognia/plugin-contract/types/connectors/skill-capability"
import type { A2UISegmentContent } from "@cognia/plugin-contract/types/connectors/segment"
import type { AdapterInstanceRow, ConversationOverrideRow } from "@/lib/db/connector-types"
import type { DatabaseScopeSnapshot } from "@/lib/db/schema"
export type { BuiltInSkillResult } from "@cognia/plugin-contract/lib/skills/built-in/types"

export type { BuiltInSkillMutation, PlatformSkillCapability }

/**
 * IM access tier for a built-in skill.
 *
 *   - `"always"`   — assistant may invoke from any session (including IM
 *                    auto-mode) when `allowedBuiltInSkillIds` permits it.
 *                    Default for `mutation === "read"`.
 *   - `"opt-in"`   — channel must explicitly list the skill id in
 *                    `ConversationOverrideRow.allowedBuiltInSkillIds`.
 *                    Default for `mutation === "destructive"`.
 *   - `"blocked"`  — never exposed in IM, only in desktop in-app chat.
 *                    Reserved for skills that should never round-trip
 *                    through a connector callback.
 *
 * `channelSkillRefusal` (`channel-allowance.ts`) is the one reading of these
 * tiers against a conversation's allowance.
 */
export type BuiltInSkillImAccess = "always" | "opt-in" | "blocked"

/**
 * Bilingual labels follow the existing `i18n/messages/{en,zh-CN}.json`
 * pair convention. Settings UI reads the active locale; system prompts
 * default to English.
 */
export interface BilingualString {
  en: string
  "zh-CN": string
}

export interface BuiltInSkillActingSender {
  remoteUserId: string
  principalId?: string
  unionId?: string
}

/** Unknown is distinct from a verified, nonempty set of turn contributors. */
export type BuiltInSkillActingSenders = readonly BuiltInSkillActingSender[] | "unknown"

export interface BuiltInSkillContext {
  /** Host outbound delivery of an exact run; never accepted from skill arguments. */
  delivery?: boolean
  /** The chat session this invocation belongs to. */
  sessionId: string
  /** Exact host execution identity, when supplied by the tool transport. */
  executionRunId?: string
  /** Hydrated lineage hint only; personal-token gates must re-resolve host evidence. */
  personalLane?: "local-session" | "unverified"
  /** Human contributors to this turn; confirmation re-fires carry the verified clicker. */
  actingSenders?: BuiltInSkillActingSenders
  /** Host-owned cancellation; never serialized into persisted confirmation bindings. */
  signal?: AbortSignal
  /**
   * Effective working directory resolved from the session or its linked
   * workspace. Filesystem-backed desktop skills are confined to this root.
   */
  workspaceRoot?: string
  /** Execution project and actor survive a confirmation's invoking-row cleanup. */
  projectId?: string
  characterId?: string
  /** Host-restored root authority for a confirmed invocation; not an execution workspace. */
  imAuthoritySessionId?: string
  /** Platform binding when the session is connector-bound. */
  imBinding?: {
    adapterId: string
    platform: PlatformKind
    conversationKey: string
  }
  /**
   * Explicit Lark connection selected by a skill argument. This is a routing
   * request, not authority: the auth bridge still enforces the session's
   * authoritative IM binding and rejects conflicting account selections.
   */
  larkAdapterId?: string
  /** Per-conversation override row, if any — drives HITL / allowlist gates. */
  imOverrideRow?: ConversationOverrideRow
  /** Adapter-level skill ceiling and write-HITL default for IM sessions. */
  imAdapterRow?: Pick<AdapterInstanceRow, "builtInSkillCeiling" | "requireHitlForWrites">
  /**
   * Whether the dispatcher should bypass HITL. Set to `true` when re-firing
   * a skill in response to a user clicking "Confirm" on the A2UI confirm card.
   * The bus path sets this; assistant-driven first invocations never set it.
   */
  hitlBypass?: boolean
  /**
   * A person approved THIS invocation: the IM confirm card's callback
   * (`hitlBypass`) or a click on the desktop approval dialog. Owned by the
   * dispatcher, which overwrites whatever a caller passed, so an agent cannot
   * claim it. A remembered "allow for session" grant is NOT a confirmation of
   * this call and leaves it false. Skills that consult a standing policy about
   * unattended writes (the scheduler's `agentAutoCreate`) read it.
   */
  humanConfirmed?: boolean
  /** Host-owned preflight identity. Only the confirmation binding may restore it. */
  confirmationTarget?: string
  /** A fresh activation for each dispatch, including a persisted IM callback. */
  invocationScope?: DatabaseScopeSnapshot
  /**
   * What authorizes the connector deliveries this invocation makes (ADR-0239),
   * set by the host path that started it: the agent's tool call
   * (`agent-tool-dispatch`), a person's click on the IM confirm card (the bus), or
   * a plugin (`ctx.skills.invokeBuiltIn`). Absent elsewhere (a `/lark` command,
   * which an agent can also run): the deliveries are then planned as
   * unattended in the session's origin (`skillDeliveryAuthorization`).
   */
  outboundAuthorization?: OutboundAuthorization
  /** Wall-clock for audit rows; defaults to `Date.now()`. */
  now?: number
}

/** What a skill's preflight found out about one call. */
export interface BuiltInSkillReview {
  /** What a confirmation is about. One given for something else is not used. */
  confirmationTarget?: string
  /** Replaces the skill's own surface for this call. */
  hitlSurface?: () => A2UISegmentContent
  /**
   * Who has to agree to this call, when the tier alone does not say.
   *
   *   `none`       nobody: a `write` that only touches what this conversation
   *                started itself. Never lifts a `destructive` confirmation.
   *   `each-time`  a person, for this very call, whatever the channel allows
   *                and whatever grant is remembered for the session.
   */
  confirmation?: "none" | "each-time"
}

/**
 * A single built-in skill. Implementations under
 * `lib/skills/built-in/<family>/<skill>.ts` call `registerBuiltInSkill()`
 * at module load with a frozen `BuiltInSkill` value.
 *
 * `inputSchema` is a Zod schema — it doubles as runtime arg validation
 * AND as the MCP tool's JSON-Schema (rendered via `zod-to-json-schema`
 * in `manifest.ts`). Keep schemas tight — overly-permissive shapes
 * widen the PII surface unnecessarily.
 */
export interface BuiltInSkill<Args extends ZodTypeAny = ZodTypeAny> {
  /** Stable globally-unique id, e.g. `"lark.calendar.list_events"`. */
  id: string
  /** Family grouping, e.g. `"lark.calendar"`. */
  family: string
  /** Bilingual display label for settings UI + prompt injection. */
  label: BilingualString
  /** Bilingual description shown in settings UI + MCP tool description. */
  description: BilingualString
  /** Adapters this skill is exposed on. `"any"` = cross-platform. */
  platforms: readonly PlatformKind[] | "any"
  /**
   * Channel capabilities the skill requires. The manifest filter drops
   * the skill from a channel that doesn't declare every entry — e.g. a
   * Lark calendar-create skill requires `["rich-card.lark"]` so the
   * HITL confirm card can render.
   */
  requires?: readonly Capability[]
  mutation: BuiltInSkillMutation
  imAccess: BuiltInSkillImAccess
  /**
   * MCP tool name as the assistant sees it, e.g. `"lark_calendar_list_events"`.
   * MUST be a valid JSON identifier; the manifest builder uses this verbatim.
   * Convention: family + skill suffix joined with `_` (`issue.list` → `issue_list`).
   * One deliberate divergence: the `schedule.*` family uses `scheduler_*` tool
   * names to match the `lib/scheduler` subsystem and the native `scheduler_*`
   * command vocabulary. Ids are the wrong side to fix — they persist in
   * `ConversationOverrideRow.allowedBuiltInSkillIds`, so renaming `schedule.*`
   * would silently de-authorize channels that already allowlisted it.
   */
  mcpToolName: string
  /** Zod schema validating the args the assistant passes to `execute`. */
  inputSchema: Args
  /**
   * Top-level arg fields that INTENTIONALLY carry contact identifiers
   * (emails / phone numbers / name queries) destined for the platform's OWN
   * directory API — e.g. `im.resolve_contact`'s lookup keys. The
   * dispatcher's serialized-args PII scan excludes exactly these fields
   * (they would otherwise hard-block the skill's entire purpose: the email
   * detector fires on every lookup); every other field is still scanned,
   * and the values remain visible in the HITL surface where one exists.
   * Use sparingly and only for identifier-lookup fields — never for free
   * text that leaves the platform's tenant.
   */
  piiArgFields?: readonly string[]
  /**
   * Skill body. Receives validated args + ctx. MUST NOT touch the DOM,
   * Tauri, or React. May call `execFile` to lark-cli, may hit Lark
   * OpenAPI directly, may read from Dexie via `lib/db/*` helpers.
   */
  execute: (args: z.infer<Args>, ctx: BuiltInSkillContext) => Promise<unknown>
  /**
   * Checks that need I/O, run after the schema and PII gates and BEFORE the
   * HITL confirmation. Throw to refuse: the message is returned to the
   * assistant as `{ status: "error" }` and no confirmation is shown. This is
   * where a skill rejects a write that would fail anyway (an invalid trigger,
   * a policy that refuses it, an id that names nothing), so the user is never
   * asked to approve something that cannot succeed. In preflight,
   * `ctx.humanConfirmed` means "a person will have confirmed this before it
   * executes" (a confirmation is about to be requested, or already was), as the
   * tier has it before the answer's own `confirmation` applies.
   */
  preflight?: (args: z.infer<Args>, ctx: BuiltInSkillContext) => Promise<void | BuiltInSkillReview>
  /**
   * Build the A2UI confirm surface for HITL. Required when
   * `mutation !== "read"`; the dispatcher refuses to register a write
   * or destructive skill without this. The surface MUST include two
   * Button components with action ids `"confirm"` and `"cancel"` so
   * the dispatcher's binding lookup can resolve the click.
   */
  hitlSurface?: (args: z.infer<Args>) => A2UISegmentContent
}

/**
 * Whether skills that need something outside the host can run now (a CLI at
 * a certified version, say). A module contributing a skill family through
 * its manifest (`builtinSkills`) may hand one over; the manifest builder and
 * the capability summary drop a skill a gate governs and finds unavailable.
 */
export interface BuiltInSkillAvailability {
  /** Whether this gate decides for the skill. Synchronous and deterministic. */
  governs(skillId: string): boolean
  /**
   * The verdict from what the gate last learned. Never blocks: a gate that
   * has learned nothing yet starts learning in the background and answers
   * from what it has, which may be "not available".
   */
  isAvailable(skillId: string): boolean
  /**
   * Learn what a manifest for `scope` depends on, waiting for it, and name
   * it: a key that changes whenever a verdict could, for caching a manifest.
   * `null` when no skill the gate governs can be offered in that scope (a
   * conversation on another platform), so nothing needs learning.
   */
  settle(scope: { platform?: PlatformKind }): Promise<string | null>
}
