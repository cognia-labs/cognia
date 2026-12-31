/**
 * The connector delivery chokepoint of the outbound policy (ADR-0239).
 *
 * Every automated delivery the gateway (`lib/connectors/delivery-gateway.ts`)
 * persists is planned here first. The caller says what authorizes it, as an
 * {@link OutboundAuthorization}; this module checks that claim and, where the
 * claim does not settle it, asks the engine (`planActionReview`, `via:
 * "delivery"`, always unattended: nobody is asked at this point, so a
 * delivery nothing authorized becomes a draft).
 *
 * | authorization   | checked how                                                        |
 * | --------------- | ------------------------------------------------------------------ |
 * | `tool-call`     | the call is in `authorized-tool-calls.ts` and planned this target   |
 * | `plugin`        | one of the plugin's running, authorized calls planned this target,  |
 * |                 | else the list of the handler Bot run it names (`botRunId`)          |
 * | `human`         | a person confirmed this very action (an IM confirm card)            |
 * | `origin-reply`  | the target is the conversation the reply answers                    |
 * | `system-notice` | the target is the conversation the card or notice belongs to        |
 * | `rerouted`      | the target is the same chat as the job it replaces                  |
 * | `unattended`    | the engine, in the run's own origin                                 |
 *
 * A tool call or plugin whose claim does not hold is planned as unattended in
 * its session's origin rather than refused: what it sends into the origin
 * thread still goes, anything else is drafted. A reply, notice or reroute
 * whose target is another conversation is refused: those claims are made by
 * host code that knows exactly where it is replying, so a mismatch is a bug,
 * and neither a draft of a card nor a guess at the right chat helps anyone.
 *
 * A person's own send (`manual`, `draft-approved`) needs no authorization.
 * Any other source that names none is planned as unattended with no origin.
 *
 * A delivery that cannot wait for a person (`immediate`: a plugin's direct
 * send, a forward) is refused where another would be drafted, with the reason
 * `unapproved`. One with no conversation key (a direct send that names only a
 * platform reference) has an unknown recipient, which nothing authorizes.
 *
 * A delivery that reaches people rather than the conversation (`recipients`:
 * an urgent push, which re-notifies members about a message already sent) is
 * planned for those people, every one of whom must be authorized.
 *
 * A stream (a plugin's `streamReply`) cannot be planned: it names no
 * conversation the host can check, and sends one frame per update.
 * {@link planUnplannedStream} refuses it under enforcement, and the plugin
 * falls back to a governed send; in shadow mode it streams, and its first
 * frame writes a receipt saying enforcement would not have let it.
 *
 * ## Receipts
 *
 * - Enforce mode: every delivery the policy drafts or refuses, and every one
 *   it allows on a grant or a person's confirmation, writes a
 *   `connector-delivery` receipt. A delivery into the origin thread and one a
 *   tool call authorized write none: the first needs no grant, the second is
 *   on the call's own receipt (`authorizedBy.receiptId`).
 * - Shadow mode: only a delivery enforcement would have drafted or refused
 *   writes one, recording what would have happened. A tool call the host has
 *   no record of is not one of them: in shadow mode a permission shortcut can
 *   still answer an outbound call without asking, so a missing record says
 *   nothing about what enforcement would do.
 */

import {
  type ActionReviewActorKind,
  type ActionReviewAuthority,
  type ActionReviewGrant,
  type ActionReviewOutcome,
  type ActionReviewPlanOutcome,
} from "@cognia/agent-config-types/action-review"
import type {
  OutboundJobAuthorization,
  OutboundJobAuthorizationProvenance,
  OutboundJobSource,
} from "@cognia/plugin-contract/lib/db/connector-types"

import { parseConversationKey } from "@cognia/plugin-contract/types/connectors/event"

