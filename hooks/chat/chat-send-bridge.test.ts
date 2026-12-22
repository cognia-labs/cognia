import type { SendContent } from "@cognia/agent-config-types"
import {
  isChatTurnBusyError,
  registerChatRetryBridge,
  registerChatSendBridge,
  retryChatTurn,
  sendAutomatedChatMessage,
  sendChatMessage,
  submitAutomatedChatMessage,
  submitChatMessage,
  submitUnattendedChatTurn,
  __resetChatSendBridgeForTesting,
  type ChatSendOutcome,
} from "./chat-send-bridge"

describe("chat-send-bridge", () => {
  beforeEach(() => __resetChatSendBridgeForTesting())
  afterEach(() => __resetChatSendBridgeForTesting())

  it("delivers the text to the registered send with its target session", () => {
    const send = jest.fn()
    registerChatSendBridge(send)
    expect(sendChatMessage("s-1", "hello")).toBe(true)
    expect(send).toHaveBeenCalledWith("hello", "s-1")
  })

  it("marks an automation's message with its producer, and a person's with none", () => {
    const send = jest.fn()
    registerChatSendBridge(send)
    expect(sendAutomatedChatMessage("s-1", "nudge", "project-coordinator")).toBe(true)
    expect(send).toHaveBeenCalledWith("nudge", "s-1", "project-coordinator")
    expect(sendAutomatedChatMessage("s-1", "  ", "project-coordinator")).toBe(false)
    __resetChatSendBridgeForTesting()
    expect(sendAutomatedChatMessage("s-1", "nudge", "project-coordinator")).toBe(false)
  })

  it("returns false when no runtime is registered rather than pretending", () => {
    expect(sendChatMessage("s-1", "hello")).toBe(false)
  })

  it("rejects empty text and empty session ids without calling send", () => {
    const send = jest.fn()
    registerChatSendBridge(send)
    expect(sendChatMessage("", "hello")).toBe(false)
    expect(sendChatMessage("s-1", "   ")).toBe(false)
    expect(send).not.toHaveBeenCalled()
  })

  it("stops delivering after the hook unregisters", () => {
    const send = jest.fn()
    const unregister = registerChatSendBridge(send)
    unregister()
    expect(sendChatMessage("s-1", "hello")).toBe(false)
  })

  it("a later registration replaces the earlier one", () => {
    const first = jest.fn()
    const second = jest.fn()
    registerChatSendBridge(first)
    registerChatSendBridge(second)
    sendChatMessage("s-1", "hi")
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledWith("hi", "s-1")
  })
})

describe("submitAutomatedChatMessage", () => {
  beforeEach(() => __resetChatSendBridgeForTesting())
  afterEach(() => __resetChatSendBridgeForTesting())

  it("settles true at admission, without waiting for the send (and its turn) to end", async () => {
    let accept!: () => void
    const send = jest.fn(
      (_content: SendContent, _sessionId: string, _producer, onInputAccepted) => {
        accept = onInputAccepted!
        // A lane whose promise settles only when the turn ends.
        return new Promise<ChatSendOutcome>(() => undefined)
      }
    )
    registerChatSendBridge(send)
    const admission = submitAutomatedChatMessage("s-1", "brief", "project-coordinator")
    expect(send).toHaveBeenCalledWith("brief", "s-1", "project-coordinator", expect.any(Function))
    accept()
    await expect(admission).resolves.toBe(true)
  })

  it("settles false for a send refused before the transcript, a rejection or a throw", async () => {
    registerChatSendBridge(jest.fn(async () => "refused" as const))
    await expect(submitAutomatedChatMessage("s-1", "brief", "project-coordinator")).resolves.toBe(
      false
    )
    registerChatSendBridge(jest.fn(async () => Promise.reject(new Error("session_turn_busy"))))
    await expect(submitAutomatedChatMessage("s-1", "brief", "project-coordinator")).resolves.toBe(
      false
    )
    registerChatSendBridge(
      jest.fn(() => {
        throw new Error("unmounted")
      })
    )
    await expect(submitAutomatedChatMessage("s-1", "brief", "project-coordinator")).resolves.toBe(
      false
    )
  })

  it("keeps an acceptance that came first when the send later reports failure", async () => {
    registerChatSendBridge(
      jest.fn(async (_content: SendContent, _sessionId: string, _producer, onInputAccepted) => {
        onInputAccepted?.()
        return "refused" as const
      })
    )
    await expect(submitAutomatedChatMessage("s-1", "brief", "project-coordinator")).resolves.toBe(
      true
    )
  })

  it("returns null with no runtime or unusable input, without calling send", () => {
    expect(submitAutomatedChatMessage("s-1", "brief", "project-coordinator")).toBeNull()
    const send = jest.fn()
    registerChatSendBridge(send)
    expect(submitAutomatedChatMessage("", "brief", "project-coordinator")).toBeNull()
    expect(submitAutomatedChatMessage("s-1", "  ", "project-coordinator")).toBeNull()
    expect(send).not.toHaveBeenCalled()
  })
})

