/**
 * @jest-environment jsdom
 */

import { act, renderHook, waitFor } from "@testing-library/react"

import { __resetAnsweredAsksForTests, useRemoteSessionStream } from "./use-remote-session-stream"
import { toast } from "sonner"
import type { ClaudeEvent, PendingApproval } from "@cognia/agent-config-types"
import { ATTACH_LEASE_RENEW_INTERVAL_MS } from "@/lib/companion/device-presence-registry"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

jest.mock("sonner", () => ({
  toast: { error: jest.fn(), warning: jest.fn(), info: jest.fn(), success: jest.fn() },
}))

const runSyncDownMock = jest.fn().mockResolvedValue([])
jest.mock("@/lib/sync/companion-sync", () => ({
  runSyncDown: (...a: unknown[]) => runSyncDownMock(...a),
}))

const toastError = toast.error as jest.Mock
const toastWarning = toast.warning as jest.Mock

// ── transport mock: capture the claude://message handler + record calls ──
let streamHandler: ((evt: ClaudeEvent) => void) | null = null
const callMock = jest.fn().mockResolvedValue(undefined)
const unsubMock = jest.fn()
// The event plane, as `CompanionTransport` reports it. Off by default: a
// desktop's own transport has none.
let mockPlanes: { events: string } | null = null
const planeHandlers = new Set<(health: { events: string }) => void>()
jest.mock("@/lib/tauri", () => ({
  transport: {
    get getPlaneHealth() {
      return mockPlanes ? () => mockPlanes : undefined
    },
    get onPlaneHealthChange() {
      if (!mockPlanes) return undefined
      return (handler: (health: { events: string }) => void) => {
        planeHandlers.add(handler)
        handler(mockPlanes!)
        return () => planeHandlers.delete(handler)
      }
    },
    call: (name: string, args?: unknown) => callMock(name, args),
    subscribe: (event: string, handler: (evt: ClaudeEvent) => void) => {
      if (event === "claude://message") streamHandler = handler
      return unsubMock
    },
  },
}))

jest.mock("@/lib/tauri/transport-companion", () => ({
  loadCompanionConfig: () => ({ deviceId: "dev-mobile" }),
}))

const sendPromptMock = jest.fn().mockResolvedValue(undefined)
const interruptMock = jest.fn().mockResolvedValue(undefined)
const approveToolMock = jest.fn().mockResolvedValue(undefined)
const enqueueHostStateIntentMock = jest.fn().mockResolvedValue(null)
jest.mock("@/lib/ai/agent/execution/sidecar-client", () => ({
  rememberRemoteApprovalContext: jest.fn(),
  sendPrompt: (...a: unknown[]) => sendPromptMock(...a),
  interruptSession: (...a: unknown[]) => interruptMock(...a),
  approveTool: (...a: unknown[]) => approveToolMock(...a),
}))
import { rememberRemoteApprovalContext } from "@/lib/ai/agent/execution/sidecar-client"
const roomAnswerMock = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/chat/room/shell", () => ({ isCompanionShell: () => true }))
jest.mock("@/lib/chat/room/runner-host", () => ({
  getHostRoomRunner: () => ({ respondToApproval: roomAnswerMock }),
  getCompanionRoomProjector: () => ({ runner: { respondToApproval: roomAnswerMock } }),
}))
const withdrawUnsentMock = jest.fn().mockResolvedValue([])
jest.mock("@/lib/db/mobile-outbound-queue", () => ({
  enqueueHostStateIntentIfAvailable: (...args: unknown[]) => enqueueHostStateIntentMock(...args),
  withdrawUnsentHostStateMessages: (...args: unknown[]) => withdrawUnsentMock(...args),
}))
const restoreWithdrawnMock = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/chat/restore-withdrawn", () => ({
  restoreWithdrawnToComposer: (...args: unknown[]) => restoreWithdrawnMock(...args),
}))

const listMessagesMock = jest.fn().mockResolvedValue([])
jest.mock("@/lib/db/messages", () => ({
  listMessages: (...a: unknown[]) => listMessagesMock(...a),
}))

const getSessionMock = jest.fn(async (id: string) => ({ id, title: "remote" }))
jest.mock("@/lib/db/sessions", () => ({
  getSession: (id: string) => getSessionMock(id),
}))
const buildSendOptionsMock = jest.fn(async () => ({ model: "sonnet", cwd: "/repo" }))
jest.mock("@/hooks/chat/agent-chat-send-options", () => ({
  buildSendOptions: (...a: unknown[]) =>
    (buildSendOptionsMock as (...x: unknown[]) => unknown)(...a),
}))

let mockAdapterTurnComplete = true

// applySdkEvent — append a synthetic assistant message with a controllable
// completion marker so revision reconciliation can be tested independently.
jest.mock("@/lib/chat/sdk-message-adapter", () => ({
  applySdkEvent: (messages: unknown[]) => ({
    messages: [...messages, { id: "a1", role: "assistant", parts: [] }],
    turnComplete: mockAdapterTurnComplete,
    result: undefined,
  }),
}))

beforeEach(() => {
  streamHandler = null
  __resetAnsweredAsksForTests()
  mockPlanes = null
  planeHandlers.clear()
  roomAnswerMock.mockClear().mockResolvedValue(undefined)
  callMock.mockClear().mockResolvedValue(undefined)
  unsubMock.mockClear()
  sendPromptMock.mockClear().mockResolvedValue(undefined)
  interruptMock.mockClear().mockResolvedValue(undefined)
  approveToolMock.mockClear().mockResolvedValue(undefined)
  jest.mocked(rememberRemoteApprovalContext).mockClear()
  enqueueHostStateIntentMock.mockReset().mockResolvedValue(null)
  withdrawUnsentMock.mockReset().mockResolvedValue([])
  restoreWithdrawnMock.mockReset().mockResolvedValue(undefined)
  listMessagesMock.mockClear().mockResolvedValue([])
  runSyncDownMock.mockClear().mockResolvedValue([])
  toastError.mockClear()
  toastWarning.mockClear()
  mockAdapterTurnComplete = true
})

