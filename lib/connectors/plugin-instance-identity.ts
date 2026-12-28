/**
 * Which connection a plugin's adapter is. The plugin supplies the behaviour of
 * a kind; the row the user configured is the instance. Two rows of one kind are
 * two connections even when the plugin gives both adapters the same id.
 */

import {
  buildConversationKey,
  parseConversationKey,
  type NormalizedInboundEvent,
} from "@cognia/plugin-contract/types/connectors/event"
import type {
  AdapterContext,
  PlatformAdapter,
} from "@cognia/plugin-contract/types/connectors/adapter"

/** The same message, received by the connection `id` rather than whatever the plugin named. */
function receivedBy(id: string, event: NormalizedInboundEvent): NormalizedInboundEvent {
  if (event.adapterId === id) return event
  let { conversationKey } = event
  try {
    const { platform, remoteChatId, threadId } = parseConversationKey(conversationKey)
    conversationKey = buildConversationKey(platform, id, remoteChatId, threadId)
  } catch {
    // Not a conversation key at all: the bus refuses the event and says so.
  }
  return {
    ...event,
    adapterId: id,
    conversationKey,
    conversationRef: { ...event.conversationRef, adapterId: id },
  }
}

/** `adapter`, answering to `id` and speaking for it. */
export function bindPluginAdapter(adapter: PlatformAdapter, id: string): PlatformAdapter {
  if (adapter.id === id) return adapter
  const start = (ctx: AdapterContext) =>
    adapter.start({ ...ctx, emit: (event) => ctx.emit(receivedBy(id, event)) })
  // Methods run on the plugin's own object, which may hold private fields.
  const bound = new Map<unknown, unknown>()
  return new Proxy(adapter, {
    get(target, property) {
      if (property === "id") return id
      if (property === "start") return start
      const value: unknown = Reflect.get(target, property, target)
      if (typeof value !== "function") return value
      if (!bound.has(value)) bound.set(value, value.bind(target))
      return bound.get(value)
    },
  })
}
