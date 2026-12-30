/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { SessionDecisionDock, useSessionHasPendingDecision } from "./session-decision-dock"
import { useChatStore } from "@/stores/chat"
import { useExternalElicitationStore } from "@/stores/agent/external-elicitation-store"
import { useAskUserStore } from "@/stores/agent/ask-user-store"
import { useLinkedDecisionStore } from "@/stores/chat/linked-decision-store"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key,
}))

jest.mock("@/components/ai-elements/code-block", () => ({
  CodeBlock: ({ code }: { code: string }) => <pre data-testid="code-block">{code}</pre>,
}))

const mockDeliver = jest.fn<Promise<void>, unknown[]>(async () => undefined)
const mockTargets: Record<string, { remoteDecisionId?: string }> = {}
jest.mock("@/lib/ai/agent/external/session/chat-decision-bridge", () => ({
  getExternalApprovalTarget: (requestId: string) => mockTargets[requestId],
  deliverExternalElicitation: (...args: unknown[]) => mockDeliver(...args),
}))

beforeEach(() => {
  useChatStore.getState().clear()
  useExternalElicitationStore.setState({ bySession: {} })
  useLinkedDecisionStore.setState({ bySession: {} })
  for (const id of Object.keys(mockTargets)) delete mockTargets[id]
  useAskUserStore.setState({ active: null, queue: [], dockedSessions: {} })
  jest.clearAllMocks()
})

function Probe({ sessionId }: { sessionId: string }) {
  const has = useSessionHasPendingDecision(sessionId)
  return <span data-testid="has-decision">{String(has)}</span>
}

