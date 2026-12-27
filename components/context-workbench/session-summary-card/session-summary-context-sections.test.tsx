/** @jest-environment jsdom */
import { fireEvent, render, renderHook, screen } from "@testing-library/react"
import type { ChatSession } from "@cognia/agent-config-types"
import type { UIMessage } from "ai"

import {
  SummaryContextSection,
  SummaryEnvironmentSection,
  SummarySubagentsSection,
  useSummaryInspectionModel,
  type SummaryInspectionModel,
} from "./session-summary-context-sections"
import type { ContextBreakdown } from "@/lib/usage/context-breakdown"
import en from "@/i18n/messages/en/contextWorkbench.json"
import zh from "@/i18n/messages/zh-CN/contextWorkbench.json"

jest.mock("next-intl", () => ({
  useTranslations: (ns: string) => (key: string, values?: Record<string, unknown>) =>
    `${ns.split(".").at(-1)}.${key}${values ? JSON.stringify(values) : ""}`,
}))

jest.mock("@/components/chat/context-detail-panel", () => ({
  ContextDetailPanel: ({
    open,
    onOpenChange,
    breakdown,
  }: {
    open: boolean
    onOpenChange: (next: boolean) => void
    breakdown: ContextBreakdown
  }) => (
    <div data-testid="context-detail-panel-stub" data-open={String(open)}>
      <button type="button" onClick={() => onOpenChange(!open)}>
        toggle-breakdown
      </button>
      <span>groups:{breakdown.groups.length}</span>
    </div>
  ),
}))

jest.mock("@/components/chat/context-usage-indicator", () => ({
  CompactNowButton: ({ sessionId, turns }: { sessionId: string | null; turns?: number }) => (
    <button type="button" data-testid="compact-now-stub">
      compact:{sessionId}:{turns}
    </button>
  ),
}))

jest.mock("@/lib/data-hooks/context", () => ({
  useOptionalCharacter: () => ({ skillIds: ["skill-a"] }),
  useOptionalSkillsByIds: () => [{ id: "skill-a", name: "Streamdown" }],
}))

jest.mock("@/stores/chat", () => ({
  ...jest.requireActual("@/stores/chat"),
  useComposerEphemeralSkillIds: () => ["skill-b"],
}))

const mockUseAgentContextWindow = jest.fn(() => ({
  maxTokens: 128000,
  source: "cognia" as "cognia" | "native",
}))
jest.mock("@/components/chat/composer/hooks/use-agent-context-window", () => ({
  useAgentContextWindow: () => mockUseAgentContextWindow(),
}))

const mockUseSessionContextWindow = jest.fn()
jest.mock("@/hooks/chat/use-session-context-window", () => ({
  useSessionWindowModel: () => ({ modelId: "claude-sonnet-4-5", providerId: "anthropic" }),
  useSessionContextWindow: (input: unknown) => mockUseSessionContextWindow(input),
}))

const mockSandboxState = jest.fn(() => "os")
jest.mock("@/hooks/sandbox/use-chat-sandbox-state", () => ({
  useChatSandboxState: () => ({ state: mockSandboxState(), decidedByHost: false }),
}))

const sampleBreakdown: ContextBreakdown = {
  groups: [
    {
      id: "messages",
      key: "messages",
      tokens: 46200,
      fraction: 0.231,
      deferred: false,
      items: [],
      itemCount: 0,
    },
    {
      id: "mcp",
      key: "mcp",
      tokens: 12000,
      fraction: 0.06,
      deferred: false,
      items: [
        { label: "read_file", hint: "filesystem", tokens: 6000 },
        { label: "write_file", hint: "filesystem", tokens: 6000 },
      ],
      itemCount: 2,
    },
  ],
  free: {
    id: "free",
    key: "free",
    tokens: 117600,
    fraction: 0.588,
    deferred: false,
    items: [],
    itemCount: 0,
  },
  usedTokens: 82400,
  maxTokens: 200000,
  source: "live",
  denominator: "window",
}

