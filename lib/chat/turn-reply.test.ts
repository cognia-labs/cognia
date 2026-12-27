import type { SDKMessage, SDKResultMessage } from "@cognia/agent-config-types"
import type { UIMessage } from "ai"

import { turnReplyOf, unansweredTurnUsageId, writesTurnReply } from "./turn-reply"

const message = (id: string, role: UIMessage["role"], metadata?: unknown): UIMessage => ({
  id,
  role,
  parts: [{ type: "text", text: id }],
  ...(metadata ? { metadata } : {}),
})
const event = (type: string, extra: Record<string, unknown> = {}) =>
  ({ type, parent_tool_use_id: null, ...extra }) as unknown as SDKMessage

describe("writesTurnReply", () => {
  const before = [message("q", "user"), message("a", "assistant")]

  it("sees a new assistant message and a change to the current one", () => {
    expect(
      writesTurnReply(event("assistant"), before, [...before, message("b", "assistant")])
    ).toBe(true)
    expect(
      writesTurnReply(event("stream_event"), before, [before[0], message("a", "assistant")])
    ).toBe(true)
  })

  it("ignores a subagent's frames, tool results, notices and events that change nothing", () => {
    const changed = [before[0], message("a", "assistant")]
    expect(
      writesTurnReply(event("assistant", { parent_tool_use_id: "task" }), before, changed)
    ).toBe(false)
    expect(writesTurnReply(event("user"), before, changed)).toBe(false)
    expect(writesTurnReply(event("system"), before, changed)).toBe(false)
    expect(writesTurnReply(event("assistant"), before, before)).toBe(false)
  })
})

describe("turnReplyOf", () => {
  const history = [message("q1", "user"), message("a1", "assistant"), message("q2", "user")]

  it("has no reply for a turn that failed before it wrote one", () => {
    expect(turnReplyOf(history, { wrote: false, finished: false })).toBeUndefined()
    expect(turnReplyOf(history, { wrote: false, finished: true })).toBeUndefined()
    // A continuation has no question of its own to tell the turns apart.
    expect(turnReplyOf(history.slice(0, 2), { wrote: false, finished: false })).toBeUndefined()
  })

  it("takes what the turn wrote, also when a steer was delivered after it", () => {
    expect(turnReplyOf(history, { wrote: true, finished: false })?.id).toBe("a1")
  })

  it("lets a listener that joined late find the reply of a finished turn", () => {
    expect(turnReplyOf(history.slice(0, 2), { wrote: false, finished: true })?.id).toBe("a1")
    expect(
      turnReplyOf(
        [
          ...history.slice(0, 2),
          message("q2", "user", { steer: { entryId: "s", state: "queued" } }),
        ],
        { wrote: false, finished: true }
      )?.id
    ).toBe("a1")
  })
})

describe("unansweredTurnUsageId", () => {
  it("prefers the result's own id", () => {
    expect(unansweredTurnUsageId({ uuid: "r" } as unknown as SDKResultMessage, "t")).toBe("r")
    expect(unansweredTurnUsageId({} as SDKResultMessage, "t")).toBe("t:0")
    expect(unansweredTurnUsageId({} as SDKResultMessage, "t", 1)).toBe("t:1")
    expect(unansweredTurnUsageId({} as SDKResultMessage, undefined)).toBeUndefined()
  })
})