import {
  authorizedOutboundToolCall,
  runningAuthorizedToolCallsOf,
  type AuthorizedOutboundToolCall,
} from "./authorized-tool-calls"
import {
  conversationTarget,
  outboundFingerprint,
  toReviewTarget,
  type OutboundTarget,
} from "./outbound-targets"
import {
  configuredPolicyGrants,
  defaultProactivePush,
  listedRecipients,
  liveBotRun,
} from "./configured-grants"
import {
  buildActionReviewPlanContext,
  readAppSettings,
  type ActionReviewPlanOrigin,
  type OutboundPolicyGrantList,
  type OutboundSettingsLike,
} from "./plan-context"
import {
  planActionReview,
  resolveMessagingOutboundMode,
  type OutboundAuthorizationMode,
} from "./policy"
import { jobAuthorizationOf, outboundReceipt, type OutboundReceipt } from "./outbound-receipt"
import { resolveSessionRequestOrigin } from "./resolve-request-origin"
import type { PersonalSinkContext } from "@/lib/execution/personal-sink"
import { checkConnectorPersonalSink } from "@/lib/execution/personal-delivery"
import type { OutboundRequest } from "@cognia/plugin-contract/types/connectors/index"

export const OUTBOUND_DELIVERY_POLICY_VERSION = "adr-0239.delivery.v1"

/** A reply into the conversation the request came from. */
export interface OriginReplyAuthorization {
  kind: "origin-reply"
  /** The conversation the triggering message or click arrived in. */
  inboundConversationKey: string
}

/** A card or notice the system posts into the conversation it belongs to. */
export interface SystemNoticeAuthorization {
  kind: "system-notice"
  /** The conversation the card, command or click belongs to. */
  inboundConversationKey: string
}

/** The outbound runner moving a job to a sibling bot of the same chat. */
export interface ReroutedAuthorization {
  kind: "rerouted"
  from: {
    conversationKey: string
    authorizedBy?: OutboundJobAuthorization
    provenance?: OutboundJobAuthorizationProvenance
  }
}

/** Authorizations the gateway only queues or refuses, never drafts. */
export type InThreadAuthorization =
  OriginReplyAuthorization | SystemNoticeAuthorization | ReroutedAuthorization

/** What a caller says authorizes one automated delivery (ADR-0239). */
export type OutboundAuthorization =
  /**
   * Made by an outbound tool while it runs, naming its call. The host's
   * record of the call (`authorized-tool-calls.ts`) decides, not the claim.
   */
  | {
      kind: "tool-call"
      sessionId: string
      toolUseId: string
      /**
       * The delivery goes into a conversation the call itself just created
       * (`im_create_chat`, `im_dispatch_task`), which no plan could name: it is
       * covered by the people the call was authorized to reach.
       */
      createdConversation?: boolean
    }
  /** Plugin code (`ctx.connectors.enqueueSend`, `ctx.skills.invokeBuiltIn`). */
  | {
      kind: "plugin"
      pluginId: string
      /** The handler Bot run it acts for, which lends the installation's list while it runs. */
      botRunId?: string
    }
  /** A person confirmed this very action: the IM confirm card of a built-in skill. */
  | { kind: "human"; actor: ActionReviewActorKind }
  | OriginReplyAuthorization
  | SystemNoticeAuthorization
  /** A schedule, workflow, Bot, notification or plugin with no person in the loop. */
  | {
      kind: "unattended"
      /** Who is sending, for the receipt and the draft: `task:<id>`, `workflow:<id>`, … */
      ownerRef: string
      /** The run's origin. Default: the origin of `sessionId`, else none. */
      origin?: ActionReviewPlanOrigin
      /** The session the delivery belongs to, if any. */
      sessionId?: string
      /** Recipient lists a person configured for this sender. */
      policyGrants?: readonly OutboundPolicyGrantList[]
    }
  | ReroutedAuthorization

export interface DeliveryPlanInput {
  /** Host invocation/job provenance, kept outside the plugin's message fields. */
  personalContext: PersonalSinkContext
  payload?: unknown
  /** Only a Host reply/proactive delivery with a private rerouting implementation sets this. */
  canNarrowPersonal?: boolean
  deliveryMode?: "reply" | "proactive" | "reengagement"
  adapterId: string
  /** Empty when the delivery names no conversation the host can check. */
  conversationKey: string
  source: OutboundJobSource
  authorization?: OutboundAuthorization
  /**
   * Goes out now or not at all: there is no draft to hold it in. Where the
   * policy would draft it, it is refused (`unapproved`).
   */
  immediate?: boolean
  /**
   * The people it reaches, when that is not the conversation itself: an
   * urgent push re-notifies these members about a message already in
   * `conversationKey`. Every one must be authorized. Default: the
   * conversation.
   */
  recipients?: readonly OutboundTarget[]
}