const sampleModel: SummaryInspectionModel = {
  breakdown: sampleBreakdown,
  used: 82400,
  max: 200000,
  reported: true,
  fraction: 0.412,
  costUsd: 0.042,
  autoCompactThreshold: 0.835,
  compactionSupported: true,
  assistantTurns: 3,
  subagentTotal: 2,
  subagentRunning: 1,
  activeSkillRefs: [
    { id: "skill-a", source: "character", inert: false },
    { id: "skill-b", source: "ephemeral", inert: false },
  ],
  mcpServers: [{ name: "filesystem", count: 2 }],
  mcpCount: 1,
  sandbox: "os",
  hasEnvironmentContent: true,
}

const session = {
  id: "s1",
  title: "Perf",
  characterId: "char-1",
  createdAt: 1,
} as unknown as ChatSession

beforeEach(() => {
  jest.clearAllMocks()
  mockUseAgentContextWindow.mockReturnValue({ maxTokens: 128000, source: "cognia" })
  mockUseSessionContextWindow.mockReturnValue({
    win: { used: 82400, max: 200000, reported: true },
    breakdown: sampleBreakdown,
    compaction: { threshold: null, enabled: false, source: "sdk" },
    agentOwned: false,
    assistantTurns: 2,
    refresh: jest.fn(),
  })
})

describe("useSummaryInspectionModel", () => {
  it("passes preferOverrideMaxTokens only for cognia-sourced windows, preserves manual compact when auto-compact is off, and counts subagents across all turns", () => {
    const multiTurnMessages = [
      {
        id: "m1",
        role: "assistant",
        parts: [
          {
            type: "subagent",
            subagentId: "scout",
            runId: "r1",
            status: "completed",
          },
        ],
      },
      { id: "m2", role: "user", parts: [{ type: "text", text: "Follow up" }] },
      {
        id: "m3",
        role: "assistant",
        parts: [
          {
            type: "subagent",
            subagentId: "worker",
            runId: "r2",
            status: "running",
          },
        ],
      },
    ] as unknown as UIMessage[]

    const { result } = renderHook(() =>
      useSummaryInspectionModel(session, multiTurnMessages, "streaming")
    )

    expect(mockUseSessionContextWindow).toHaveBeenCalledWith(
      expect.objectContaining({
        overrideMaxTokens: 128000,
        preferOverrideMaxTokens: true,
      })
    )
    // Auto-compaction is off, but manual compaction remains supported because !agentOwned
    expect(result.current.compactionSupported).toBe(true)
    // Counts subagents from BOTH turn 1 and turn 2
    expect(result.current.subagentTotal).toBe(2)
    expect(result.current.subagentRunning).toBe(1)
    expect(result.current.hasEnvironmentContent).toBe(true)

    mockUseAgentContextWindow.mockReturnValue({ maxTokens: 128000, source: "native" })
    renderHook(() => useSummaryInspectionModel(session, multiTurnMessages, "idle"))
    expect(mockUseSessionContextWindow).toHaveBeenLastCalledWith(
      expect.objectContaining({ preferOverrideMaxTokens: false })
    )
  })
})

describe("where the chat's commands run", () => {
  it.each(["os", "container", "microvm", "cua-desktop", "off", "external", "ssh", "host"] as const)(
    "names '%s' in both languages",
    (sandbox) => {
      render(
        <SummaryEnvironmentSection
          model={{ ...sampleModel, sandbox }}
          onManageSources={jest.fn()}
        />
      )
      const label = screen.getByText(`summaryCard.envSandbox.${sandbox}`)
      const isolated = ["os", "container", "microvm"].includes(sandbox)
      expect(label).toHaveClass(isolated ? "text-success" : "text-muted-foreground")
      for (const locale of [en, zh]) {
        expect(locale.summaryCard.envSandbox[sandbox]).toBeTruthy()
      }
    }
  )

  // The label once said what this device is able to isolate, so a chat with
  // its sandbox off read "OS Sandbox" on every Mac.
  it("comes from the chat, not from what this device can isolate", () => {
    mockSandboxState.mockReturnValue("off")
    const { result } = renderHook(() => useSummaryInspectionModel(session, [], "idle"))
    expect(result.current.sandbox).toBe("off")
    mockSandboxState.mockReturnValue("os")
  })
})

