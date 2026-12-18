// Coverage for the header's clear-conversation trigger: gating on
// session/messages, the confirm→clear flow, and error handling.

import { render, screen, fireEvent, waitFor, act } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { ReactNode } from "react"
import type { UIMessage } from "ai"
import { toast } from "sonner"

import {
  ClearConversationTrigger,
  captureClearConversationTarget,
  executeClearConversation,
} from "./clear-conversation-trigger"
import { DataAdapterProvider } from "@/lib/data-hooks/context"
import type { DataAdapter } from "@/lib/data-hooks/types"
import { TooltipProvider } from "@/components/ui/tooltip"
import { useChatStore } from "@/stores/chat"
import {
  clearMessages as clearStoredMessages,
  listMessages,
  persistMessages,
} from "@/lib/db/messages"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { invalidateTranscriptRuntime } from "@/lib/chat/transcript/revision-events"
import {
  clearActiveRuntimeTargetContext,
  setActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"

jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}))

jest.mock("@/lib/chat/transcript/revision-events", () => ({
  ...jest.requireActual("@/lib/chat/transcript/revision-events"),
  invalidateTranscriptRuntime: jest.fn(async () => {}),
}))

function makeAdapter(overrides: Partial<DataAdapter> = {}): DataAdapter {
  return {
    useCharacters: () => [],
    useCharacter: () => undefined,
    useSkillsByIds: () => [],
    usePresets: () => [],
    clearMessages: jest.fn(async () => undefined),
    updateSession: jest.fn(async () => undefined),
    recordPresetUsage: jest.fn(async () => undefined),
    ...overrides,
  }
}

// TooltipProvider is mounted app-wide in app/layout.tsx; the trigger's
// TooltipIconButton needs it present in tests too.
function withAdapter(adapter: DataAdapter) {
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <DataAdapterProvider adapter={adapter}>
      <TooltipProvider>{children}</TooltipProvider>
    </DataAdapterProvider>
  )
  Wrapper.displayName = "ClearTriggerTestWrapper"
  return Wrapper
}

const userMsg = (id: string): UIMessage => ({
  id,
  role: "user",
  parts: [{ type: "text", text: id }],
})

beforeEach(() => {
  useChatStore.getState().clear()
  useChatStore.getState().setActiveSession("ses_1")
  act(() => {
    useChatStore.getState().replaceMessages([userMsg("m1")])
  })
})

