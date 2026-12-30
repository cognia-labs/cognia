/**
 * What a connector vendor contributes to the IM framework (ADR-0250 §14,
 * vendor layer 3).
 *
 * The framework under `lib/connectors/` names no vendor and imports no vendor
 * implementation. Where it needs vendor behaviour without a live adapter at
 * hand — a static table, a fallback card, a startup service — it looks the
 * platform up here and calls the hook, so a branch like
 * `if (row.type === "lark")` becomes `connectorVendor(row.type)?.hook?.(…)`.
 * Behaviour a running adapter owns stays on `PlatformAdapter` (for example
 * `runPresentation`); this seam is host-internal and is not part of the plugin
 * contract.
 *
 * The vendor list is `lib/connectors/adapters/_vendors.ts`, which may import
 * only `adapters/<vendor>/contribution.ts` files (`pnpm audit:modules`, G8).
 * A contribution keeps its eager imports to light constants and loads the rest
 * inside its hooks, because every framework file that reads this seam pulls the
 * list in.
 */

import type { z } from "zod"
import type {
  OutboundRequest,
  PlatformAdapter,
} from "@cognia/plugin-contract/types/connectors/index"
import type { TransportMode } from "@cognia/plugin-contract/types/connectors/adapter"
import type { Capability } from "@cognia/plugin-contract/types/connectors/capability"
import type {
  NormalizedInboundEvent,
  ParsedConversationKey,
} from "@cognia/plugin-contract/types/connectors/event"
import type {
  A2UISegmentContent,
  MessageSegment,
} from "@cognia/plugin-contract/types/connectors/segment"
import type { RunProjectionSnapshot } from "@cognia/plugin-contract/types/execution/run"
import type { IdentityPrincipalLinks } from "@/types/modules/ports/identity-principal-links"
import type { PrincipalRefV1 } from "@cognia/plugin-contract/types/execution/acting-identity"
import type { SinkAudienceV1 } from "@cognia/plugin-contract/types/execution/personal-sink"
import type { AdapterInstancePatch } from "@/lib/db/adapter-instances"
import type {
  AdapterInstanceRow,
  ConversationRoomRoster,
  QQGroupLinkRecord,
} from "@/lib/db/connector-types"
import type { BuiltInSkillAvailability } from "@/lib/skills/built-in/types"
import type { AvatarSource, PlatformAvatarTarget } from "./platform-avatar"
import type { StatusView } from "./commands/render"
import type { ScheduledTask } from "@/types/scheduler"
import type { ApprovalCardState } from "./hitl/approval-card-state"
import type { PrincipalResolution, ResolvePrincipalInput } from "./principal/resolve"
import { CONNECTOR_VENDORS } from "./adapters/_vendors"

/** Whether a person has authorized an adapter to use their own account. */
export type DelegatedCredentialState =
  { status: "authorized"; epoch: string } | { status: "needs-authorization" }

/** One person's own authorization on an adapter, as the settings list shows it. */
export interface DelegatedAuthorization {
  person: PrincipalRefV1
  /** The platform's display name for the person, when it gave one. */
  name?: string
  /** Wall-clock ms the authorization was granted. */
  authorizedAt?: number
}

/**
 * Per-person authorizations on one adapter (ADR-0243, the delegated
 * lane): a run uses its acting person's own credential, and each person
 * authorizes and revokes only their own.
 */
export interface DelegatedCredentials {
  /** Whether `person` has authorized `row`. */
  stateFor(row: AdapterInstanceRow, person: PrincipalRefV1): Promise<DelegatedCredentialState>
  /**
   * Start an authorization only `person` can complete; the link to deliver
   * to them privately. Throws a short reason when no link can be issued.
   */
  beginAuthorization(row: AdapterInstanceRow, person: PrincipalRefV1): Promise<string>
  /** Everyone who authorized `row`. */
  list(row: AdapterInstanceRow): Promise<DelegatedAuthorization[]>
  /** Forget `person`'s authorization; their next request refuses. */
  revoke(row: AdapterInstanceRow, person: PrincipalRefV1): Promise<void>
}