/** A `connector-delivery` receipt, for the gateway to write. */
export type DeliveryReceipt = OutboundReceipt

export type DeliveryDenyReason =
  | "personal"
  /** A person refused this recipient for the current request. */
  | "fenced"
  /** A reply, notice or reroute named a conversation other than its own. */
  | "conversation-mismatch"
  /** Nothing authorized its recipient, and it cannot wait for a person ({@link DeliveryPlanInput.immediate}). */
  | "unapproved"

export type DeliveryDecision =
  | {
      action: "send"
      authorizedBy?: OutboundJobAuthorization
      receipt?: DeliveryReceipt
      provenance: Pick<OutboundJobAuthorizationProvenance, "mode" | "plan" | "receiptId">
    }
  | { action: "draft"; draftSessionId: string; receipt: DeliveryReceipt }
  | { action: "deny"; reason: DeliveryDenyReason; receipt: DeliveryReceipt }

export interface PlanDeliveryDeps {
  checkPersonal?: typeof checkConnectorPersonalSink
  /** App settings, for the mode. Default: the settings store. */
  settings?: () => OutboundSettingsLike | Promise<OutboundSettingsLike>
  /** A session's origin. Default: `resolveSessionRequestOrigin`. */
  resolveSessionOrigin?: (sessionId: string) => Promise<ActionReviewPlanOrigin>
  /** Test seam for the fence and grant query. */
  listAuthKeys?: (prefix: string, now: number) => Promise<string[]>
  /**
   * The lists configured on the target's connector instance and conversation.
   * Default: {@link configuredPolicyGrants}.
   */
  configuredGrants?: (
    targets: readonly OutboundTarget[],
    options: { conversationKeys: readonly string[] }
  ) => Promise<OutboundPolicyGrantList[]>
  now?: () => number
  newRequestId?: () => string
}

/** A person's own send. */
const HUMAN_SOURCES: ReadonlySet<OutboundJobSource> = new Set(["manual", "draft-approved"])

/** Tools that deliver into a conversation they create (`createdConversation`). */
const CONVERSATION_CREATING_TOOLS: ReadonlySet<string> = new Set([
  "im_create_chat",
  "im_dispatch_task",
])

/** Whether two conversation keys reach the same chat: platform and chat id, any bot, any thread. */
export function sameChat(a: string, b: string): boolean {
  try {
    const left = parseConversationKey(a.trim())
    const right = parseConversationKey(b.trim())
    return (
      left.remoteChatId !== "" &&
      left.platform === right.platform &&
      left.remoteChatId === right.remoteChatId
    )
  } catch {
    return false
  }
}

/**
 * Whether the list that allowed a queued delivery still holds its chat. A
 * person may shorten a list, or turn proactive pushes off, while the delivery
 * waits. A copy moved to a sibling bot rests on the list of the bot it was
 * first planned for, so only the chat is compared.
 */
export async function policyGrantHolds(
  policyRef: string,
  conversationKey: string
): Promise<boolean> {
  const [, optedIn] = /^proactive-push:(.+)$/.exec(policyRef) ?? []
  if (optedIn) return sameChat(optedIn, conversationKey) && defaultProactivePush(optedIn)
  return (await listedRecipients(policyRef)).some(
    ({ recipient }) =>
      recipient.kind === "conversation" &&
      sameChat(recipient.recipient.replace(/^conv:/, ""), conversationKey)
  )
}

function unknownRecipient(input: DeliveryPlanInput): OutboundTarget {
  return { kind: "unknown", channel: input.adapterId, recipient: "*" }
}

function deliveryTargets(input: DeliveryPlanInput): OutboundTarget[] {
  if (input.recipients) {
    return input.recipients.length > 0 ? [...input.recipients] : [unknownRecipient(input)]
  }
  return [conversationTarget(input.conversationKey) ?? unknownRecipient(input)]
}

