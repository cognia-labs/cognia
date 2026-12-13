// The connectors' `personal-delivery` provider
// (`types/modules/ports/personal-delivery.ts`, ADR-0243): the live adapters
// prove a delivery's audience, and the connector boundary decides and narrows
// personal content. The disclosure card and the authorization link load on
// first use, as their callers loaded them before the port existed.

import type { PersonalDeliveryPort } from "@/types/modules/ports/personal-delivery"
import { checkConnectorPersonalSink, resolveConnectorSinkAudience } from "../personal-delivery"

export const port: PersonalDeliveryPort = {
  resolveAudience: (adapterId, conversationKey, recipients) =>
    resolveConnectorSinkAudience(adapterId, conversationKey, recipients),

  checkSink: (context, adapterId, conversationKey, payload, options) =>
    checkConnectorPersonalSink(context, adapterId, conversationKey, payload, options),

  offerToolDisclosure: async (context, toolName, input, requestId) => {
    const { offerPersonalToolDisclosure } = await import("../personal-disclosure")
    return offerPersonalToolDisclosure(context, toolName, input, requestId)
  },

  offerAuthorization: async (input) => {
    const { offerDelegatedAuthorization } = await import("../delegated-authorization")
    return offerDelegatedAuthorization(input)
  },
}