/** Something a contribution started that the runtime stops on teardown. */
export interface ConnectorVendorService {
  dispose(): void
}

/** What the avatar resolver hands a vendor's avatar lookup. */
export interface ConnectorVendorAvatarContext {
  target: PlatformAvatarTarget
  adapter: AdapterInstanceRow
  /** False once the database or the adapter's credentials changed under the lookup. */
  active(): boolean
  /** The framework's URL screen: only a public HTTPS URL on the vendor's hosts passes. */
  publicUrl(value: unknown, providerResponse?: boolean): string | undefined
}

/** What the agent-run reply hands a vendor that draws the final answer itself. */
export interface ConnectorVendorFinalReplyContext {
  /** The row of the adapter that sends the answer (a respond-via sibling, or the receiver). */
  presentationAdapter?: AdapterInstanceRow
  /** The row of the adapter that received the message. */
  receivingAdapter: AdapterInstanceRow
  runId: string
  status: "done" | "interrupted" | "error"
  /** The asker's message, when the answer must quote it (native reply-quoting is off). */
  quote?: string
  elapsedMs: number
  privateChat: boolean
  /** The asker's platform user id. */
  initiator: string
  /** Outbound conversation key, used to anchor optional recovery callback bindings. */
  conversationKey?: string
  locale?: string
  /** Recovered text to show when the run produced no answer segment. */
  fallbackAnswer?: string
}

/** What the bus hands a vendor's inbound principal resolution. */
export interface ConnectorVendorInboundPrincipalInput {
  event: NormalizedInboundEvent
  adapterRow: AdapterInstanceRow
  /** The running adapter's transports: whether identity evidence in the envelope is believable. */
  transportModes?: readonly TransportMode[]
  activeAccountId: string
}

/** One vendor-specific operation accepted by `adapter_instance_mutate`. */
export interface ConnectorVendorInstanceOperation {
  readonly name: string
  /**
   * Extra strict-object fields accepted alongside `operation`, `operationId`,
   * and `id`. Built with the caller's `zod` so `contribution.ts` keeps no eager
   * `zod` import.
   */
  extraShape?(zod: typeof z): Record<string, z.ZodTypeAny>
}

/** Validated input passed to a vendor's `adapter_instance_mutate` operation handler. */
export type ConnectorVendorInstanceMutationInput = {
  operation: string
  operationId: string
  id: string
} & Record<string, unknown>

/** What a vendor contributes to host-side `adapter_instance_mutate` handling. */
export interface ConnectorVendorInstanceTransfer {
  /** Extra operations accepted by `adapter_instance_mutate` for this vendor. */
  readonly operations?: readonly ConnectorVendorInstanceOperation[]
  /** Execute one of the declared operations after ownership and platform checks pass. */
  handleOperation?(
    input: ConnectorVendorInstanceMutationInput,
    existing: AdapterInstanceRow
  ): Promise<unknown>
  /**
   * Best-effort post-configure hook run on the Host after `configure`
   * commits a patch to an instance of this vendor's platform.
   */
  afterConfigure?(context: {
    previous: AdapterInstanceRow
    updated: AdapterInstanceRow
    patch: AdapterInstancePatch
  }): Promise<void>
}

/** A person as a platform names them. */
export type ConnectorPlatformPrincipal = Extract<PrincipalRefV1, { kind: "platform" }>

/** What the personal-delivery routing hands a vendor that narrows a delivery to one person. */
export interface ConnectorVendorPersonalNarrowInput {
  /** The live adapter the delivery goes out through. */
  adapter: PlatformAdapter
  /** The conversation the delivery was addressed to, and its parsed key. */
  conversationKey: string
  conversation: ParsedConversationKey
  /** The person to reach, as this adapter names them. */
  person: ConnectorPlatformPrincipal
  /** The content to send, unchanged. */
  segments: OutboundRequest["segments"]
  /** The request's metadata, already stripped of reply, edit, thread and placement routing. */
  metadata: OutboundRequest["metadata"]
}