function covers(
  call: AuthorizedOutboundToolCall,
  targets: readonly OutboundTarget[],
  createdConversation: boolean | undefined
): boolean {
  return targets.every(
    (target) =>
      call.fingerprints.includes(outboundFingerprint(target)) ||
      (createdConversation === true &&
        target.kind === "conversation" &&
        CONVERSATION_CREATING_TOOLS.has(call.toolName))
  )
}

interface PlanningEnv {
  input: DeliveryPlanInput
  targets: OutboundTarget[]
  mode: OutboundAuthorizationMode
  settings: OutboundSettingsLike
  now: number
  deps: PlanDeliveryDeps
}

function sendDecision(
  env: PlanningEnv,
  plan: OutboundJobAuthorizationProvenance["plan"],
  authorizedBy?: OutboundJobAuthorization,
  receipt?: DeliveryReceipt
): Extract<DeliveryDecision, { action: "send" }> {
  const receiptId = receipt?.request.requestId ?? authorizedBy?.receiptId
  return {
    action: "send",
    ...(authorizedBy ? { authorizedBy } : {}),
    ...(receipt ? { receipt } : {}),
    provenance: { mode: env.mode, plan, ...(receiptId ? { receiptId } : {}) },
  }
}

interface ReceiptArgs {
  ownerRef?: string
  sessionId?: string
  origin?: ActionReviewPlanOrigin
  plan: ActionReviewPlanOutcome
  outcome: ActionReviewOutcome
  authority: ActionReviewAuthority
  grant?: ActionReviewGrant
  actor?: { kind: ActionReviewActorKind }
  reason: string
}

function receiptFor(env: PlanningEnv, args: ReceiptArgs): DeliveryReceipt {
  return outboundReceipt({
    requestId: `delivery:${env.deps.newRequestId?.() ?? crypto.randomUUID()}`,
    origin: {
      channel: "connector-delivery",
      scope: "connector",
      ...(args.sessionId ? { sessionId: args.sessionId } : {}),
      // Nobody is asked at the delivery chokepoint.
      headless: true,
      ...(args.origin?.rootSessionId ? { rootSessionId: args.origin.rootSessionId } : {}),
      ...(args.origin?.instructionEpoch ? { instructionEpoch: args.origin.instructionEpoch } : {}),
    },
    subject: {
      kind: "connector-delivery",
      ref: args.ownerRef ?? env.input.source,
      targets: env.targets.map(toReviewTarget),
    },
    plan: args.plan,
    enforced: env.mode === "enforce",
    outcome: args.outcome,
    authority: args.authority,
    ...(args.grant ? { grant: args.grant } : {}),
    ...(args.actor ? { actor: args.actor } : {}),
    reason: args.reason,
    now: env.now,
  })
}

/**
 * The plan's outcome as the delivery sees it: drafted or refused under
 * enforcement, sent and recorded under shadow mode.
 */
function withheld(
  env: PlanningEnv,
  outcome: "draft" | "deny",
  args: Omit<ReceiptArgs, "plan" | "outcome" | "authority" | "reason"> & {
    denyReason?: DeliveryDenyReason
    draftSessionId?: string
  }
): DeliveryDecision {
  if (outcome === "draft" && env.input.immediate) {
    outcome = "deny"
    args = { ...args, denyReason: "unapproved" }
  }
  const what =
    outcome === "draft"
      ? "nothing authorized its recipient"
      : args.denyReason === "fenced"
        ? "a person refused its recipient for the current request"
        : args.denyReason === "unapproved"
          ? "nothing authorized its recipient, and it cannot wait for a person"
          : "it named a conversation other than the one it answers"
  if (env.mode === "shadow") {
    return sendDecision(
      env,
      outcome,
      undefined,
      receiptFor(env, {
        ...args,
        plan: outcome,
        outcome: "allow",
        authority: "policy-default",
        reason: `delivered: outbound authorization is in shadow mode; enforcement would have ${
          outcome === "draft" ? "held it as a draft" : "refused it"
        } (${what})`,
      })
    )
  }
  if (outcome === "draft") {
    return {
      action: "draft",
      draftSessionId: args.draftSessionId ?? args.sessionId ?? args.ownerRef ?? env.input.source,
      receipt: receiptFor(env, {
        ...args,
        plan: "draft",
        outcome: "deny",
        authority: "policy-default",
        reason: `held as a draft for a person to approve: ${what}`,
      }),
    }
  }
  return {
    action: "deny",
    reason: args.denyReason ?? "conversation-mismatch",
    receipt: receiptFor(env, {
      ...args,
      plan: "deny",
      outcome: "deny",
      authority: "policy-deny",
      reason: `refused: ${what}`,
    }),
  }
}

