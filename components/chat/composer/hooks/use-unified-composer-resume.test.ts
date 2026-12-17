/** @jest-environment jsdom */
import { act, renderHook } from "@testing-library/react"
import type { ChatSession } from "@cognia/agent-config-types"

import type { WorkSubmissionStatus } from "@/hooks/work-submission/use-work-submission-status"
import type { WorkSubmissionRow } from "@/lib/db/work-submissions"

import { useUnifiedComposerResume } from "./use-unified-composer-resume"

let mockWorkStatus: WorkSubmissionStatus = { state: "idle" }
let mockChatCanResume = false
const mockChatHandleResume = jest.fn(async () => undefined)

jest.mock("@/hooks/work-submission/use-work-submission-status", () => ({
  useWorkSubmissionStatus: () => mockWorkStatus,
}))

jest.mock("./use-composer-resume", () => ({
  useComposerResume: () => ({
    canResume: mockChatCanResume,
    handleResume: mockChatHandleResume,
  }),
}))

const session = { id: "s1", kind: "direct" } as ChatSession

beforeEach(() => {
  jest.clearAllMocks()
  mockWorkStatus = { state: "idle" }
  mockChatCanResume = false
})

describe("useUnifiedComposerResume", () => {
  it("gives work-recovery priority over chat-continuation and gates mayRepeat behind inline confirmation", async () => {
    mockChatCanResume = true
    mockWorkStatus = {
      state: "recoveryRequired",
      submission: {
        id: "ws1",
        sourceKind: "chat",
        errorCode: "observed-tool-activity",
      } as WorkSubmissionRow,
    }
    const onResumeInterrupted = jest.fn(async () => undefined)
    const { result } = renderHook(() =>
      useUnifiedComposerResume({
        session,
        paneStatus: "idle",
        onSend: jest.fn(),
        onResumeInterrupted,
        disabled: false,
      })
    )

    expect(result.current.kind).toBe("work-recovery")
    expect(result.current.canResume).toBe(true)
    expect(result.current.mayRepeat).toBe(true)
    expect(result.current.confirming).toBe(false)

    // First request opens confirmation; never invokes onResumeInterrupted or chatResume.
    await act(async () => {
      await result.current.requestResume()
    })
    expect(result.current.confirming).toBe(true)
    // ▷ yields cleanly while the inline safety confirmation owns the decision.
    expect(result.current.canResume).toBe(false)
    expect(result.current.workStatus.state).toBe("recoveryRequired")
    expect(onResumeInterrupted).not.toHaveBeenCalled()
    expect(mockChatHandleResume).not.toHaveBeenCalled()

    // A second requestResume (e.g. accidental double-Enter) must NOT auto-confirm.
    await act(async () => {
      await result.current.requestResume()
    })
    expect(result.current.confirming).toBe(true)
    expect(onResumeInterrupted).not.toHaveBeenCalled()

    // Explicit confirm runs the host recovery handler and clears confirming.
    await act(async () => {
      await result.current.confirmResume()
    })
    expect(onResumeInterrupted).toHaveBeenCalledTimes(1)
    expect(result.current.confirming).toBe(false)
  })

  it("resumes work-recovery immediately when the errorCode has no side-effect ambiguity", async () => {
    mockWorkStatus = {
      state: "recoveryRequired",
      submission: {
        id: "ws2",
        sourceKind: "chat",
        errorCode: "corrupt-canonical-log",
      } as WorkSubmissionRow,
    }
    const onResumeInterrupted = jest.fn(async () => undefined)
    const { result } = renderHook(() =>
      useUnifiedComposerResume({
        session,
        paneStatus: "idle",
        onSend: jest.fn(),
        onResumeInterrupted,
        disabled: false,
      })
    )

    expect(result.current.mayRepeat).toBe(false)
    await act(async () => {
      await result.current.requestResume()
    })
    expect(onResumeInterrupted).toHaveBeenCalledTimes(1)
    expect(result.current.confirming).toBe(false)
  })

  it("does not fall back to chat-continuation when a non-resumable work-recovery blocks the turn", () => {
    mockChatCanResume = true
    mockWorkStatus = {
      state: "recoveryRequired",
      submission: {
        id: "ws3",
        sourceKind: "schedule",
        errorCode: "observed-tool-activity",
      } as unknown as WorkSubmissionRow,
    }
    const { result } = renderHook(() =>
      useUnifiedComposerResume({
        session,
        paneStatus: "idle",
        onSend: jest.fn(),
        onResumeInterrupted: jest.fn(),
        disabled: false,
      })
    )

    expect(result.current.kind).toBeNull()
    expect(result.current.canResume).toBe(false)
    expect(result.current.hasWorkRecovery).toBe(true)
  })

  it("falls back to chat-continuation for ordinary stopped turns when no work-recovery is active", async () => {
    mockChatCanResume = true
    const { result } = renderHook(() =>
      useUnifiedComposerResume({
        session,
        paneStatus: "idle",
        onSend: jest.fn(),
        onResumeInterrupted: jest.fn(),
        disabled: false,
      })
    )

    expect(result.current.kind).toBe("chat-continuation")
    expect(result.current.canResume).toBe(true)
    await act(async () => {
      await result.current.requestResume()
    })
    expect(mockChatHandleResume).toHaveBeenCalledTimes(1)
  })
})
