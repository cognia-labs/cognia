import type { OutboundResult } from "@cognia/plugin-contract/types/connectors/outbound"

/**
 * What a send reports about the messages it became, in the order they were
 * sent. The last one stands for the whole; every one is reported when there are
 * several.
 */
export function sentMessages(
  ids: readonly string[]
): Pick<OutboundResult, "platformMessageId" | "platformMessageIds"> {
  return {
    ...(ids.length ? { platformMessageId: ids.at(-1) } : {}),
    ...(ids.length > 1 ? { platformMessageIds: [...ids] } : {}),
  }
}