describe("submitChatMessage", () => {
  beforeEach(() => __resetChatSendBridgeForTesting())
  afterEach(() => __resetChatSendBridgeForTesting())

  it("sends as the person and settles accepted at admission, not at the turn's end", async () => {
    let accept!: () => void
    const send = jest.fn(
      (_content: SendContent, _sessionId: string, _producer, onInputAccepted) => {
        accept = onInputAccepted!
        return new Promise<ChatSendOutcome>(() => undefined)
      }
    )
    registerChatSendBridge(send)
    const outcome = submitChatMessage("s-1", "hello")
    expect(send).toHaveBeenCalledWith("hello", "s-1", undefined, expect.any(Function))
    accept()
    await expect(outcome).resolves.toBe("accepted")
  })

  it("reports busy and refused as the send settled them", async () => {
    registerChatSendBridge(jest.fn(async () => "busy" as const))
    await expect(submitChatMessage("s-1", "hello")).resolves.toBe("busy")
    registerChatSendBridge(jest.fn(async () => "refused" as const))
    await expect(submitChatMessage("s-1", "hello")).resolves.toBe("refused")
    registerChatSendBridge(
      jest.fn(() => {
        throw new Error("unmounted")
      })
    )
    await expect(submitChatMessage("s-1", "hello")).resolves.toBe("refused")
  })

  it("is unavailable with no runtime, and refuses unusable input without sending", async () => {
    await expect(submitChatMessage("s-1", "hello")).resolves.toBe("unavailable")
    const send = jest.fn()
    registerChatSendBridge(send)
    await expect(submitChatMessage("", "hello")).resolves.toBe("refused")
    await expect(submitChatMessage("s-1", "  ")).resolves.toBe("refused")
    expect(send).not.toHaveBeenCalled()
  })

  it("hands structured content over with its manifest, and refuses an empty one", async () => {
    const send = jest.fn(async () => "accepted" as const)
    registerChatSendBridge(send)
    const content: SendContent = [{ type: "text", text: "from a file" }]
    const manifest = [{ filename: "a.txt", mediaType: "text/plain", kind: "document" as const }]
    await expect(submitChatMessage("s-1", content, manifest)).resolves.toBe("accepted")
    expect(send).toHaveBeenCalledWith(content, "s-1", undefined, expect.any(Function), manifest)
    await expect(submitChatMessage("s-1", [])).resolves.toBe("refused")
    expect(send).toHaveBeenCalledTimes(1)
  })
})

describe("isChatTurnBusyError", () => {
  it("recognises only the turn lock's busy rejection", () => {
    expect(isChatTurnBusyError(new Error("session_turn_busy"))).toBe(true)
    expect(isChatTurnBusyError(new Error("other"))).toBe(false)
    expect(isChatTurnBusyError("session_turn_busy")).toBe(false)
  })
})

describe("chat retry bridge", () => {
  beforeEach(() => __resetChatSendBridgeForTesting())

  it("re-runs the named session's turn through the registered retry", () => {
    const retry = jest.fn()
    registerChatRetryBridge(retry)
    expect(retryChatTurn("s-1")).toBe(true)
    expect(retry).toHaveBeenCalledWith("s-1")
  })

  it("returns false with no runtime, an empty id, or after unregistering", () => {
    expect(retryChatTurn("s-1")).toBe(false)
    const retry = jest.fn()
    const unregister = registerChatRetryBridge(retry)
    expect(retryChatTurn("")).toBe(false)
    unregister()
    expect(retryChatTurn("s-1")).toBe(false)
    expect(retry).not.toHaveBeenCalled()
  })
})

describe("submitUnattendedChatTurn", () => {
  beforeEach(() => __resetChatSendBridgeForTesting())
  afterEach(() => __resetChatSendBridgeForTesting())
  const turn = { legKind: "pet", capabilityGrants: [], metadata: { petPush: {} } } as const

  it("starts the turn as the automation's own and settles once it is taken", async () => {
    const send = jest.fn((_content, _id, _producer, onInputAccepted, _manifest, _turn) => {
      onInputAccepted?.()
      return new Promise<ChatSendOutcome>(() => {})
    })
    registerChatSendBridge(send)
    await expect(submitUnattendedChatTurn("s-1", "hi", "pet", turn)).resolves.toBe("accepted")
    expect(send).toHaveBeenCalledWith("hi", "s-1", "pet", expect.any(Function), undefined, turn)
  })

  it("says when the conversation is busy, refuses, or nothing can run it", async () => {
    await expect(submitUnattendedChatTurn("s-1", "hi", "pet", turn)).resolves.toBe("unavailable")
    registerChatSendBridge(jest.fn(async () => "busy" as const))
    await expect(submitUnattendedChatTurn("s-1", "hi", "pet", turn)).resolves.toBe("busy")
    await expect(submitUnattendedChatTurn("s-1", " ", "pet", turn)).resolves.toBe("refused")
    registerChatSendBridge(
      jest.fn(() => {
        throw new Error("unmounted")
      })
    )
    await expect(submitUnattendedChatTurn("s-1", "hi", "pet", turn)).resolves.toBe("refused")
  })
})
