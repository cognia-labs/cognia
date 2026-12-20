// The `personal-delivery` capability port (ADR-0243, ADR-0250 §14): personal
// content at the connector boundary. Who a connector delivery would reach, as
// the live adapter proves it; the Host personal-sink decision for that
// delivery; a private disclosure offer for a withheld literal send; and a
// delegated authorization link handed to its own person.
//
// The connectors module provides it (`lib/connectors/ports/personal-delivery.ts`).
// The kernel reaches it only through `lib/execution/personal-delivery.ts`, so
// the outbound policy, the Notification Center, the scheduler and the auth
// providers do not import the connectors. With no provider no adapter runs:
// every audience is unknown, which the reader turns into the same fail-closed
// decisions an adapter that is not running gets.

import type { HostPersonalSinkDecision } from "@/lib/execution/personal-sink"
import type { OutboundTarget } from "@/lib/policy/action-review/outbound-targets"
import type { OutboundRequest } from "@cognia/plugin-contract/types/connectors/index"
import type { PrincipalRefV1 } from "@cognia/plugin-contract/types/execution/acting-identity"
import type {
  PersonalSinkContext,
  SinkAudienceV1,
} from "@cognia/plugin-contract/types/execution/personal-sink"

/** What else the sink check may use beyond the payload itself. */
export interface ConnectorPersonalSinkOptions {
  /** The named people the delivery is addressed to, instead of a conversation. */
  recipients?: readonly OutboundTarget[]
  /** The outbound request, when the payload is one (its media is never hashed). */
  request?: OutboundRequest
  /** Whether the caller can send a narrowed copy to the one marked person. */
  canNarrow?: boolean
}

/** What happened to a delegated authorization link. */
export type DelegatedAuthorizationOffer = "queued" | "already-offered" | "unsupported"

export interface PersonalDeliveryPort {
  /**
   * The audience a delivery on `adapterId` reaches: the named `recipients`,
   * else the conversation as the running adapter resolves it. `unknown` when
   * nothing proves it.
   */
  resolveAudience(
    adapterId: string,
    conversationKey?: string,
    recipients?: readonly OutboundTarget[]
  ): Promise<SinkAudienceV1>
  /** The Host personal-sink decision for one connector delivery. */
  checkSink(
    context: PersonalSinkContext,
    adapterId: string,
    conversationKey: string | undefined,
    payload: unknown,
    options?: ConnectorPersonalSinkOptions
  ): Promise<HostPersonalSinkDecision>
  /**
   * Offer a withheld literal connector send to its marked person privately,
   * with a card to share it. `true` when the offer went out (the tool call
   * stays withheld, awaiting the person); the withheld tool itself never runs.
   */
  offerToolDisclosure(
    context: PersonalSinkContext,
    toolName: string,
    input: unknown,
    requestId: string
  ): Promise<boolean>
  /**
   * Hand `person` a link to authorize the adapter with their own account, as
   * a delivery of the run `executionRunId` in `conversationKey`, so the
   * personal routing narrows it to them.
   */
  offerAuthorization(input: {
    adapterId: string
    conversationKey: string
    executionRunId: string
    person: PrincipalRefV1
  }): Promise<DelegatedAuthorizationOffer>
}

declare module "@/lib/modules/ports" {
  interface PortMap {
    "personal-delivery": PersonalDeliveryPort
  }
}