async function planUnattended(
  env: PlanningEnv,
  unattended: {
    ownerRef: string
    origin?: ActionReviewPlanOrigin
    sessionId?: string
    policyGrants?: readonly OutboundPolicyGrantList[]
  }
): Promise<DeliveryDecision> {
  let origin: ActionReviewPlanOrigin = unattended.origin ?? {}
  let result: ReturnType<typeof planActionReview>
  try {
    if (!unattended.origin && unattended.sessionId) {
      origin = await (env.deps.resolveSessionOrigin ?? sessionPlanOrigin)(unattended.sessionId)
    }
    // The sender's own lists (a Bot's), and the ones a person configured on
    // the bot account and the conversation this delivery goes through.
    const policyGrants = [
      ...(unattended.policyGrants ?? []),
      ...(await (env.deps.configuredGrants ?? configuredPolicyGrants)(env.targets, {
        conversationKeys: env.input.conversationKey ? [env.input.conversationKey] : [],
      })),
    ]
    const context = await buildActionReviewPlanContext({
      origin,
      unattended: true,
      via: "delivery",
      settings: env.settings,
      modeOverride: env.mode,
      ...(policyGrants.length > 0 ? { policyGrants } : {}),
      now: env.now,
      ...(env.deps.listAuthKeys ? { listAuthKeys: env.deps.listAuthKeys } : {}),
    })
    result = planActionReview({ verdict: "ask", targets: env.targets }, context)
  } catch (error) {
    // Shadow mode changes nothing, so a planning failure must not either.
    // Under enforcement nothing was shown to authorize the recipient, so the
    // delivery waits for a person rather than going out on a failure.
    console.warn("[outbound] delivery planning failed", error)
    if (env.mode === "shadow") return sendDecision(env, "unplanned")
    return withheld(env, "draft", {
      ownerRef: unattended.ownerRef,
      ...(unattended.sessionId ? { sessionId: unattended.sessionId } : {}),
      origin,
      draftSessionId: unattended.sessionId ?? origin.rootSessionId ?? unattended.ownerRef,
    })
  }
  const receiptArgs = {
    ownerRef: unattended.ownerRef,
    ...(unattended.sessionId ? { sessionId: unattended.sessionId } : {}),
    origin,
  }

  switch (result.plan.outcome) {
    case "allow": {
      const authority = result.authority ?? "policy-default"
      if (!result.grant) {
        if (env.input.deliveryMode && env.input.deliveryMode !== "reply")
          return withheld(env, "draft", { ...receiptArgs, draftSessionId: unattended.sessionId })
        // The origin thread: needs no grant and no receipt.
        return sendDecision(env, "allow", { authority })
      }
      const receipt =
        env.mode === "enforce"
          ? receiptFor(env, {
              ...receiptArgs,
              plan: "allow",
              outcome: "allow",
              authority,
              grant: result.grant,
              reason: `allowed by a ${result.grant.scope} grant`,
            })
          : undefined
      return sendDecision(
        env,
        "allow",
        {
          ...(receipt ? { receiptId: receipt.request.requestId } : {}),
          authority,
          grantScope: result.grant.scope,
          ...(result.grant.policyRef ? { policyRef: result.grant.policyRef } : {}),
        },
        receipt
      )
    }
    case "deny":
      return withheld(env, "deny", { ...receiptArgs, denyReason: "fenced" })
    case "ask":
    case "draft":
    case "park":
      return withheld(env, "draft", {
        ...receiptArgs,
        draftSessionId: unattended.sessionId ?? origin.rootSessionId ?? unattended.ownerRef,
      })
  }
}