describe("<SessionDecisionDock />", () => {
  it("renders nothing when the session has no pending decisions and claims ask_user dock on mount", () => {
    const view = render(<SessionDecisionDock sessionId="s1" respondToApproval={jest.fn()} />)
    expect(screen.queryByTestId("session-decision-dock")).toBeNull()
    expect(useAskUserStore.getState().dockedSessions.s1).toBe(1)
    view.unmount()
    expect(useAskUserStore.getState().dockedSessions.s1).toBeUndefined()
  })

  describe("a decision a notification named", () => {
    const push = (requestId: string, toolName: string) => {
      mockTargets[requestId] = { remoteDecisionId: `run-1:${requestId}` }
      useChatStore.getState().pushApproval({
        sessionId: "s1",
        requestId,
        toolUseID: `tu-${requestId}`,
        toolName,
        input: {},
      })
    }
    const tap = (id: string) =>
      act(() => useLinkedDecisionStore.getState().link("s1", `run-1:${id}`))

    it("shows the tapped approval first, marks it, and falls back to the queue after it", () => {
      push("one", "First")
      push("two", "Second")
      render(<SessionDecisionDock sessionId="s1" respondToApproval={jest.fn()} />)
      expect(screen.getByRole("heading")).toHaveTextContent("First")
      expect(screen.queryByTestId("dock-linked-badge")).toBeNull()

      tap("two")
      expect(screen.getByRole("heading")).toHaveTextContent("Second")
      expect(screen.getByTestId("dock-linked-badge")).toHaveTextContent("fromNotification")

      act(() => useChatStore.getState().clearApproval("two", "s1"))
      expect(screen.getByRole("heading")).toHaveTextContent("First")
      expect(screen.queryByTestId("dock-linked-badge")).toBeNull()
    })

    it("unfolds for a tap, and again for the next one", async () => {
      const user = userEvent.setup()
      push("one", "First")
      render(<SessionDecisionDock sessionId="s1" respondToApproval={jest.fn()} />)
      for (const _ of [1, 2]) {
        await user.click(screen.getByTestId("dock-collapse"))
        expect(screen.getByTestId("session-decision-dock")).toHaveAttribute("data-collapsed")
        tap("one")
        expect(screen.getByTestId("session-decision-dock")).not.toHaveAttribute("data-collapsed")
      }
    })

    it("puts a tapped question ahead of an older approval", () => {
      push("one", "First")
      useExternalElicitationStore.getState().push({
        chatSessionId: "s1",
        agentId: "a",
        remoteDecisionId: "run-1:form",
        request: {
          id: "form",
          sessionId: "ext",
          message: "Which branch?",
          requestedSchema: { type: "object", properties: {} },
        } as never,
      })
      render(<SessionDecisionDock sessionId="s1" respondToApproval={jest.fn()} />)
      expect(screen.getByTestId("session-decision-dock")).toHaveAttribute(
        "data-kind",
        "tool-approval"
      )
      tap("form")
      expect(screen.getByTestId("session-decision-dock")).toHaveAttribute(
        "data-kind",
        "elicitation"
      )
      expect(screen.getByTestId("dock-linked-badge")).toBeInTheDocument()
    })
  })

  it("renders a humanized MCP tool approval in the dock, supports collapse/expand, and answers it", async () => {
    const user = userEvent.setup()
    const respondToApproval = jest.fn(async () => undefined)
    useChatStore.getState().pushApproval({
      sessionId: "s1",
      requestId: "req-1",
      toolUseID: "tu-1",
      toolName: "mcp__cognia-plugin-tools__desktop_window_read",
      input: { findText: "AzureKiwiSample", slot: 2 },
    })

    render(
      <>
        <Probe sessionId="s1" />
        <SessionDecisionDock sessionId="s1" respondToApproval={respondToApproval} />
      </>
    )

    expect(screen.getByTestId("has-decision")).toHaveTextContent("true")
    expect(screen.getByTestId("session-decision-dock")).toHaveAttribute(
      "data-kind",
      "tool-approval"
    )
    expect(screen.getByText("Desktop Window Read")).toBeInTheDocument()
    expect(screen.getByText("sourcePluginTools")).toBeInTheDocument()
    expect(screen.getByTestId("approval-kv-preview")).toHaveTextContent("AzureKiwiSample")

    // Collapse into compact 1-line bar via button, expand back, then collapse via Escape
    expect(screen.getByTestId("session-decision-dock")).toHaveAttribute("data-tone", "warning")
    await user.click(screen.getByTestId("dock-collapse"))
    expect(screen.getByTestId("session-decision-dock")).toHaveAttribute("data-collapsed", "true")
    expect(screen.getByTestId("dock-quick-allow")).toBeInTheDocument()
    await user.click(screen.getByTestId("dock-expand"))
    expect(screen.getByTestId("approval-kv-preview")).toBeInTheDocument()
    fireEvent.keyDown(screen.getByTestId("session-decision-dock"), { key: "Escape" })
    expect(screen.getByTestId("session-decision-dock")).toHaveAttribute("data-collapsed", "true")
    await user.click(screen.getByTestId("dock-expand"))

    // Answer from the dock
    await user.click(screen.getByTestId("decision-allow"))
    expect(respondToApproval).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: "req-1" }),
      "allow"
    )
  })

  it("keeps an unsent denial reason through collapse and expansion", async () => {
    const user = userEvent.setup()
    const respond = jest.fn()
    useChatStore.getState().pushApproval({
      sessionId: "s1",
      requestId: "req-draft",
      toolUseID: "tu-draft",
      toolName: "Read",
      input: { file_path: "draft.md" },
    })
    render(<SessionDecisionDock sessionId="s1" respondToApproval={respond} />)
    await user.click(screen.getByRole("button", { name: "denyWithReason" }))
    await user.type(screen.getByRole("textbox", { name: "denyReasonLabel" }), "Use the public file")
    await user.click(screen.getByRole("button", { name: "collapseDock" }))
    expect(screen.queryByRole("textbox")).toBeNull()
    expect(screen.getByRole("button", { name: "expandDock" })).toHaveFocus()
    await user.keyboard("{Enter}")
    expect(screen.getByRole("button", { name: "collapseDock" })).toHaveFocus()
    expect(screen.getByRole("textbox", { name: "denyReasonLabel" })).toHaveValue(
      "Use the public file"
    )
    expect(respond).not.toHaveBeenCalled()
  })

  it("renders a session-bound ask_user prompt in the dock and resolves it by request id", async () => {
    const user = userEvent.setup()
    const resolve = jest.fn()
    useAskUserStore.setState({
      active: {
        id: "ask-1",
        sessionId: "s1",
        request: {
          question: "Which layout?",
          options: [
            { value: "fused", label: "Fused Deck" },
            { value: "modal", label: "Modal" },
          ],
          multiSelect: false,
          allowText: false,
        },
        resolve,
      },
      queue: [],
      dockedSessions: {},
    })

    render(<SessionDecisionDock sessionId="s1" respondToApproval={jest.fn()} />)
    expect(screen.getByTestId("session-decision-dock")).toHaveAttribute("data-kind", "ask-user")
    expect(screen.getByText("Which layout?")).toBeInTheDocument()

    await user.click(screen.getByLabelText("Fused Deck"))
    await user.click(screen.getByRole("button", { name: "collapseDock" }))
    expect(screen.getByRole("button", { name: "expandDock" })).toHaveFocus()
    await user.keyboard(" ")
    expect(screen.getByRole("button", { name: "collapseDock" })).toHaveFocus()
    await user.click(screen.getByRole("button", { name: "submit" }))
    expect(resolve).toHaveBeenCalledWith({ selected: ["fused"], text: "", cancelled: false })
  })

  it("renders an external-agent elicitation in the dock and delivers the response", async () => {
    const pending = {
      chatSessionId: "s1",
      agentId: "ext-1",
      request: {
        id: "el-1",
        mode: "form" as const,
        message: "Select target env",
        requestedSchema: {
          type: "object" as const,
          properties: { env: { type: "string" as const, title: "Env" } },
          required: ["env"],
        },
        raw: {},
      },
    }
    useExternalElicitationStore.getState().push(pending)

    render(<SessionDecisionDock sessionId="s1" respondToApproval={jest.fn()} />)
    expect(screen.getByTestId("session-decision-dock")).toHaveAttribute("data-kind", "elicitation")
    fireEvent.change(screen.getByLabelText("Env"), { target: { value: "staging" } })
    fireEvent.click(screen.getByRole("button", { name: "collapseDock" }))
    expect(screen.queryByRole("textbox", { name: "Env" })).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "expandDock" }))
    expect(screen.getByLabelText("Env")).toHaveValue("staging")
    await act(async () => {
      fireEvent.click(screen.getByTestId("decision-submit"))
    })
    expect(mockDeliver).toHaveBeenCalledWith(
      pending,
      { requestId: "el-1", action: "accept", content: { env: "staging" } },
      { strict: true }
    )
    expect(useExternalElicitationStore.getState().bySession.s1).toBeUndefined()
  })

  it("resets submitting state cleanly across consecutive external elicitations in the same session", async () => {
    const first = {
      chatSessionId: "s1",
      agentId: "ext-1",
      request: {
        id: "el-1",
        mode: "form" as const,
        message: "First question",
        requestedSchema: {
          type: "object" as const,
          properties: { env: { type: "string" as const, title: "Env" } },
          required: ["env"],
        },
        raw: {},
      },
    }
    const second = {
      chatSessionId: "s1",
      agentId: "ext-1",
      request: {
        id: "el-2",
        mode: "form" as const,
        message: "Second question",
        requestedSchema: {
          type: "object" as const,
          properties: { branch: { type: "string" as const, title: "Branch" } },
          required: ["branch"],
        },
        raw: {},
      },
    }
    useExternalElicitationStore.getState().push(first)
    useExternalElicitationStore.getState().push(second)

    render(<SessionDecisionDock sessionId="s1" respondToApproval={jest.fn()} />)
    fireEvent.change(screen.getByLabelText("Env"), { target: { value: "prod" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("decision-submit"))
    })

    expect(screen.getByText("Second question")).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText("Branch"), { target: { value: "main" } })
    expect(screen.getByTestId("decision-submit")).toBeEnabled()
    await act(async () => {
      fireEvent.click(screen.getByTestId("decision-submit"))
    })
    expect(mockDeliver).toHaveBeenCalledTimes(2)
    expect(mockDeliver).toHaveBeenLastCalledWith(
      second,
      { requestId: "el-2", action: "accept", content: { branch: "main" } },
      { strict: true }
    )
  })

  it("omits blind quick-allow on the collapsed bar for destructive, outbound, or embedded-elicitation asks", async () => {
    const user = userEvent.setup()
    useChatStore.getState().pushApproval({
      sessionId: "s1",
      requestId: "req-danger",
      toolUseID: "tu-danger",
      toolName: "bash",
      input: { command: "rm -rf /tmp/x" },
      toolAnnotations: { destructiveHint: true },
    })

    const { rerender } = render(
      <SessionDecisionDock sessionId="s1" respondToApproval={jest.fn()} />
    )
    await user.click(screen.getByTestId("dock-collapse"))
    expect(screen.queryByTestId("dock-quick-allow")).toBeNull()
    expect(screen.getByTestId("dock-quick-deny")).toBeInTheDocument()

    act(() => {
      useChatStore.getState().clearApproval("req-danger", "s1")
      useChatStore.getState().pushApproval({
        sessionId: "s1",
        requestId: "req-standing",
        toolUseID: "tu-standing",
        toolName: "bash",
        input: { command: "ls" },
        standingAllowOnly: true,
      })
    })
    if (screen.queryByTestId("dock-collapse")) await user.click(screen.getByTestId("dock-collapse"))
    expect(screen.queryByTestId("dock-quick-allow")).toBeNull()
    act(() => useChatStore.getState().clearApproval("req-standing", "s1"))

    // Embedded MCP elicitation inside tool approval must require expanding before answering
    act(() => {
      useChatStore.getState().clear()
      useChatStore.getState().pushApproval({
        sessionId: "s1",
        requestId: "req-elicit",
        toolUseID: "tu-elicit",
        toolName: "Runtime:Elicitation",
        input: {
          elicitation: {
            id: "e1",
            mode: "form",
            message: "Fill value",
            requestedSchema: {
              type: "object",
              properties: { token: { type: "string", title: "Token" } },
              required: ["token"],
            },
            raw: {},
          },
          content: {},
        },
      })
    })
    rerender(<SessionDecisionDock sessionId="s1" respondToApproval={jest.fn()} />)
    await user.type(screen.getByLabelText("Token"), "draft")
    await user.click(screen.getByTestId("dock-collapse"))
    expect(screen.queryByTestId("dock-quick-allow")).toBeNull()
    expect(screen.queryByTestId("dock-quick-deny")).toBeNull()
    expect(screen.getByTestId("dock-expand")).toBeInTheDocument()
    await user.click(screen.getByTestId("dock-expand"))
    expect(screen.getByLabelText("Token")).toHaveValue("draft")
  })
})
