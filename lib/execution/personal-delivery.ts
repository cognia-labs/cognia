/**
 * The kernel's one reader of the `personal-delivery` port
 * (`types/modules/ports/personal-delivery.ts`, ADR-0243, ADR-0250 §14).
 *
 * The outbound policy, the Notification Center, the scheduler and the auth
 * providers ask here who a connector delivery reaches and whether personal
 * content may go there, and never import the connectors. When no module
 * provides the port, no adapter is running: the audience is unknown and the
 * decision is the one an adapter that is not running gets, so personal
 * content is withheld rather than released.
 */

import { loadPort } from "@/lib/modules/ports"
import type { OutboundTarget } from "@/lib/policy/action-review/outbound-targets"
import type {
  ConnectorPersonalSinkOptions,
  DelegatedAuthorizationOffer,
} from "@/types/modules/ports/personal-delivery"
import type { PrincipalRefV1 } from "@cognia/plugin-contract/types/execution/acting-identity"
import type { SinkAudienceV1 } from "@cognia/plugin-contract/types/execution/personal-sink"
import {
  checkPersonalSink,
  type HostPersonalSinkDecision,
  type PersonalSinkContext,
} from "./personal-sink"

/** Media a URL or a path names can change before upload, so no receipt hashes it. */
const OPAQUE_MEDIA = new Set(["file", "image", "video", "audio", "voice"])

/** What an adapter that is not running proves about its audience: nothing. */
function unprovenAudience(adapterId: string): SinkAudienceV1 {
  return { kind: "unknown", label: `connector:${adapterId}` }
}

/** The audience a delivery on `adapterId` reaches, as the connectors prove it. */
export async function resolveConnectorSinkAudience(
  adapterId: string,
  conversationKey?: string,
  recipients?: readonly OutboundTarget[]
): Promise<SinkAudienceV1> {
  const port = await loadPort("personal-delivery")
  return port
    ? port.resolveAudience(adapterId, conversationKey, recipients)
    : unprovenAudience(adapterId)
}

/** The Host personal-sink decision for one connector delivery. */
export async function checkConnectorPersonalSink(
  context: PersonalSinkContext,
  adapterId: string,
  conversationKey: string | undefined,
  payload: unknown,
  options: ConnectorPersonalSinkOptions = {}
): Promise<HostPersonalSinkDecision> {
  const port = await loadPort("personal-delivery")
  if (port) return port.checkSink(context, adapterId, conversationKey, payload, options)
  const opaqueMedia = options.request?.segments?.some((segment) => OPAQUE_MEDIA.has(segment.type))
  return checkPersonalSink(
    context,
    unprovenAudience(adapterId),
    opaqueMedia ? undefined : payload,
    {
      adapterId,
      conversationKey,
      ...(options.recipients ? { recipients: options.recipients } : {}),
    },
    { canNarrow: options.canNarrow }
  )
}

/**
 * Offer a withheld literal connector send to its marked person privately.
 * `false` when no offer went out, which leaves the tool call withheld.
 */
export async function offerPersonalToolDisclosure(
  context: PersonalSinkContext,
  toolName: string,
  input: unknown,
  requestId: string
): Promise<boolean> {
  const port = await loadPort("personal-delivery")
  return port ? port.offerToolDisclosure(context, toolName, input, requestId) : false
}

/** Hand a requester their own authorization link as a delivery of their turn. */
export async function offerDelegatedAuthorization(input: {
  adapterId: string
  conversationKey: string
  executionRunId: string
  person: PrincipalRefV1
}): Promise<DelegatedAuthorizationOffer> {
  const port = await loadPort("personal-delivery")
  return port ? port.offerAuthorization(input) : "unsupported"
}