/** What {@link planUnplannedStream} decides for one stream. */
export interface UnplannedStreamDecision {
  personalWithheld?: boolean
  /** Whether it may stream: only while messaging is not enforced. */
  stream: boolean
  /** In shadow mode, the record that enforcement would not have let it stream. */
  receipt?: DeliveryReceipt
}

/**
 * Decide a stream no plan can cover (see the module comment). `ownerRef`
 * names the sender, as an unattended delivery's does (`plugin:<id>`). Its
 * recipient is unknown: the stream reaches whatever the sender's own
 * platform reference names.
 */
export async function planUnplannedStream(
  input: {
    adapterId: string
    ownerRef: string
    source: OutboundJobSource
    personalContext: PersonalSinkContext
    payload?: unknown
  },
  deps: Pick<PlanDeliveryDeps, "settings" | "now" | "newRequestId" | "checkPersonal"> = {}
): Promise<UnplannedStreamDecision> {
  const personal = await (deps.checkPersonal ?? checkConnectorPersonalSink)(
    input.personalContext,
    input.adapterId,
    undefined,
    input.payload
  )
  if (personal.outcome !== "allow") return { stream: false, personalWithheld: true }
  const settings = await (deps.settings ?? readAppSettings)()
  const mode = resolveMessagingOutboundMode(settings, { unattended: true })
  if (mode === "enforce") return { stream: false }
  const planInput: DeliveryPlanInput = {
    personalContext: input.personalContext,
    adapterId: input.adapterId,
    conversationKey: "",
    source: input.source,
    immediate: true,
  }
  const env: PlanningEnv = {
    input: planInput,
    targets: [unknownRecipient(planInput)],
    mode,
    settings,
    now: deps.now?.() ?? Date.now(),
    deps,
  }
  return {
    stream: true,
    receipt: receiptFor(env, {
      ownerRef: input.ownerRef,
      plan: "deny",
      outcome: "allow",
      authority: "policy-default",
      reason:
        "streamed: outbound authorization is in shadow mode; enforcement would not have let it stream (a stream names no conversation the host can check, so no plan covers it), and the sender would have fallen back to a governed send",
    }),
  }
}

/** A session's origin, as the engine keys its fence and grants. */
export async function sessionPlanOrigin(sessionId: string): Promise<ActionReviewPlanOrigin> {
  const resolved = await resolveSessionRequestOrigin(sessionId)
  return {
    rootSessionId: resolved.rootSessionId,
    instructionEpoch: resolved.instructionEpoch,
    ...(resolved.originThread ? { originThread: resolved.originThread } : {}),
  }
}