describe("SummaryContextSection", () => {
  it("expands ContextDetailPanel by default in dock mode and renders CompactNowButton", () => {
    render(<SummaryContextSection sessionId="s1" model={sampleModel} mode="dock" />)
    expect(screen.getByTestId("context-detail-panel-stub")).toHaveAttribute("data-open", "true")
    expect(screen.getByTestId("compact-now-stub")).toHaveTextContent("compact:s1:3")
    expect(screen.getByTestId("summary-row-context")).toHaveTextContent("41%")
    expect(screen.getByTestId("summary-row-context")).toHaveTextContent("$0.042")
  })

  it("starts collapsed in popover mode and keeps CompactNowButton reachable when breakdown has no rows", () => {
    const emptyBreakdownModel: SummaryInspectionModel = {
      ...sampleModel,
      breakdown: { ...sampleBreakdown, groups: [], free: null },
    }
    const { rerender } = render(
      <SummaryContextSection sessionId="s1" model={sampleModel} mode="popover" />
    )
    expect(screen.getByTestId("context-detail-panel-stub")).toHaveAttribute("data-open", "false")
    expect(screen.queryByTestId("compact-now-stub")).toBeNull()

    fireEvent.click(screen.getByText("toggle-breakdown"))
    expect(screen.getByTestId("context-detail-panel-stub")).toHaveAttribute("data-open", "true")
    expect(screen.getByTestId("compact-now-stub")).toBeInTheDocument()

    // Even when collapsed, empty breakdown exposes CompactNowButton directly
    rerender(<SummaryContextSection sessionId="s1" model={emptyBreakdownModel} mode="popover" />)
    expect(screen.getByTestId("compact-now-stub")).toBeInTheDocument()
  })

  it("shows em-dash instead of 0% when occupancy is unreported even if breakdown groups exist", () => {
    const unreportedModel: SummaryInspectionModel = {
      ...sampleModel,
      reported: false,
      used: 0,
      fraction: 0,
      costUsd: 0,
    }
    render(<SummaryContextSection sessionId="s1" model={unreportedModel} mode="dock" />)
    const row = screen.getByTestId("summary-row-context")
    expect(row).toHaveTextContent("—")
    expect(row).not.toHaveTextContent("0%")
  })
})

describe("SummarySubagentsSection", () => {
  it("displays running count and routes to the run-context panel on click", () => {
    const onOpen = jest.fn()
    render(<SummarySubagentsSection total={2} running={1} onOpenRunContext={onOpen} />)
    expect(screen.getByTestId("summary-row-subagents")).toHaveTextContent(
      'summaryCard.subagentsRunning{"count":1}'
    )
    fireEvent.click(screen.getByTestId("summary-row-subagents"))
    expect(onOpen).toHaveBeenCalledTimes(1)
  })
})

describe("SummaryEnvironmentSection", () => {
  it("shows OS Sandbox status, skill/MCP summary, and expands inline details", () => {
    const onManage = jest.fn()
    render(<SummaryEnvironmentSection model={sampleModel} onManageSources={onManage} />)
    const section = screen.getByTestId("summary-row-environment")
    expect(section).toHaveTextContent("summaryCard.envSandbox.os")
    expect(section).toHaveTextContent('summaryCard.envSummary{"skills":2,"mcp":1}')

    fireEvent.click(screen.getByTestId("summary-env-toggle"))
    expect(screen.getByText("Streamdown")).toBeInTheDocument()
    expect(screen.getByText("filesystem")).toBeInTheDocument()
    fireEvent.click(screen.getByText("summaryCard.addSource"))
    expect(onManage).toHaveBeenCalledTimes(1)
  })
})