describe("ClearConversationTrigger", () => {
  it("renders nothing when there are no messages", () => {
    act(() => {
      useChatStore.getState().replaceMessages([])
    })
    const { container } = render(
      <DataAdapterProvider adapter={makeAdapter()}>
        <ClearConversationTrigger />
      </DataAdapterProvider>
    )
    expect(container.firstChild).toBeNull()
  })

  it("renders nothing when there is no active session", () => {
    act(() => {
      useChatStore.getState().setActiveSession(null)
    })
    const { container } = render(
      <DataAdapterProvider adapter={makeAdapter()}>
        <ClearConversationTrigger />
      </DataAdapterProvider>
    )
    expect(container.firstChild).toBeNull()
  })

  it("renders a labeled outline button for the sheet variant and still opens the confirm dialog", async () => {
    const Wrapper = withAdapter(makeAdapter())
    render(
      <Wrapper>
        <ClearConversationTrigger variant="labeled" className="w-full" />
      </Wrapper>
    )
    const trigger = screen.getByRole("button", { name: /clear/i })
    expect(trigger).toHaveClass("w-full")
    expect(trigger).toHaveTextContent(/clear/i)
    fireEvent.click(trigger)
    expect(await screen.findByRole("button", { name: /delete messages/i })).toBeInTheDocument()
  })

  it("confirms then calls adapter.clearMessages with the active sessionId", async () => {
    const clearMessages = jest.fn(async () => undefined)
    const Wrapper = withAdapter(makeAdapter({ clearMessages }))
    render(
      <Wrapper>
        <ClearConversationTrigger />
      </Wrapper>
    )

    fireEvent.click(screen.getByRole("button", { name: /clear/i }))
    const confirm = await screen.findByRole("button", { name: /delete messages/i })
    await act(async () => {
      fireEvent.click(confirm)
    })

    await waitFor(() => expect(clearMessages).toHaveBeenCalledWith("ses_1"))
    expect(useChatStore.getState().messages).toEqual([])
    expect(toast.success).toHaveBeenCalledWith("Conversation cleared.")
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("surfaces clear errors without crashing", async () => {
    const clearMessages = jest.fn(async () => {
      throw new Error("boom")
    })
    const Wrapper = withAdapter(makeAdapter({ clearMessages }))
    render(
      <Wrapper>
        <ClearConversationTrigger />
      </Wrapper>
    )
    fireEvent.click(screen.getByRole("button", { name: /clear/i }))
    const confirm = await screen.findByRole("button", { name: /delete messages/i })
    await act(async () => {
      fireEvent.click(confirm)
    })
    await waitFor(() => expect(clearMessages).toHaveBeenCalled())
    expect(useChatStore.getState().messages).toEqual([userMsg("m1")])
    expect(toast.error).toHaveBeenCalledWith("boom")
    expect(toast.success).not.toHaveBeenCalled()
  })

  it("handles a non-Error clear rejection without crashing", async () => {
    const clearMessages = jest.fn(async () => {
      throw "string failure"
    })
    const Wrapper = withAdapter(makeAdapter({ clearMessages }))
    render(
      <Wrapper>
        <ClearConversationTrigger />
      </Wrapper>
    )
    fireEvent.click(screen.getByRole("button", { name: /clear/i }))
    const confirm = await screen.findByRole("button", { name: /delete messages/i })
    await act(async () => {
      fireEvent.click(confirm)
    })
    await waitFor(() => expect(clearMessages).toHaveBeenCalled())
  })

  describe("aside retirement failure", () => {
    const dbFixture = createDbTestFixture()
    beforeAll(dbFixture.initialize)
    afterAll(dbFixture.dispose)

    it("replaces store messages and shows success after the parent clear commits", async () => {
      await getDb().sessions.bulkPut([
        { id: "ses_1", title: "Parent", createdAt: 1, updatedAt: 1 },
        {
          id: "broken-aside",
          title: "Aside",
          kind: "resource-workbench",
          surfaceBinding: { kind: "session", sessionId: "ses_1" },
          surfaceBindingKey: "session:ses_1",
          createdAt: 1,
          updatedAt: 1,
        },
      ])
      await persistMessages("ses_1", [userMsg("m1")])
      jest.mocked(invalidateTranscriptRuntime).mockImplementation(async (id) => {
        if (id === "broken-aside") throw new Error("close failed")
      })
      try {
        const user = userEvent.setup()
        const Wrapper = withAdapter(makeAdapter({ clearMessages: clearStoredMessages }))
        render(
          <Wrapper>
            <ClearConversationTrigger />
          </Wrapper>
        )
        await user.click(screen.getByRole("button", { name: /clear/i }))
        await user.click(await screen.findByRole("button", { name: /delete messages/i }))

        await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Conversation cleared."))
        expect(useChatStore.getState().messages).toEqual([])
        expect(await listMessages("ses_1")).toEqual([])
        expect(invalidateTranscriptRuntime).toHaveBeenCalledWith("broken-aside")
        expect(toast.error).not.toHaveBeenCalled()
      } finally {
        jest.mocked(invalidateTranscriptRuntime).mockResolvedValue(undefined)
      }
    })
  })

  it("clears only session A in memory if the user switches to session B while clearing (C02)", async () => {
    act(() => {
      useChatStore.getState().setActiveSession("ses_a")
      useChatStore.getState().replaceMessages([userMsg("a1")])
      useChatStore.getState().setActiveSession("ses_b")
      useChatStore.getState().replaceMessages([userMsg("b1")])
      useChatStore.getState().setActiveSession("ses_a")
    })
    let resolveDelete!: () => void
    const clearMessages = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveDelete = resolve
        })
    )
    const target = captureClearConversationTarget("ses_a")
    const pending = executeClearConversation(target, clearMessages)
    // User navigates to session B while persistent delete for A is still in flight.
    act(() => {
      useChatStore.getState().setActiveSession("ses_b")
    })
    await act(async () => {
      resolveDelete()
      await pending
    })
    expect(clearMessages).toHaveBeenCalledWith("ses_a")
    expect(useChatStore.getState().activeSessionId).toBe("ses_b")
    expect(useChatStore.getState().messages).toEqual([userMsg("b1")])
    expect(useChatStore.getState().sessions.ses_a?.messages).toEqual([])
  })

  it("refuses to clear once the runtime target moved to another local profile", async () => {
    setActiveRuntimeTargetContext("acct_alpha", "local-host")
    try {
      const target = captureClearConversationTarget("ses_a")
      expect(target.localAccountId).toBe("acct_alpha")
      setActiveRuntimeTargetContext("acct_bravo", "local-host")
      const clearMessages = jest.fn(async () => {})
      await expect(executeClearConversation(target, clearMessages)).resolves.toBe("scope-changed")
      expect(clearMessages).not.toHaveBeenCalled()
    } finally {
      clearActiveRuntimeTargetContext()
    }
  })
})