/** A delivery narrowed to one person: where it goes, and the fresh request that goes there. */
export interface ConnectorPersonalNarrowing {
  conversationKey: string
  request: OutboundRequest
}

/** What the disclosure card hands a vendor that drew the private request itself. */
export interface ConnectorVendorPrivateSurfaceInput {
  adapterId: string
  conversationKey: string
  surfaceId: string
  surface: A2UISegmentContent
  /** The private request, a copy the vendor may change in place. */
  request: OutboundRequest
}

/**
 * How a vendor's live adapters reach one person privately (ADR-0243,
 * `personal-delivery.ts`). A vendor without it proves no audience: every
 * delivery on its adapters counts as reaching an unknown audience.
 */
export interface ConnectorVendorPersonalDelivery {
  /**
   * Accept the audience the adapter resolved for a conversation, or answer
   * `unknown` when the vendor cannot vouch for it. As resolved when absent.
   */
  acceptAudience?(audience: SinkAudienceV1): Promise<SinkAudienceV1>
  /** The audience a request this vendor already narrowed reaches, read from the request. */
  requestAudience?(adapterId: string, request: OutboundRequest): SinkAudienceV1 | undefined
  /** A private copy for the person inside the group conversation itself. */
  narrowInConversation?(
    input: ConnectorVendorPersonalNarrowInput
  ): Promise<ConnectorPersonalNarrowing | undefined>
  /**
   * A direct conversation with the person. Asked only for the marked person
   * themself or a Host-verified owner.
   */
  narrowToDirect?(
    input: ConnectorVendorPersonalNarrowInput
  ): Promise<ConnectorPersonalNarrowing | undefined>
  /**
   * Add a surface's actions to a private request this vendor drew itself.
   * `false` when it drew none, so the framework adds the surface as a segment.
   */
  appendPrivateSurface?(input: ConnectorVendorPrivateSurfaceInput): Promise<boolean>
}

/** A conversation of another app the platform reports as the same group. */
export interface ConnectorGroupLinkCandidate {
  conversationKey: string
  adapterId: string
  /** The group's id in that app. */
  groupOpenId: string
  /** The cross-app group id both conversations observed. */
  unionGroupOpenId: string
  alreadyLinked: boolean
}

/**
 * Operator-confirmed links between this platform's app-scoped group
 * conversations that it reports as one group. Routing, quotas, overrides and
 * permissions stay per app; a link only correlates them.
 */
export interface ConnectorVendorGroupLinks {
  /** Confirmed links, or only those involving `conversationKey`. */
  list(conversationKey?: string): Promise<QQGroupLinkRecord[]>
  /** Other apps' conversations that observed the same cross-app group id. Read-only. */
  candidates(conversationKey: string): Promise<ConnectorGroupLinkCandidate[]>
  /** Confirm a link an operator approved; throws when the observations disagree. */
  confirm(input: {
    primaryConversationKey: string
    linkedConversationKey: string
    unionGroupOpenId: string
    confirmedBy: string
  }): Promise<QQGroupLinkRecord>
  /** Remove a confirmed link; `true` when one existed. */
  unlink(conversationKeyA: string, conversationKeyB: string): Promise<boolean>
}