describe("useRemoteSessionStream", () => {
  it("does not hydrate or sync full history", async () => {
    renderHook(() => useRemoteSessionStream("sess-1"))

    await waitFor(() => expect(streamHandler).toBeTruthy())
    expect(listMessagesMock).not.toHaveBeenCalled()
    expect(runSyncDownMock).not.toHaveBeenCalled()
  })

  it("releases a completed live turn after the folded timeline adopts it", async () => {
    const { result } = renderHook(() => useRemoteSessionStream("sess-1"))
    await waitFor(() => expect(streamHandler).toBeTruthy())

    act(() => {
      streamHandler?.({
        type: "event",
        sessionId: "sess-1",
        event: { type: "assistant" },
      } as unknown as ClaudeEvent)
    })
    await waitFor(() => expect(result.current.messages).toHaveLength(1))

    act(() => result.current.reconcileTranscript())

    expect(result.current.messages).toEqual([])
  })

  it("keeps an active live turn during timeline reconciliation", async () => {
    mockAdapterTurnComplete = false
    const { result } = renderHook(() => useRemoteSessionStream("sess-1"))
    await waitFor(() => expect(streamHandler).toBeTruthy())

    act(() => {
      streamHandler?.({
        type: "event",
        sessionId: "sess-1",
        event: { type: "assistant" },
      } as unknown as ClaudeEvent)
    })
    await waitFor(() => expect(result.current.messages).toHaveLength(1))

    act(() => result.current.reconcileTranscript())

    expect(result.current.messages).toHaveLength(1)
  })

  it("attaches as a watcher on mount", async () => {
    const { result } = renderHook(() => useRemoteSessionStream("sess-1"))
    await waitFor(() => {
      expect(callMock).toHaveBeenCalledWith("session_attach", {
        sessionId: "sess-1",
        // Asks for control and lets the Host narrow it. No `deviceId`: the
        // Host binds the attachment to the authenticated caller, so sending
        // one only invited a device to attach under a borrowed id.
        mode: "control",
        // jsdom reports the document as visible.
        attention: "foreground",
      })
    })
    expect(result.current.messages).toEqual([])
    expect(result.current.canControl).toBe(true)
  })

  it("keeps control for decisions without enqueueing builtin turns into a Host agent", async () => {
    callMock.mockImplementation(async (name: string) =>
      name === "session_attach" ? { mode: "control", sourceHostAgent: true } : undefined
    )
    const { result } = renderHook(() => useRemoteSessionStream("sess-1"))
    await waitFor(() => expect(result.current.sourceHostAgent).toBe(true))
    expect(result.current.canControl).toBe(true)
    await expect(result.current.send("next")).rejects.toThrow()
    await expect(result.current.steer("next")).resolves.toBe(false)
    await expect(result.current.editResend("message", "next")).rejects.toThrow()
    expect(enqueueHostStateIntentMock).not.toHaveBeenCalled()
  })

  /**
   * The Host attaches a device with no live event stream as an observer: it
   * cannot receive the `permission_request` frame its approval would answer.
   * Showing a composer in that state offers a control the Host will refuse.
   */
  it("downgrades to observe-only when the host grants an observe attachment", async () => {
    callMock.mockImplementation(async (name: string) =>
      name === "session_attach"
        ? { mode: "observe", downgradeReason: "event-plane-not-ready" }
        : undefined
    )
    const { result } = renderHook(() => useRemoteSessionStream("sess-1"))
    await waitFor(() => expect(result.current.canControl).toBe(false))
    // The two refusals need different UI: a missing grant is permanent until
    // someone toggles it on the desktop, a stream that has not caught up clears
    // itself on reconnect.
    expect(result.current.attachDowngrade).toBe("event-plane-not-ready")
  })

  /**
   * The Host owns the lease cadence. A client renewing on a stale constant
   * after the Host shortened its TTL would drop its attachment between
   * renewals, so the reported interval wins over the compiled-in default.
   */
  it("adopts the renewal interval the host reports", async () => {
    jest.useFakeTimers()
    try {
      callMock.mockImplementation(async (name: string) =>
        name === "session_attach"
          ? { mode: "control", downgradeReason: null, renewIntervalMs: 5_000 }
          : undefined
      )
      renderHook(() => useRemoteSessionStream("sess-1"))
      await act(async () => {
        await Promise.resolve()
      })
      const attachCalls = () =>
        callMock.mock.calls.filter(([name]: [string]) => name === "session_attach").length
      const initial = attachCalls()

      await act(async () => {
        jest.advanceTimersByTime(5_000)
        await Promise.resolve()
      })
      expect(attachCalls()).toBe(initial + 1)
    } finally {
      jest.useRealTimers()
    }
  })

  /**
   * The Host's attachment is a lease that lapses after 90s. Without renewal a
   * viewer left open would silently stop receiving approval prompts.
   */
  it("renews the attachment on an interval so the lease never lapses while open", async () => {
    jest.useFakeTimers()
    try {
      renderHook(() => useRemoteSessionStream("sess-1"))
      await act(async () => {
        await Promise.resolve()
      })
      const attachCalls = () =>
        callMock.mock.calls.filter(([name]: [string]) => name === "session_attach").length
      const initial = attachCalls()
      expect(initial).toBeGreaterThanOrEqual(1)

      await act(async () => {
        jest.advanceTimersByTime(ATTACH_LEASE_RENEW_INTERVAL_MS)
        await Promise.resolve()
      })
      expect(attachCalls()).toBe(initial + 1)
    } finally {
      jest.useRealTimers()
    }
  })

  it("downgrades to observe-only when session_attach is rejected", async () => {
    callMock.mockImplementation(async (name: string) => {
      if (name === "session_attach") throw new Error("403 remote_control_forbidden")
      return undefined
    })
    const { result } = renderHook(() => useRemoteSessionStream("sess-1"))
    await waitFor(() => expect(result.current.canControl).toBe(false))
    // Still subscribed to the stream despite no control grant.
    expect(streamHandler).toBeTruthy()
  })

  it("applies an SDK event into the reconstructed message list", async () => {
    const { result } = renderHook(() => useRemoteSessionStream("sess-1"))
    await waitFor(() => expect(streamHandler).toBeTruthy())
    act(() => {
      streamHandler?.({
        type: "event",
        sessionId: "sess-1",
        event: { type: "assistant" },
      } as unknown as ClaudeEvent)
    })
    await waitFor(() => expect(result.current.messages).toHaveLength(1))
    expect(result.current.status).toBe("idle")
  })

  it("coalesces multiple streamed events into one animation-frame UI commit", async () => {
    const frameCallbacks: FrameRequestCallback[] = []
    const requestFrame = jest
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((callback) => {
        frameCallbacks.push(callback)
        return frameCallbacks.length
      })
    const { result } = renderHook(() => useRemoteSessionStream("sess-1"))
    await waitFor(() => expect(streamHandler).toBeTruthy())

    act(() => {
      streamHandler?.({
        type: "event",
        sessionId: "sess-1",
        event: { type: "assistant" },
      } as unknown as ClaudeEvent)
      streamHandler?.({
        type: "event",
        sessionId: "sess-1",
        event: { type: "assistant" },
      } as unknown as ClaudeEvent)
    })

    expect(result.current.messages).toHaveLength(0)
    expect(frameCallbacks).toHaveLength(1)
    act(() => frameCallbacks[0]?.(0))
    expect(result.current.messages).toHaveLength(2)
    requestFrame.mockRestore()
  })

  it("ignores events for a different session", async () => {
    const { result } = renderHook(() => useRemoteSessionStream("sess-1"))
    await waitFor(() => expect(streamHandler).toBeTruthy())
    act(() => {
      streamHandler?.({
        type: "event",
        sessionId: "other",
        event: { type: "assistant" },
      } as unknown as ClaudeEvent)
    })
    expect(result.current.messages).toHaveLength(0)
  })

  it.each([true, false])(
    "caches only valid remote approval identity before responding (valid=%s)",
    async (valid) => {
      const context = {
        hostId: "host-a",
        originDeviceId: "device-a",
        sessionId: "sess-1",
        generation: 1,
        requestId: "turn-a",
        issuedAt: 1,
        expiresAt: 2,
      }
      const { result } = renderHook(() => useRemoteSessionStream("sess-1"))
      await waitFor(() => expect(streamHandler).toBeTruthy())
      act(() => {
        streamHandler?.({
          type: "permission_request",
          sessionId: "sess-1",
          requestId: "req-bound",
          toolUseID: "tu-bound",
          toolName: "bash",
          input: { command: "hostname" },
          remoteExecutionContext: valid ? context : { hostId: "incomplete" },
        } as unknown as ClaudeEvent)
      })
      await waitFor(() => expect(result.current.pendingApproval?.requestId).toBe("req-bound"))
      if (valid) {
        expect(rememberRemoteApprovalContext).toHaveBeenCalledWith("sess-1", "req-bound", context)
      } else {
        expect(rememberRemoteApprovalContext).not.toHaveBeenCalled()
      }
      await act(async () => {
        await result.current.respond("allow")
      })
      expect(approveToolMock).toHaveBeenCalledWith("sess-1", "req-bound", "allow")
    }
  )

  it("surfaces a permission_request and resolves it via approveTool", async () => {
    const { result } = renderHook(() => useRemoteSessionStream("sess-1"))
    await waitFor(() => expect(streamHandler).toBeTruthy())
    act(() => {
      streamHandler?.({
        type: "permission_request",
        sessionId: "sess-1",
        requestId: "req-1",
        toolUseID: "tu-1",
        toolName: "write",
        input: {},
      } as unknown as ClaudeEvent)
    })
    await waitFor(() => expect(result.current.pendingApproval?.requestId).toBe("req-1"))

    await act(async () => {
      await result.current.respond("deny")
    })
    expect(approveToolMock).toHaveBeenCalledWith("sess-1", "req-1", "deny")
    expect(result.current.pendingApproval).toBeNull()
  })

  it("keeps a per-call ask per call on the paired card", async () => {
    const { result } = renderHook(() => useRemoteSessionStream("sess-1"))
    await waitFor(() => expect(streamHandler).toBeTruthy())
    act(() => {
      streamHandler?.({
        type: "permission_request",
        sessionId: "sess-1",
        requestId: "req-out",
        toolUseID: "tu-out",
        toolName: "mcp__cognia-plugin-tools__im_broadcast",
        input: {},
        requiresPerCallApproval: true,
        defaultToNo: true,
      } as unknown as ClaudeEvent)
    })
    await waitFor(() => expect(result.current.pendingApproval?.requestId).toBe("req-out"))
    expect(result.current.pendingApproval).toMatchObject({
      suppressAlwaysAllowRule: true,
      requiresPerCallApproval: true,
      defaultToNo: true,
    })
  })

  it.each(["allow", "allow_always"] as const)(
    "delivers structured %s answers over the payload-capable direct transport",
    async (decision) => {
      const { result } = renderHook(() => useRemoteSessionStream("sess-1"))
      await waitFor(() => expect(streamHandler).toBeTruthy())
      act(() =>
        streamHandler?.({
          type: "permission_request",
          sessionId: "sess-1",
          requestId: "form-1",
          toolUseID: "tu",
          toolName: "interaction",
          input: {},
        } as unknown as ClaudeEvent)
      )
      const updatedInput = { content: { branch: "main" } }
      await act(async () => result.current.respond(decision, { updatedInput }))
      expect(approveToolMock).toHaveBeenCalledWith(
        "sess-1",
        "form-1",
        "allow",
        undefined,
        updatedInput
      )
      expect(enqueueHostStateIntentMock).not.toHaveBeenCalled()
    }
  )

  it("hands a deny's reason to the model: with the refusal directly, as a steer over HostState", async () => {
    const permission = (requestId: string) =>
      ({
        type: "permission_request",
        sessionId: "sess-1",
        requestId,
        toolUseID: `tu-${requestId}`,
        toolName: "write",
        input: {},
      }) as unknown as ClaudeEvent
    const { result } = renderHook(() => useRemoteSessionStream("sess-1"))
    await waitFor(() => expect(streamHandler).toBeTruthy())

    act(() => streamHandler?.(permission("req-direct")))
    await waitFor(() => expect(result.current.pendingApproval?.requestId).toBe("req-direct"))
    await act(async () => {
      await result.current.respond("deny", { message: "back it up" })
    })
    expect(approveToolMock).toHaveBeenCalledWith(
      "sess-1",
      "req-direct",
      "deny",
      "The user denied this tool call. Their reason, or what to do instead: back it up"
    )

    enqueueHostStateIntentMock.mockResolvedValue({ id: "queued", status: "pending" })
    act(() => streamHandler?.(permission("req-host")))
    await waitFor(() => expect(result.current.pendingApproval?.requestId).toBe("req-host"))
    await act(async () => {
      await result.current.respond("deny", { message: "back it up" })
    })
    // The HostState answer keeps its fixed shape; the reason follows it.
    expect(enqueueHostStateIntentMock).toHaveBeenCalledWith({
      sessionId: "sess-1",
      action: { kind: "approval.respond", requestId: "req-host", decision: "deny" },
    })
    expect(enqueueHostStateIntentMock).toHaveBeenCalledWith({
      sessionId: "sess-1",
      action: { kind: "turn.steer", text: "back it up" },
    })
  })

  it("send forwards to sendPrompt with the session's resolved options; interrupt forwards to interruptSession", async () => {
    const { result } = renderHook(() => useRemoteSessionStream("sess-1"))
    await waitFor(() => expect(streamHandler).toBeTruthy())
    await act(async () => {
      await result.current.send("hello")
    })
    expect(buildSendOptionsMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: "sess-1" }),
      "hello",
      undefined,
      undefined,
      undefined,
      { executionRunId: "" }
    )
    expect(sendPromptMock).toHaveBeenCalledWith("sess-1", "hello", {
      model: "sonnet",
      cwd: "/repo",
    })
    await act(async () => {
      await result.current.interrupt()
    })
    expect(interruptMock).toHaveBeenCalledWith("sess-1")
  })

  it("refuses the direct path when the session row has not synced to this device", async () => {
    getSessionMock.mockResolvedValueOnce(null as never)
    const { result } = renderHook(() => useRemoteSessionStream("sess-1"))
    await waitFor(() => expect(streamHandler).toBeTruthy())
    await expect(
      act(async () => {
        await result.current.send("hello")
      })
    ).rejects.toThrow("not synced")
    expect(sendPromptMock).not.toHaveBeenCalled()
    expect(result.current.status).toBe("idle")
  })

  it("uses durable HostState actions for attached send, interrupt, and approval", async () => {
    enqueueHostStateIntentMock.mockResolvedValue({ id: "queued", status: "pending" })
    const { result } = renderHook(() => useRemoteSessionStream("sess-1"))
    await waitFor(() => expect(streamHandler).toBeTruthy())

    await act(async () => {
      await result.current.send("host message")
      await result.current.interrupt()
    })
    act(() => {
      streamHandler?.({
        type: "permission_request",
        sessionId: "sess-1",
        requestId: "req-host",
        toolUseID: "tu-host",
        toolName: "write",
        input: {},
      } as unknown as ClaudeEvent)
    })
    await waitFor(() => expect(result.current.pendingApproval?.requestId).toBe("req-host"))
    await act(async () => {
      await result.current.respond("allow")
    })

    expect(enqueueHostStateIntentMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "sess-1",
        action: expect.objectContaining({ kind: "message.enqueue", text: "host message" }),
      })
    )
    expect(enqueueHostStateIntentMock).toHaveBeenCalledWith({
      sessionId: "sess-1",
      action: { kind: "turn.abort" },
    })
    expect(enqueueHostStateIntentMock).toHaveBeenCalledWith({
      sessionId: "sess-1",
      action: { kind: "approval.respond", requestId: "req-host", decision: "allow" },
    })
    expect(sendPromptMock).not.toHaveBeenCalled()
    expect(interruptMock).not.toHaveBeenCalled()
    expect(approveToolMock).not.toHaveBeenCalled()
  })

  it("sends a message under the id its composer chose, so a queued one can be recognised", async () => {
    enqueueHostStateIntentMock.mockResolvedValue({ id: "queued", status: "pending" })
    const { result } = renderHook(() => useRemoteSessionStream("sess-1"))
    await waitFor(() => expect(streamHandler).toBeTruthy())
    await act(async () => {
      await result.current.send("next, the docs", [], { messageId: "m-queued" })
    })
    expect(enqueueHostStateIntentMock).toHaveBeenCalledWith({
      sessionId: "sess-1",
      action: {
        kind: "message.enqueue",
        messageId: "m-queued",
        text: "next, the docs",
        attachments: [],
      },
    })
  })

  it("sends a regenerate and an edit as branches of the Host's conversation", async () => {
    enqueueHostStateIntentMock.mockResolvedValue({ id: "queued", status: "pending" })
    const { result } = renderHook(() => useRemoteSessionStream("sess-1"))
    await waitFor(() => expect(streamHandler).toBeTruthy())

    await act(async () => {
      await result.current.regenerate({ id: "u2", text: "second" })
      await result.current.editResend("u1", "reworded")
    })

    expect(enqueueHostStateIntentMock).toHaveBeenCalledWith({
      sessionId: "sess-1",
      action: {
        kind: "message.enqueue",
        messageId: "u2",
        text: "second",
        attachments: [],
        branch: { kind: "regenerate" },
      },
    })
    expect(enqueueHostStateIntentMock).toHaveBeenCalledWith({
      sessionId: "sess-1",
      action: {
        kind: "message.enqueue",
        messageId: expect.any(String),
        text: "reworded",
        attachments: [],
        branch: { kind: "edit", editsMessageId: "u1" },
      },
    })
    // The status follows the Host's turn, not the press: a branch it refuses
    // starts nothing.
    expect(result.current.status).toBe("idle")
    expect(sendPromptMock).not.toHaveBeenCalled()
  })

  it("says so, and sends nothing directly, when no HostState Host can take a branch", async () => {
    enqueueHostStateIntentMock.mockResolvedValue(null)
    const { result } = renderHook(() => useRemoteSessionStream("sess-1"))
    await waitFor(() => expect(streamHandler).toBeTruthy())
    await act(async () => {
      await result.current.regenerate({ id: "u2", text: "second" })
    })
    expect(toastWarning).toHaveBeenCalled()
    expect(sendPromptMock).not.toHaveBeenCalled()
  })

  it("hands the sends Stop overtook back to the composer and drops their bubbles", async () => {
    enqueueHostStateIntentMock.mockResolvedValue({ id: "queued", status: "pending" })
    const withdrawn = [
      { actionId: "a-1", messageId: "m-unsent", text: "wait", attachmentNames: ["shot.png"] },
    ]
    withdrawUnsentMock.mockResolvedValue(withdrawn)
    const { result } = renderHook(() => useRemoteSessionStream("sess-1"))
    await waitFor(() => expect(streamHandler).toBeTruthy())

    await act(async () => {
      await result.current.send("go")
      await result.current.interrupt()
    })

    // Withdrawn before Stop is queued, so the outbox never holds both.
    expect(withdrawUnsentMock.mock.invocationCallOrder[0]).toBeLessThan(
      enqueueHostStateIntentMock.mock.invocationCallOrder.at(-1)!
    )
    expect(restoreWithdrawnMock).toHaveBeenCalledWith("sess-1", withdrawn)
    expect(result.current.messages.map((message) => message.id)).not.toContain("m-unsent")
    expect(toast.info).toHaveBeenCalledWith("detail.unsentRestored")
  })

  it("marks the session ended on session_ended and clears any pending approval", async () => {
    const { result } = renderHook(() => useRemoteSessionStream("sess-1"))
    await waitFor(() => expect(streamHandler).toBeTruthy())
    act(() => {
      streamHandler?.({
        type: "permission_request",
        sessionId: "sess-1",
        requestId: "req-1",
        toolUseID: "tu-1",
        toolName: "write",
        input: {},
      } as unknown as ClaudeEvent)
    })
    await waitFor(() => expect(result.current.pendingApproval).not.toBeNull())
    act(() => {
      streamHandler?.({ type: "session_ended", sessionId: "sess-1" } as unknown as ClaudeEvent)
    })
    expect(result.current.sessionEnded).toBe(true)
    expect(result.current.status).toBe("idle")
    expect(result.current.pendingApproval).toBeNull()
  })

  it("treats a sidecar_exited frame (no sessionId) as a session end", async () => {
    const { result } = renderHook(() => useRemoteSessionStream("sess-1"))
    await waitFor(() => expect(streamHandler).toBeTruthy())
    act(() => {
      streamHandler?.({ type: "sidecar_exited" } as unknown as ClaudeEvent)
    })
    expect(result.current.sessionEnded).toBe(true)
  })

  it("goes on when its turn waits for the process after the one that exited", async () => {
    const { result } = renderHook(() => useRemoteSessionStream("sess-1"))
    await waitFor(() => expect(streamHandler).toBeTruthy())
    act(() => {
      streamHandler?.({ type: "sidecar_exited", waitingSessionIds: ["sess-1"] })
    })
    expect(result.current.sessionEnded).toBe(false)
  })

  it("leaves the live turn alone on a resync_required frame", async () => {
    const { result } = renderHook(() => useRemoteSessionStream("sess-1"))
    await waitFor(() => expect(streamHandler).toBeTruthy())
    act(() => {
      streamHandler?.({
        type: "event",
        sessionId: "sess-1",
        event: { type: "assistant" },
      } as unknown as ClaudeEvent)
    })
    await waitFor(() => expect(result.current.messages).toHaveLength(1))
    act(() => {
      // synthetic, non-session-scoped frame dispatched by the transport
      streamHandler?.({ type: "resync_required" } as unknown as ClaudeEvent)
    })
    expect(result.current.messages).toHaveLength(1)
    expect(listMessagesMock).not.toHaveBeenCalled()
    expect(runSyncDownMock).not.toHaveBeenCalled()
  })

  it("clears a pending approval when the turn ends", async () => {
    const { result } = renderHook(() => useRemoteSessionStream("sess-1"))
    await waitFor(() => expect(streamHandler).toBeTruthy())
    act(() => {
      streamHandler?.({
        type: "permission_request",
        sessionId: "sess-1",
        requestId: "req-1",
        toolUseID: "tu-1",
        toolName: "write",
        input: {},
      } as unknown as ClaudeEvent)
    })
    await waitFor(() => expect(result.current.pendingApproval).not.toBeNull())
    act(() => {
      streamHandler?.({
        type: "event",
        sessionId: "sess-1",
        event: { type: "assistant" },
      } as unknown as ClaudeEvent)
    })
    expect(result.current.pendingApproval).toBeNull()
  })

  describe("approval cards", () => {
    const ask = (requestId: string, toolUseID = `tu-${requestId}`) =>
      ({
        type: "permission_request",
        sessionId: "sess-1",
        requestId,
        toolUseID,
        toolName: "write",
        input: {},
      }) as unknown as ClaudeEvent

    async function attached() {
      const hook = renderHook(() => useRemoteSessionStream("sess-1"))
      await waitFor(() => expect(streamHandler).toBeTruthy())
      return hook
    }

    it("keeps the card through progress that is not its call's result", async () => {
      mockAdapterTurnComplete = false
      const { result } = await attached()
      act(() => streamHandler?.(ask("req-1")))
      act(() => {
        streamHandler?.({
          type: "event",
          sessionId: "sess-1",
          event: { type: "assistant", message: { content: [{ type: "text", text: "…" }] } },
        } as unknown as ClaudeEvent)
      })
      expect(result.current.pendingApproval?.requestId).toBe("req-1")
    })

    it("takes the card down when its call's result arrives", async () => {
      mockAdapterTurnComplete = false
      const { result } = await attached()
      act(() => streamHandler?.(ask("req-1")))
      act(() => streamHandler?.(ask("req-2")))
      act(() => {
        streamHandler?.({
          type: "event",
          sessionId: "sess-1",
          event: {
            type: "user",
            message: {
              content: [{ type: "tool_result", tool_use_id: "tu-req-1", content: "denied" }],
            },
          },
        } as unknown as ClaudeEvent)
      })
      expect(result.current.pendingApproval?.requestId).toBe("req-2")
      expect(result.current.approvalsWaiting).toBe(0)
    })

    it("queues a second ask behind the first instead of replacing it", async () => {
      const { result } = await attached()
      act(() => streamHandler?.(ask("req-1")))
      act(() => streamHandler?.(ask("req-2")))
      expect(result.current.pendingApproval?.requestId).toBe("req-1")
      expect(result.current.approvalsWaiting).toBe(1)

      await act(async () => {
        await result.current.respond("allow")
      })
      expect(approveToolMock).toHaveBeenCalledWith("sess-1", "req-1", "allow")
      expect(result.current.pendingApproval?.requestId).toBe("req-2")
      expect(result.current.approvalsWaiting).toBe(0)
    })

    it("an answer in flight clears only its own card, not one that arrived meanwhile", async () => {
      const { result } = await attached()
      act(() => streamHandler?.(ask("req-old")))
      let reply!: () => void
      approveToolMock.mockImplementationOnce(
        () => new Promise<void>((resolve) => (reply = () => resolve()))
      )
      let answering!: Promise<void>
      act(() => {
        answering = result.current.respond("allow")
      })
      await waitFor(() =>
        expect(approveToolMock).toHaveBeenCalledWith("sess-1", "req-old", "allow")
      )
      act(() => streamHandler?.(ask("req-new")))

      await act(async () => {
        reply()
        await answering
      })
      expect(result.current.pendingApproval?.requestId).toBe("req-new")
    })

    it("marks a matching interruption on the card until it is dismissed", async () => {
      const { result } = await attached()
      act(() => streamHandler?.(ask("req-1")))
      act(() => {
        streamHandler?.({
          type: "permission_interrupted",
          sessionId: "sess-1",
          requestId: "req-1",
          reason: "expired",
        } as unknown as ClaudeEvent)
      })
      expect(result.current.pendingApproval).toMatchObject({
        requestId: "req-1",
        status: "interrupted",
        interruptReason: "expired",
      })

      // An answer to it never reaches the Host.
      await act(async () => {
        await result.current.respond("allow")
      })
      expect(approveToolMock).not.toHaveBeenCalled()
      expect(result.current.pendingApproval).toBeNull()
    })

    it("shows a live ask ahead of an interrupted one, and dismisses the dead card", async () => {
      const { result } = await attached()
      act(() => streamHandler?.(ask("req-dead")))
      act(() => streamHandler?.(ask("req-live")))
      act(() => {
        streamHandler?.({
          type: "permission_interrupted",
          sessionId: "sess-1",
          requestId: "req-dead",
          reason: "aborted",
        } as unknown as ClaudeEvent)
      })
      expect(result.current.pendingApproval?.requestId).toBe("req-live")
      expect(result.current.approvalsWaiting).toBe(1)

      act(() => result.current.dismissApproval("req-dead"))
      expect(result.current.pendingApproval?.requestId).toBe("req-live")
      expect(result.current.approvalsWaiting).toBe(0)
    })
  })

  it("resets status to idle and toasts when a send fails", async () => {
    sendPromptMock.mockRejectedValueOnce(new Error("network down"))
    const { result } = renderHook(() => useRemoteSessionStream("sess-1"))
    await waitFor(() => expect(streamHandler).toBeTruthy())
    // The rejection is the contract: the composer clears its text and its
    // staged files only when `send` resolves, so swallowing here would empty a
    // composer for a message that never left the device.
    await act(async () => {
      await expect(result.current.send("hello")).rejects.toThrow("network down")
    })
    expect(result.current.status).toBe("idle")
    expect(toastError).toHaveBeenCalled()
  })

  it("downgrades to observe-only when a send is forbidden (control revoked)", async () => {
    sendPromptMock.mockRejectedValueOnce({ code: "http_403", message: "forbidden" })
    const { result } = renderHook(() => useRemoteSessionStream("sess-1"))
    await waitFor(() => expect(streamHandler).toBeTruthy())
    await act(async () => {
      await expect(result.current.send("hello")).rejects.toMatchObject({ code: "http_403" })
    })
    expect(result.current.canControl).toBe(false)
    expect(toastWarning).toHaveBeenCalled()
  })

  it("flags notFound when session_attach 404s", async () => {
    callMock.mockImplementation(async (name: string) => {
      if (name === "session_attach") throw { code: "http_404", message: "not found" }
      return undefined
    })
    const { result } = renderHook(() => useRemoteSessionStream("sess-1"))
    await waitFor(() => expect(result.current.notFound).toBe(true))
    expect(result.current.canControl).toBe(false)
  })

  it("downgrades to observe-only (not notFound) when session_attach 403s by code", async () => {
    callMock.mockImplementation(async (name: string) => {
      if (name === "session_attach") throw { code: "http_403", message: "forbidden" }
      return undefined
    })
    const { result } = renderHook(() => useRemoteSessionStream("sess-1"))
    await waitFor(() => expect(result.current.canControl).toBe(false))
    expect(result.current.notFound).toBe(false)
  })

  it("does not fire a spurious interrupt when nothing is in flight", async () => {
    const { result } = renderHook(() => useRemoteSessionStream("sess-1"))
    await waitFor(() => expect(streamHandler).toBeTruthy())
    await act(async () => {
      await result.current.interrupt()
    })
    expect(interruptMock).not.toHaveBeenCalled()
  })

  it("keeps the approval card and toasts when respond fails", async () => {
    approveToolMock.mockRejectedValueOnce(new Error("offline"))
    const { result } = renderHook(() => useRemoteSessionStream("sess-1"))
    await waitFor(() => expect(streamHandler).toBeTruthy())
    act(() => {
      streamHandler?.({
        type: "permission_request",
        sessionId: "sess-1",
        requestId: "req-1",
        toolUseID: "tu-1",
        toolName: "write",
        input: {},
      } as unknown as ClaudeEvent)
    })
    await waitFor(() => expect(result.current.pendingApproval).not.toBeNull())
    await act(async () => {
      await result.current.respond("deny")
    })
    expect(toastError).toHaveBeenCalled()
    expect(result.current.pendingApproval).not.toBeNull()
  })

  describe("asks that were already waiting", () => {
    const ask = (requestId: string, over: Partial<PendingApproval> = {}): PendingApproval => ({
      sessionId: "sess-1",
      requestId,
      toolUseID: `tu-${requestId}`,
      toolName: "Bash",
      input: { command: requestId },
      ...over,
    })
    const attachWith = (...answers: unknown[]) => {
      callMock.mockImplementation((name: string) => {
        if (name !== "session_attach") return Promise.resolve(undefined)
        return Promise.resolve(answers.length > 1 ? answers.shift() : answers[0])
      })
    }
    const control = (...pendingApprovals: PendingApproval[]) => ({
      mode: "control",
      renewIntervalMs: 30_000,
      pendingApprovals,
    })
    const live = (evt: Record<string, unknown>) =>
      act(() => {
        streamHandler?.(evt as unknown as ClaudeEvent)
      })
    const renewals = () => callMock.mock.calls.filter(([name]) => name === "session_attach").length

    it("shows an ask whose frame went by before this device attached", async () => {
      attachWith(control(ask("r-1"), ask("r-2")))
      const { result } = renderHook(() => useRemoteSessionStream("sess-1"))

      await waitFor(() => expect(result.current.pendingApproval?.requestId).toBe("r-1"))
      expect(result.current.approvalsWaiting).toBe(1)
      expect(result.current.linkedDecision).toBeNull()

      await act(() => result.current.respond("allow"))
      expect(approveToolMock).toHaveBeenCalledWith("sess-1", "r-1", "allow")
      expect(result.current.pendingApproval?.requestId).toBe("r-2")
    })

    it("puts the ask a notification named first", async () => {
      attachWith(control(ask("r-1"), ask("r-2")))
      const { result } = renderHook(() => useRemoteSessionStream("sess-1", { decisionId: "r-2" }))
      expect(result.current.linkedDecision).toBe("checking")

      await waitFor(() => expect(result.current.pendingApproval?.requestId).toBe("r-2"))
      expect(result.current.linkedDecision).toBe("waiting")
      expect(result.current.approvalsWaiting).toBe(1)

      await act(() => result.current.respond("deny"))
      expect(result.current.linkedDecision).toBe("answered")
      expect(result.current.pendingApproval?.requestId).toBe("r-1")
    })

    it("says the named ask is over when the Host no longer lists it", async () => {
      attachWith(control(ask("r-1")))
      const { result } = renderHook(() =>
        useRemoteSessionStream("sess-1", { decisionId: "r-gone" })
      )

      await waitFor(() => expect(result.current.linkedDecision).toBe("settled"))
      expect(result.current.pendingApproval?.requestId).toBe("r-1")
    })

    it("does not claim to know with a Host that reports no list", async () => {
      attachWith({ mode: "control" })
      const { result } = renderHook(() => useRemoteSessionStream("sess-1", { decisionId: "r-1" }))
      await waitFor(() => expect(result.current.linkedDecision).toBe("unconfirmed"))

      live({ type: "permission_request", ...ask("r-1") })
      expect(result.current.linkedDecision).toBe("waiting")
    })

    it("drops an ask the Host stopped listing and keeps one that only arrived live", async () => {
      jest.useFakeTimers()
      try {
        attachWith(control(ask("r-1")), control())
        const { result } = renderHook(() => useRemoteSessionStream("sess-1"))
        await act(async () => {
          await jest.advanceTimersByTimeAsync(0)
        })
        live({ type: "permission_request", ...ask("r-live") })
        expect(result.current.pendingApproval?.requestId).toBe("r-1")

        await act(async () => {
          await jest.advanceTimersByTimeAsync(30_000)
        })
        expect(renewals()).toBe(2)
        expect(result.current.pendingApproval?.requestId).toBe("r-live")
        expect(result.current.approvalsWaiting).toBe(0)
      } finally {
        jest.useRealTimers()
      }
    })

    it("does not ask again for what this device answered, even after coming back", async () => {
      attachWith(control(ask("r-1")))
      const first = renderHook(() => useRemoteSessionStream("sess-1"))
      await waitFor(() => expect(first.result.current.pendingApproval?.requestId).toBe("r-1"))
      await act(() => first.result.current.respond("allow"))
      first.unmount()

      const again = renderHook(() => useRemoteSessionStream("sess-1", { decisionId: "r-1" }))
      await waitFor(() => expect(renewals()).toBe(2))
      await act(async () => {})
      expect(again.result.current.pendingApproval).toBeNull()
      expect(again.result.current.linkedDecision).toBe("answered")
    })

    it("asks again when a queued answer never reached the Host", async () => {
      jest.useFakeTimers()
      try {
        attachWith(control(ask("r-1")))
        enqueueHostStateIntentMock.mockResolvedValue({ id: "queued" })
        const { result } = renderHook(() => useRemoteSessionStream("sess-1"))
        await act(async () => {
          await jest.advanceTimersByTimeAsync(0)
        })
        await act(() => result.current.respond("allow"))
        expect(result.current.pendingApproval).toBeNull()

        await act(async () => {
          await jest.advanceTimersByTimeAsync(60_000)
        })
        expect(result.current.pendingApproval).toBeNull()

        await act(async () => {
          await jest.advanceTimersByTimeAsync(90_000)
        })
        expect(result.current.pendingApproval?.requestId).toBe("r-1")
      } finally {
        jest.useRealTimers()
      }
    })

    it("asks for control again as soon as the event plane is ready, with the arguments", async () => {
      mockPlanes = { events: "replaying" }
      attachWith(
        {
          mode: "observe",
          downgradeReason: "event-plane-not-ready",
          pendingApprovals: [ask("r-1", { input: {} })],
        },
        control(ask("r-1"))
      )
      const { result, unmount } = renderHook(() => useRemoteSessionStream("sess-1"))
      await waitFor(() => expect(result.current.canControl).toBe(false))
      expect(result.current.pendingApproval?.input).toEqual({})
      expect(renewals()).toBe(1)

      await act(async () => {
        mockPlanes = { events: "ready" }
        for (const handler of planeHandlers) handler(mockPlanes)
      })
      await waitFor(() => expect(result.current.canControl).toBe(true))
      expect(renewals()).toBe(2)
      expect(result.current.pendingApproval?.input).toEqual({ command: "r-1" })

      unmount()
      expect(planeHandlers.size).toBe(0)
    })

    it("retries a few times when only the Host still sees the stream as behind", async () => {
      jest.useFakeTimers()
      try {
        mockPlanes = { events: "ready" }
        attachWith({ mode: "observe", downgradeReason: "event-plane-not-ready" })
        renderHook(() => useRemoteSessionStream("sess-1"))
        await act(async () => {
          await jest.advanceTimersByTimeAsync(20_000)
        })
        expect(renewals()).toBe(4)
      } finally {
        jest.useRealTimers()
      }
    })

    it("ignores an older attach answer that arrives after a newer one", async () => {
      mockPlanes = { events: "replaying" }
      let releaseLate: (value: unknown) => void = () => {}
      const answers: Array<Promise<unknown>> = [
        Promise.resolve({ mode: "observe", downgradeReason: "event-plane-not-ready" }),
        new Promise((resolve) => (releaseLate = resolve)),
        Promise.resolve(control(ask("r-1"))),
      ]
      callMock.mockImplementation((name: string) =>
        name === "session_attach" ? (answers.shift() ?? Promise.resolve(null)) : Promise.resolve()
      )
      jest.useFakeTimers()
      try {
        const { result } = renderHook(() => useRemoteSessionStream("sess-1"))
        await act(async () => {
          await jest.advanceTimersByTimeAsync(0)
          mockPlanes = { events: "ready" }
          for (const handler of planeHandlers) handler(mockPlanes)
          await jest.advanceTimersByTimeAsync(ATTACH_LEASE_RENEW_INTERVAL_MS)
        })
        expect(renewals()).toBe(3)
        expect(result.current.pendingApproval?.requestId).toBe("r-1")

        await act(async () => {
          releaseLate(control())
          await jest.advanceTimersByTimeAsync(0)
        })
        expect(result.current.pendingApproval?.requestId).toBe("r-1")
      } finally {
        jest.useRealTimers()
      }
    })
  })

  describe("a room member's asks", () => {
    const member = "room-1::char::ava::turn-1"
    const frame = (over: Record<string, unknown>) =>
      act(() => {
        streamHandler?.({ sessionId: member, ...over } as unknown as ClaudeEvent)
      })
    const request = (requestId: string, sessionId = member) =>
      frame({
        type: "permission_request",
        sessionId,
        requestId,
        toolUseID: `tu-${requestId}`,
        toolName: "Bash",
        input: {},
      })

    it("shows them in the room and answers through the room's runner", async () => {
      const { result } = renderHook(() => useRemoteSessionStream("room-1"))
      await waitFor(() => expect(streamHandler).toBeTruthy())

      request("r-other", "room-2::char::ava::turn-1")
      expect(result.current.pendingApproval).toBeNull()
      request("r-1")
      expect(result.current.pendingApproval?.sessionId).toBe(member)

      await act(() => result.current.respond("deny", { message: "not now" }))
      expect(roomAnswerMock).toHaveBeenCalledWith(
        expect.objectContaining({ requestId: "r-1", sessionId: member }),
        "deny",
        { message: "not now" }
      )
      expect(enqueueHostStateIntentMock).not.toHaveBeenCalled()
      expect(approveToolMock).not.toHaveBeenCalled()
      expect(result.current.pendingApproval).toBeNull()
    })

    it("ends them with the member's call, turn or session, and nobody else's", async () => {
      const { result } = renderHook(() => useRemoteSessionStream("room-1"))
      await waitFor(() => expect(streamHandler).toBeTruthy())
      const bee = "room-1::char::bee::turn-1"

      request("r-1")
      request("r-2")
      request("r-bee", bee)
      frame({
        type: "event",
        event: {
          type: "user",
          message: { content: [{ type: "tool_result", tool_use_id: "tu-r-1", content: "ok" }] },
        },
      })
      expect(result.current.pendingApproval?.requestId).toBe("r-2")

      frame({ type: "event", event: { type: "result", __cogniaIntermediateSteerResult: true } })
      expect(result.current.pendingApproval?.requestId).toBe("r-2")
      frame({ type: "event", event: { type: "result" } })
      expect(result.current.pendingApproval?.requestId).toBe("r-bee")

      frame({ type: "session_ended", sessionId: bee })
      expect(result.current.pendingApproval).toBeNull()
      expect(result.current.sessionEnded).toBe(false)
      // A member's stream is not drawn here; the room's timeline has it.
      expect(result.current.messages).toEqual([])
    })
  })

  it("detaches on unmount", async () => {
    const { unmount } = renderHook(() => useRemoteSessionStream("sess-1"))
    await waitFor(() => expect(streamHandler).toBeTruthy())
    callMock.mockClear()
    unmount()
    expect(unsubMock).toHaveBeenCalled()
    expect(callMock).toHaveBeenCalledWith("session_detach", { sessionId: "sess-1" })
  })
})
