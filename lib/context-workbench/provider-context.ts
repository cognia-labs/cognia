import type { UIMessage } from "ai"
import { attachResourceContext } from "@/lib/ai/provider-payload"

export { attachResourceContext }

/** A rebuilding provider reads messages, not SendContent. Keep this copy provider-only. */
export function withWorkbenchMessageContext(
  messages: UIMessage[],
  resourceContext: string,
  header = "Current resource context"
): UIMessage[] {
  if (!resourceContext) return messages
  const lastUserIndex = messages.findLastIndex((message) => message.role === "user")
  return messages.map((message, index) =>
    index === lastUserIndex
      ? {
          ...message,
          parts: [
            { type: "text", text: attachResourceContext("", resourceContext, header) as string },
            ...message.parts,
          ],
        }
      : message
  )
}