export interface ConnectorVendorContribution {
  /** The `PlatformKind` this contribution serves. */
  readonly platform: string
  /** Static channel capabilities, read without building an adapter. */
  readonly capabilities?: readonly Capability[]
  /** The adapter reports delivered parts and skips those checkpoints on retry. */
  readonly resumesMultipart?: boolean
  /**
   * How long the platform remembers a message's idempotency key, for a vendor
   * whose adapter declares `remote_idempotent`. Sent again later, the message
   * may arrive twice. No limit when absent.
   */
  readonly dedupeWindowMs?: number
  /** Build the live adapter for a persisted row. */
  buildAdapter?(row: AdapterInstanceRow): Promise<PlatformAdapter>
  /** Load the probe that confirms an adapter's own identity at start and on demand. */
  loadIdentityProbe?(): Promise<(adapterId: string, options: object) => Promise<unknown>>
  /** Complete an OAuth code exchange the deep-link router validated. */
  completeOAuth?(code: string, state: string): Promise<void>
  /**
   * Best-effort remote resource teardown run before keyring credentials are
   * purged during adapter instance deletion (IM09, ADR-0250 §14).
   */
  teardownRemoteResources?(adapterId: string): Promise<void>
  /** Host-side `adapter_instance_mutate` extensions and post-configure hooks. */
  readonly instanceTransfer?: ConnectorVendorInstanceTransfer
  /** A transport that waits for upstream pushes and needs a liveness ping when idle. */
  readonly passiveTransport?: {
    applies(row: AdapterInstanceRow): boolean
    ping(row: AdapterInstanceRow): Promise<boolean>
    /** Heartbeat reason recorded when the ping fails. */
    readonly failureReason: string
  }
  /** Avatar hosts the URL screen accepts, and the lookup for this vendor's actors. */
  readonly avatar?: {
    readonly hosts: readonly string[]
    resolve(context: ConnectorVendorAvatarContext): Promise<AvatarSource | undefined>
  }
  /** Long-lived services the connector runtime starts once and disposes on teardown. */
  startRuntimeServices?(): ConnectorVendorService[]
  /** How this platform's conversations read to the control commands (`commands/dispatch.ts`). */
  readonly conversations?: {
    /** Private beyond `channel.kind`, for example a topic inside a direct chat. */
    isPrivate?(event: NormalizedInboundEvent): boolean
    /** Whether the conversation's sessions are listed per chat rather than per conversation key. */
    chatScopedSessions?(event: NormalizedInboundEvent): boolean
    /** Whether `/agent verify` may run its unmentioned-delivery probe here. */
    deliveryProbe?(event: NormalizedInboundEvent): boolean
  }
  /** Native drawings of control-command replies; plain text when absent. */
  readonly commands?: {
    renderReply?(
      command: string,
      text: string,
      outcome: "applied" | "denied" | "unknown"
    ): Promise<MessageSegment>
    renderStatus?(view: StatusView): Promise<MessageSegment>
    renderTasks?(
      tasks: readonly ScheduledTask[],
      quota: number,
      conversationKey?: string,
      options?: {
        filter?: "all" | "active" | "error" | "paused"
        step?: number
        assertCurrent?: () => void
      }
    ): Promise<MessageSegment>
    renderScheduleCreated?(
      task: ScheduledTask,
      usedCount: number,
      quota: number,
      conversationKey?: string,
      options?: { assertCurrent?: () => void }
    ): Promise<MessageSegment>
  }
  /**
   * The closed form of an approval or question card. Platforms without it
   * keep the card as sent (`hitl/approval-card-state.ts`).
   */
  closedApprovalSegment?(
    state: ApprovalCardState,
    detail?: string,
    meta?: { actorName?: string; closedAtMs?: number }
  ): Promise<MessageSegment>
  /** The agent-run reply (`runtime.ts`). */
  readonly reply?: {
    /** The turn's locale from the asker's message and the app language. */
    turnLocale?(text: string, language: string | undefined): Promise<string>
    /** Whether the run's presentation title is the message's first line. */
    readonly titleFromMessage?: boolean
    /**
     * The final answer as outbound groups, one message each. A group holding
     * a card is marked `resultCard` for the `onConnectorOutbound` hook.
     * Undefined keeps the default single message.
     */
    finalGroups?(
      segments: MessageSegment[],
      context: ConnectorVendorFinalReplyContext
    ): Promise<MessageSegment[][] | undefined>
    /**
     * Draw an IM failure reply (`replyImFailure` in `runtime.ts`) as a native
     * error card with platform-aligned recovery controls. Undefined falls back
     * to plain text.
     */
    failureCard?(context: {
      adapterId: string
      conversationKey: string
      initiator: string
      privateChat: boolean
      title: string
      body: string
      quote?: string
      runId?: string
      locale?: string
    }): Promise<MessageSegment | undefined>
    /**
     * Compact in-place replacement card rendered after a failed result card's
     * Retry button is accepted.
     */
    retriedCard?(locale?: string): Promise<MessageSegment>
  }
  /**
   * A principal registry that gates who may start a turn or click a card
   * (`principal/resolve.ts`). Without one every sender is `legacy`.
   */
  readonly principals?: {
    resolve(input: ResolvePrincipalInput): Promise<PrincipalResolution>
    /** The bus's inbound resolution, which may heal what the first event can before failing closed. */
    resolveInbound(input: ConnectorVendorInboundPrincipalInput): Promise<PrincipalResolution>
    /** Park and answer an inbound event whose sender did not resolve. */
    handleUnresolved(
      event: NormalizedInboundEvent,
      adapterRow: AdapterInstanceRow,
      resolution: Exclude<PrincipalResolution, { status: "legacy" | "resolved" }>,
      inboundJobId: string
    ): Promise<void>
  }
  /**
   * The account an adapter is connected as: the Host owner's platform
   * identity, which a requester must match to count as the owner. Without it
   * no requester on this platform is the owner.
   */
  ownerPrincipal?(row: AdapterInstanceRow): { remoteUserId: string; unionId?: string } | null
  /**
   * Per-person authorizations for the delegated lane. Without it the
   * platform has none, so only the local person gets personal access.
   */
  readonly delegatedCredentials?: DelegatedCredentials
  /**
   * What a sign-in, a sign-out and a profile takeover do to this vendor's
   * principals (`ports/identity-principal-links.ts`).
   */
  readonly principalLinks?: IdentityPrincipalLinks
  /**
   * The built-in skill families this vendor's conversations serve (ADR-0026),
   * which the connectors contribute to the skill tier (`../builtin-skills.ts`).
   * `load` imports the files that register them and hands over the gate for
   * skills that need something outside the host.
   */
  readonly builtInSkills?: {
    readonly families: readonly string[]
    load(): Promise<{ availability?: BuiltInSkillAvailability }>
    /** Verify the vendor's skill credentials for unattended delegation (`delegation-readiness.ts`). */
    checkCredentials?(row: AdapterInstanceRow): Promise<{
      status: "ready" | "missing" | "reauth_required" | "disabled"
      reason:
        | "vendor_auth_ready"
        | "vendor_auth_missing_credentials"
        | "vendor_auth_user_reauth"
        | "vendor_auth_disabled"
        | "vendor_auth_unconfigured"
    }>
  }
  /** How this vendor's adapters reach one person privately (`personal-delivery.ts`). */
  readonly personalDelivery?: ConnectorVendorPersonalDelivery
  /** How this platform's stored room rosters age (`room-roster.ts`). */
  readonly roomRoster?: {
    /**
     * The roster revision this platform's reads became right at: a roster
     * stored with an older one is read again, whatever its age.
     */
    readonly staleBefore: number
    /** How a roster older than `staleBefore` shows until it is read again; as stored when absent. */
    legacyDisplay?(roster: ConversationRoomRoster): ConversationRoomRoster
  }
  /** Cross-app links between this platform's group conversations (`group-links.ts`). */
  readonly groupLinks?: ConnectorVendorGroupLinks
  /** Run cards for the generic presentation runner (`run-presentation/runner.ts`). */
  readonly runPresentation?: {
    /** The terminal milestone; marked `resultCard` for `onConnectorOutbound`. */
    milestone(
      snapshot: RunProjectionSnapshot,
      context: { adapter?: AdapterInstanceRow; timeline: string }
    ): Promise<MessageSegment>
    /** The progress card the fallback path sends or edits. */
    fallback(snapshot: RunProjectionSnapshot, adapter?: AdapterInstanceRow): Promise<MessageSegment>
  }
}

/** Every contributed vendor, in catalog order. */
export function connectorVendors(): readonly ConnectorVendorContribution[] {
  return CONNECTOR_VENDORS
}

/** The contribution for one platform, or undefined when its vendor contributes none. */
export function connectorVendor(platform: string): ConnectorVendorContribution | undefined {
  return CONNECTOR_VENDORS.find((vendor) => vendor.platform === platform)
}