/** Plan one delivery. See the module comment for what each authorization means. */
export async function planDelivery(
  input: DeliveryPlanInput,
  deps: PlanDeliveryDeps = {}
): Promise<DeliveryDecision> {
  const auth = input.authorization
  const settings = await (deps.settings ?? readAppSettings)()
  const isInThreadExemptOrSameChat =
    (!auth && HUMAN_SOURCES.has(input.source)) ||
    auth?.kind === "human" ||
    ((auth?.kind === "origin-reply" || auth?.kind === "system-notice") &&
      sameChat(auth.inboundConversationKey, input.conversationKey)) ||
    (auth?.kind === "rerouted" && sameChat(auth.from.conversationKey, input.conversationKey))
  const env: PlanningEnv = {
    input,
    targets: deliveryTargets(input),
    mode:
      input.deliveryMode && input.deliveryMode !== "reply"
        ? "enforce"
        : isInThreadExemptOrSameChat
          ? resolveMessagingOutboundMode(settings, {})
          : resolveMessagingOutboundMode(settings, {
              unattended: true,
              crossConversation: true,
            }),
    settings,
    now: deps.now?.() ?? Date.now(),
    deps,
  }

  const personalContext = input.personalContext
  const personal = await (deps.checkPersonal ?? checkConnectorPersonalSink)(
    personalContext,
    input.adapterId,
    input.conversationKey,
    input.payload,
    {
      recipients: input.recipients,
      request: input.payload as OutboundRequest | undefined,
      canNarrow: input.canNarrowPersonal,
    }
  )
  if (personal.outcome === "withhold")
    return {
      action: "deny",
      reason: "personal",
      receipt: receiptFor(env, {
        plan: "deny",
        outcome: "deny",
        authority: "policy-default",
        reason: "Personal content withheld: only its person may disclose it to another audience",
      }),
    }

  if (!auth && HUMAN_SOURCES.has(input.source)) return sendDecision(env, "exempt")
  if (!auth) return planUnattended(env, { ownerRef: `source:${input.source}` })

  switch (auth.kind) {
    case "origin-reply":
    case "system-notice":
      if (input.deliveryMode && input.deliveryMode !== "reply")
        return withheld(env, "deny", { denyReason: "unapproved" })
      return sameChat(auth.inboundConversationKey, input.conversationKey)
        ? sendDecision(env, "allow", { authority: "policy-default" })
        : withheld(env, "deny", { denyReason: "conversation-mismatch" })
    case "rerouted":
      if (!sameChat(auth.from.conversationKey, input.conversationKey)) {
        return withheld(env, "deny", { denyReason: "conversation-mismatch" })
      }
      if (auth.from.provenance) {
        const { mode, plan, receiptId } = auth.from.provenance
        return {
          action: "send",
          ...(auth.from.authorizedBy ? { authorizedBy: auth.from.authorizedBy } : {}),
          provenance: { mode, plan, ...(receiptId ? { receiptId } : {}) },
        }
      }
      if (auth.from.authorizedBy) return sendDecision(env, "allow", auth.from.authorizedBy)
      // A person's own send (manual, an approved draft) is exempt wherever it
      // goes; a legacy row of one carries neither provenance nor authority.
      if (HUMAN_SOURCES.has(input.source)) return sendDecision(env, "exempt")
      // Nothing authorized the original. Shadow keeps the old outcome on
      // record. Enforce refuses the copy: the runner authorizes the original
      // before rerouting, so this only happens when the mode flipped between
      // its read and this one, and the original then waits to be planned on
      // the next pass. Sending it as `enforce/unplanned` would never be re-planned.
      if (env.mode === "shadow") return sendDecision(env, "unplanned")
      return withheld(env, "deny", { denyReason: "unapproved" })
    case "human": {
      const receipt =
        env.mode === "enforce"
          ? receiptFor(env, {
              plan: "allow",
              outcome: "allow",
              authority: "human",
              grant: { scope: "once" },
              actor: { kind: auth.actor },
              reason: "a person confirmed this action",
            })
          : undefined
      return sendDecision(
        env,
        "allow",
        {
          ...(receipt ? { receiptId: receipt.request.requestId } : {}),
          authority: "human",
          grantScope: "once",
        },
        receipt
      )
    }
    case "tool-call": {
      const call = authorizedOutboundToolCall(auth.sessionId, auth.toolUseId, env.now)
      if (call && covers(call, env.targets, auth.createdConversation)) {
        return sendDecision(env, "allow", jobAuthorizationOf(call))
      }
      if (!call && env.mode === "shadow") return sendDecision(env, "unplanned")
      return planUnattended(env, {
        ownerRef: `tool-call:${auth.toolUseId}`,
        sessionId: auth.sessionId,
      })
    }
    case "plugin": {
      const call = runningAuthorizedToolCallsOf(`plugin:${auth.pluginId}`, env.now).find((c) =>
        covers(c, env.targets, false)
      )
      if (call) return sendDecision(env, "allow", jobAuthorizationOf(call))
      // The handler Bot run the plugin named may reach its installation's
      // recipients, inside that installation's fence.
      const bot = liveBotRun(auth.pluginId, auth.botRunId)
      return planUnattended(env, {
        ownerRef: `plugin:${auth.pluginId}`,
        ...(bot ? { origin: bot.origin, policyGrants: bot.policyGrants } : {}),
      })
    }
    case "unattended":
      return planUnattended(env, auth)
  }
}
