/**
 * @jest-environment jsdom
 */
import React from "react"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { UIMessage } from "ai"
import {
  CompactNowButton,
  ContextTurnSummary,
  ContextUsageIndicator,
  ContextWindowHeader,
  UsageRow,
} from "./context-usage-indicator"
import type { SessionUsageTotals } from "@/lib/usage/context-usage"
import { useChatStore } from "@/stores/chat"
import { useSessionContextStore } from "@/stores/chat/session-context-store"
import { useSettingsStore } from "@/stores/settings"
import { compactSession } from "@/lib/ai/agent/execution/sidecar-client"
import { ChatScopeProvider } from "@/components/chat/chat-scope-provider"
import {
  __resetConversationFocusForTesting,
  registerConversationFocusHandler,
} from "@/lib/chat/conversation-focus"

// Echo translation keys (with params appended) so assertions stay stable.
jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, params?: Record<string, unknown>) =>
    params ? `${key}:${JSON.stringify(params)}` : key,
}))

jest.mock("@/lib/ai/agent/execution/sidecar-client", () => ({
  compactSession: jest.fn().mockResolvedValue(undefined),
}))

jest.mock("sonner", () => ({ toast: { error: jest.fn(), success: jest.fn() } }))
import { toast } from "sonner"
const toastErrorMock = toast.error as unknown as jest.Mock

const mockedCompact = compactSession as unknown as jest.Mock

/** The focused conversation every single-pane case below measures. */
const SID = "s-active"

const assistantWithUsage = (id: string, usage: Record<string, number>): UIMessage =>
  ({
    id,
    role: "assistant",
    parts: [{ type: "text", text: "hi" }],
    metadata: { usage },
  }) as unknown as UIMessage

describe("ContextUsageIndicator", () => {
  beforeEach(() => {
    useChatStore.getState().clear()
    useChatStore.getState().setActiveSession(SID)
    useSettingsStore.setState({ settings: undefined as never })
  })

  it("always renders (0 used) for a fresh session with no usage", () => {
    render(<ContextUsageIndicator sessionId={SID} modelId="claude-sonnet-4-6" />)
    const node = screen.getByTestId("context-usage-indicator")
    expect(node).toHaveAttribute("data-used-tokens", "0")
    // Sonnet 4.6 is the 1M tier.
    expect(node).toHaveAttribute("data-max-tokens", "1000000")
  })

  it("sums the latest turn incl. cacheCreation against the model window", () => {
    act(() => {
      useChatStore.getState().replaceMessages([
        assistantWithUsage("a-1", { inputTokens: 100, outputTokens: 50 }),
        assistantWithUsage("a-2", {
          inputTokens: 200,
          outputTokens: 100,
          cacheReadInputTokens: 20,
          cacheCreationInputTokens: 30,
        }),
      ])
    })
    render(<ContextUsageIndicator sessionId={SID} modelId="claude-sonnet-4-6" />)
    const node = screen.getByTestId("context-usage-indicator")
    // 200 + 100 + 20 + 30 = 350
    expect(node).toHaveAttribute("data-used-tokens", "350")
    expect(node).toHaveAttribute("data-max-tokens", "1000000")
  })

  it("exposes the whole-session billed token total, distinct from window occupancy", () => {
    act(() => {
      useChatStore.getState().replaceMessages([
        assistantWithUsage("a-1", { inputTokens: 100, outputTokens: 50 }),
        assistantWithUsage("a-2", {
          inputTokens: 200,
          outputTokens: 100,
          cacheReadInputTokens: 20,
          cacheCreationInputTokens: 30,
        }),
      ])
    })
    render(<ContextUsageIndicator sessionId={SID} modelId="claude-sonnet-4-6" />)
    const node = screen.getByTestId("context-usage-indicator")
    // Window = latest turn only (350); session = both turns billed (500).
    expect(node).toHaveAttribute("data-used-tokens", "350")
    expect(node).toHaveAttribute("data-session-tokens", "500")
  })

  it("skips re-rendering on message-array swaps that leave the usage signature unchanged", () => {
    const msgs = [assistantWithUsage("a-1", { inputTokens: 100, outputTokens: 50 })]
    act(() => {
      useChatStore.getState().replaceMessages(msgs)
    })
    const onRender = jest.fn()
    render(
      <React.Profiler id="ctx" onRender={onRender}>
        <ContextUsageIndicator sessionId={SID} modelId="claude-sonnet-4-6" />
      </React.Profiler>
    )
    const commitsAfterMount = onRender.mock.calls.length
    // Simulate streaming text-delta commits: fresh array ref + fresh trailing
    // message object, but same length and same `metadata.usage` reference —
    // exactly what `appendDelta` produces per token frame.
    act(() => {
      useChatStore.getState().replaceMessages([{ ...msgs[0]! }])
    })
    act(() => {
      useChatStore.getState().replaceMessages([{ ...msgs[0]! }])
    })
    expect(onRender.mock.calls.length).toBe(commitsAfterMount)
    // A real usage change (turn boundary) still refreshes the read-out.
    act(() => {
      useChatStore
        .getState()
        .replaceMessages([assistantWithUsage("a-1", { inputTokens: 200, outputTokens: 80 })])
    })
    expect(screen.getByTestId("context-usage-indicator")).toHaveAttribute("data-used-tokens", "280")
  })

  it("respects an explicit maxTokens override", () => {
    act(() => {
      useChatStore
        .getState()
        .replaceMessages([assistantWithUsage("a-1", { inputTokens: 10, outputTokens: 5 })])
    })
    render(<ContextUsageIndicator sessionId={SID} modelId="claude-sonnet-4-6" maxTokens={4096} />)
    const node = screen.getByTestId("context-usage-indicator")
    expect(node).toHaveAttribute("data-max-tokens", "4096")
    expect(node).toHaveAttribute("data-used-tokens", "15")
  })

  it("keeps an overflow-only turn below critical and marks its actual guard", () => {
    jest.useFakeTimers()
    try {
      act(() => {
        useChatStore
          .getState()
          .replaceMessages([
            assistantWithUsage("late", { contextTokens: 90000, autoCompactThreshold: 0.97 }),
          ])
      })
      const { container } = render(<ContextUsageIndicator sessionId={SID} maxTokens={100000} />)
      expect(container.querySelector("button")?.className).not.toContain("text-destructive")
      fireEvent.pointerEnter(screen.getByTestId("context-trigger"))
      act(() => jest.advanceTimersByTime(500))
      expect(screen.getByText(/compactThreshold:/)).toHaveTextContent("97%")
    } finally {
      jest.useRealTimers()
    }
  })

  it("tints the trigger red when over the auto-compact threshold", () => {
    act(() => {
      useChatStore.getState().replaceMessages([assistantWithUsage("a-1", { inputTokens: 190_000 })])
    })
    const { container } = render(
      <ContextUsageIndicator sessionId={SID} modelId="claude-sonnet-4-5" />
    ) // 200k window
    const button = container.querySelector("button")
    expect(button?.className).toContain("text-destructive")
  })

  it("applies the green tint when the window is mostly empty", () => {
    act(() => {
      useChatStore.getState().replaceMessages([assistantWithUsage("a-1", { inputTokens: 1000 })])
    })
    const { container } = render(
      <ContextUsageIndicator sessionId={SID} modelId="claude-sonnet-4-5" />
    )
    const button = container.querySelector("button")
    expect(button?.className).toContain("text-success-ink")
  })

  it("backfills an estimated session cost when the SDK reports none (non-Anthropic path)", () => {
    act(() => {
      useChatStore
        .getState()
        .replaceMessages([assistantWithUsage("a-1", { inputTokens: 10_000, outputTokens: 5_000 })])
    })
    // gpt-4o carries no SDK total_cost_usd on the ai-sdk path, but it is priced.
    render(<ContextUsageIndicator sessionId={SID} modelId="gpt-4o" providerId="openai" />)
    const node = screen.getByTestId("context-usage-indicator")
    expect(Number(node.getAttribute("data-session-cost"))).toBeGreaterThan(0)
  })

  it("sizes the window from a custom provider's declared context length", () => {
    useSettingsStore.setState({
      settings: {
        customProviders: [
          { id: "cp", customModelMetadata: { big: { id: "big", contextLength: 500_000 } } },
        ],
      } as never,
    })
    act(() => {
      useChatStore.getState().replaceMessages([assistantWithUsage("a-1", { inputTokens: 100 })])
    })
    render(<ContextUsageIndicator sessionId={SID} modelId="big" providerId="cp" />)
    const node = screen.getByTestId("context-usage-indicator")
    // Without the override, "big" is unknown → 128k default; the custom
    // metadata lifts it to 500k.
    expect(node).toHaveAttribute("data-max-tokens", "500000")
  })

  it("waits for a deliberate hover before opening the card", () => {
    jest.useFakeTimers()
    try {
      render(<ContextUsageIndicator sessionId={SID} modelId="claude-sonnet-4-6" />)
      const trigger = screen.getByTestId("context-trigger")
      fireEvent.pointerEnter(trigger)
      // A pointer sweeping across the toolbar must not flash the card.
      act(() => jest.advanceTimersByTime(499))
      expect(trigger).toHaveAttribute("data-state", "closed")
      act(() => jest.advanceTimersByTime(1))
      expect(trigger).toHaveAttribute("data-state", "open")
    } finally {
      jest.useRealTimers()
    }
  })
})

// A split view mounts one composer (and one indicator) per pane, but the
// top-level `messages` / `activeSessionId` are the FOCUSED pane's projection.
// Reading them made the unfocused pane show — and compact — the other one.
describe("ContextUsageIndicator — split view", () => {
  const SPLIT = "s-split"

  beforeEach(() => {
    mockedCompact.mockClear()
    const chat = useChatStore.getState()
    chat.clear()
    chat.setActiveSession(SID)
    chat.replaceMessages([assistantWithUsage("a-focused", { inputTokens: 111 })])
    chat.setSessionMessages(SPLIT, [assistantWithUsage("a-split", { inputTokens: 222 })])
    useSettingsStore.setState({ settings: undefined as never })
  })

  it("measures its own session's history, not the focused one", () => {
    expect(useChatStore.getState().activeSessionId).toBe(SID)
    render(
      <>
        <ContextUsageIndicator sessionId={SPLIT} modelId="claude-sonnet-4-6" maxTokens={1000} />
        <ContextUsageIndicator sessionId={SID} modelId="claude-sonnet-4-6" maxTokens={1000} />
      </>
    )
    const [split, focused] = screen.getAllByTestId("context-usage-indicator")
    expect(split).toHaveAttribute("data-used-tokens", "222")
    expect(split).toHaveAttribute("data-session-tokens", "222")
    expect(focused).toHaveAttribute("data-used-tokens", "111")
    expect(focused).toHaveAttribute("data-session-tokens", "111")
  })

  it("follows its own session's new turns and ignores the focused session's", () => {
    render(<ContextUsageIndicator sessionId={SPLIT} modelId="claude-sonnet-4-6" />)
    const node = screen.getByTestId("context-usage-indicator")
    act(() => {
      useChatStore
        .getState()
        .replaceMessages([assistantWithUsage("a-focused-2", { inputTokens: 999 })])
    })
    expect(node).toHaveAttribute("data-used-tokens", "222")
    act(() => {
      useChatStore
        .getState()
        .appendSessionMessage(SPLIT, assistantWithUsage("a-split-2", { inputTokens: 333 }))
    })
    expect(node).toHaveAttribute("data-used-tokens", "333")
  })

  it("re-reads when the pane is rebound to another session", () => {
    const { rerender } = render(
      <ContextUsageIndicator sessionId={SPLIT} modelId="claude-sonnet-4-6" />
    )
    const node = screen.getByTestId("context-usage-indicator")
    expect(node).toHaveAttribute("data-used-tokens", "222")
    rerender(<ContextUsageIndicator sessionId={SID} modelId="claude-sonnet-4-6" />)
    expect(node).toHaveAttribute("data-used-tokens", "111")
  })

  it("measures nothing without a conversation rather than borrowing the focused one", () => {
    render(<ContextUsageIndicator sessionId={null} modelId="claude-sonnet-4-6" />)
    const node = screen.getByTestId("context-usage-indicator")
    expect(node).toHaveAttribute("data-used-tokens", "0")
    expect(node).toHaveAttribute("data-session-tokens", "0")
  })

  it("compacts its own session, not the focused one", () => {
    jest.useFakeTimers()
    try {
      render(<ContextUsageIndicator sessionId={SPLIT} modelId="claude-sonnet-4-6" />)
      fireEvent.pointerEnter(screen.getByTestId("context-trigger"))
      act(() => jest.advanceTimersByTime(500))
      fireEvent.click(screen.getByTestId("compact-now-button"))
      expect(mockedCompact).toHaveBeenCalledWith(SPLIT)
      expect(mockedCompact).not.toHaveBeenCalledWith(SID)
    } finally {
      jest.useRealTimers()
    }
  })
})

describe("ContextWindowHeader", () => {
  it("renders the fill bar, level, threshold marker and compact label", () => {
    render(<ContextWindowHeader fraction={0.5} level="warn" used={100_000} max={200_000} />)
    const bar = screen.getByTestId("context-window-bar")
    expect(bar).toHaveAttribute("data-level", "warn")
    expect(screen.getByTestId("context-compact-marker")).toBeInTheDocument()
    // Compact-threshold label carries the 83.5% interpolation.
    expect(screen.getByText(/compactThreshold:/)).toBeInTheDocument()
  })

  it("uses the crit fill class at full occupancy", () => {
    const { container } = render(
      <ContextWindowHeader fraction={1} level="crit" used={200_000} max={200_000} />
    )
    const fill = container.querySelector('[data-testid="context-window-bar"] > div')
    expect(fill?.className).toContain("bg-destructive")
  })

  it("says the occupancy is unknown rather than drawing an empty window", () => {
    render(
      <ContextWindowHeader
        title="Context window"
        fraction={0}
        level="ok"
        used={0}
        max={200_000}
        reported={false}
      />
    )
    const bar = screen.getByTestId("context-window-bar")
    expect(bar).toHaveAttribute("data-reported", "false")
    // No fill, no threshold marker, and no "0%" claim anywhere.
    expect(bar.querySelector("div")).toBeNull()
    expect(screen.queryByTestId("context-compact-marker")).toBeNull()
    expect(screen.queryByText("0%")).toBeNull()
    expect(screen.getAllByText("—").length).toBeGreaterThan(0)
  })

  it("places the compact marker at the threshold the runtime actually reported", () => {
    render(
      <ContextWindowHeader
        title="Context window"
        fraction={0.5}
        level="ok"
        used={100_000}
        max={200_000}
        compaction={{ threshold: 0.92, enabled: true, source: "sdk" }}
      />
    )
    expect(screen.getByTestId("context-compact-marker")).toHaveStyle({ left: "92%" })
    expect(screen.getByText(/compactThreshold:/)).toHaveTextContent("92%")
  })

  it("drops the marker and names the owner when compaction is not ours", () => {
    render(
      <ContextWindowHeader
        title="Context window"
        fraction={0.5}
        level="ok"
        used={100_000}
        max={200_000}
        compaction={{ threshold: null, enabled: false, source: "agent-owned" }}
      />
    )
    expect(screen.queryByTestId("context-compact-marker")).toBeNull()
    expect(screen.getByText("compactAgentOwned")).toBeInTheDocument()
  })

  it("keeps the built-in sidecar threshold for callers that pass no policy", () => {
    render(<ContextWindowHeader fraction={0.5} level="warn" used={100_000} max={200_000} />)
    expect(screen.getByTestId("context-compact-marker")).toHaveStyle({ left: "83.5%" })
  })

  it("leads with the heading and a level-tinted percentage when titled", () => {
    render(
      <ContextWindowHeader
        title="Context window"
        fraction={0.5}
        level="warn"
        used={100_000}
        max={200_000}
      />
    )
    expect(screen.getByText("Context window")).toBeInTheDocument()
    const pct = screen.getByText("50%")
    expect(pct.className).toContain("text-warning-ink")
    // The window size moves under the bar so the heading can own the top row.
    expect(screen.getByText("100K / 200K")).toBeInTheDocument()
  })

  it("uses the ok fill class when nearly empty", () => {
    const { container } = render(
      <ContextWindowHeader fraction={0.05} level="ok" used={10_000} max={200_000} />
    )
    const fill = container.querySelector('[data-testid="context-window-bar"] > div')
    expect(fill?.className).toContain("bg-success")
  })
})

describe("UsageRow", () => {
  it("renders a label / value pair", () => {
    render(<UsageRow label="Input" slot={<span>123</span>} />)
    expect(screen.getByText("Input")).toBeInTheDocument()
    expect(screen.getByText("123")).toBeInTheDocument()
  })
})

describe("CompactNowButton", () => {
  beforeEach(() => mockedCompact.mockClear())

  it("requests compaction for the active session on click", () => {
    render(<CompactNowButton sessionId="s1" usedTokens={5000} />)
    fireEvent.click(screen.getByTestId("compact-now-button"))
    expect(mockedCompact).toHaveBeenCalledWith("s1")
  })

  it("uses the pane-owned handle control when the chat scope matches", () => {
    const compact = jest.fn(async () => undefined)
    render(
      <ChatScopeProvider sessionId="s1" compact={compact}>
        <CompactNowButton sessionId="s1" usedTokens={5000} />
      </ChatScopeProvider>
    )
    fireEvent.click(screen.getByTestId("compact-now-button"))
    expect(compact).toHaveBeenCalledTimes(1)
    expect(mockedCompact).not.toHaveBeenCalled()
  })

  it("is disabled with no active session", () => {
    render(<CompactNowButton sessionId={null} usedTokens={5000} />)
    const btn = screen.getByTestId("compact-now-button")
    expect(btn).toBeDisabled()
    fireEvent.click(btn)
    expect(mockedCompact).not.toHaveBeenCalled()
  })

  it("is disabled when the runtime owns its own compaction", () => {
    render(<CompactNowButton sessionId="s1" usedTokens={5000} supported={false} />)
    const btn = screen.getByTestId("compact-now-button")
    expect(btn).toBeDisabled()
    fireEvent.click(btn)
    expect(mockedCompact).not.toHaveBeenCalled()
  })

  it("is disabled when the window is empty", () => {
    render(<CompactNowButton sessionId="s1" usedTokens={0} />)
    expect(screen.getByTestId("compact-now-button")).toBeDisabled()
  })

  // A disabled button alone was a silent no-op to a tap on a phone.
  // An attribute, not a test id: the chrome budget counts leaf test ids as
  // controls, and this line is prose.
  const hint = () => document.querySelector("[data-compact-now-hint]")

  it("says why when the conversation has nothing to compact yet", () => {
    const { rerender } = render(<CompactNowButton sessionId="s1" usedTokens={0} turns={0} />)
    expect(screen.getByTestId("compact-now-button")).toBeDisabled()
    expect(hint()).toHaveTextContent("compactNothingYet")

    rerender(<CompactNowButton sessionId={null} usedTokens={0} />)
    expect(hint()).toBeInTheDocument()

    rerender(<CompactNowButton sessionId="s1" usedTokens={5000} turns={3} />)
    expect(hint()).toBeNull()
  })

  it("leaves the agent-owned case to the header, without the hint", () => {
    render(<CompactNowButton sessionId={null} usedTokens={0} supported={false} />)
    expect(hint()).toBeNull()
  })

  it("reports a compaction request that fails instead of dropping it", async () => {
    toastErrorMock.mockClear()
    mockedCompact.mockRejectedValueOnce(new Error("no_active_session"))
    render(<CompactNowButton sessionId="s1" usedTokens={5000} turns={2} />)
    fireEvent.click(screen.getByTestId("compact-now-button"))
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith('compactFailed:{"reason":"no_active_session"}')
    )
  })
})

describe("ContextUsageIndicator — SDK-authoritative usage", () => {
  beforeEach(() => {
    useChatStore.getState().clear()
    useChatStore.getState().setActiveSession(SID)
    useSettingsStore.setState({ settings: undefined as never })
  })

  it("prefers the SDK window size + occupancy over the message estimate", () => {
    // A message estimate that would otherwise size the window to 1M / 350 used.
    act(() => {
      useChatStore
        .getState()
        .replaceMessages([assistantWithUsage("a-1", { inputTokens: 200, outputTokens: 150 })])
    })
    render(
      <ContextUsageIndicator
        sessionId={SID}
        modelId="claude-sonnet-4-6"
        sdkUsage={{ totalTokens: 4200, maxTokens: 8000, percentage: 0.525 }}
      />
    )
    const node = screen.getByTestId("context-usage-indicator")
    // SDK values win — not the catalog 1M window or the 350-token estimate.
    expect(node).toHaveAttribute("data-used-tokens", "4200")
    expect(node).toHaveAttribute("data-max-tokens", "8000")
  })

  it("shows the trigger as unknown, not 0%, when nothing reported usage", () => {
    render(<ContextUsageIndicator sessionId={SID} modelId="claude-sonnet-4-6" />)
    const trigger = screen.getByTestId("context-trigger")
    expect(trigger).toHaveAttribute("data-reported", "false")
    expect(trigger).toHaveTextContent("—")
    expect(trigger).not.toHaveTextContent("0%")
    expect(screen.getByTestId("context-ring")).toHaveAttribute("data-muted", "true")
  })

  // Fold tier 4 is the last rung on the ladder: the read-out narrows to the
  // ring alone. The percentage still lands in the aria-label — and one click
  // away in the panel.
  it("shrinks to the bare ring when the toolbar fold tier is out of label room", () => {
    act(() => {
      useChatStore
        .getState()
        .replaceMessages([assistantWithUsage("a-1", { inputTokens: 200, outputTokens: 100 })])
    })
    render(<ContextUsageIndicator sessionId={SID} modelId="claude-sonnet-4-6" ringOnly />)
    const trigger = screen.getByTestId("context-trigger")
    expect(trigger).not.toHaveTextContent("%")
    expect(screen.getByTestId("context-ring")).toBeInTheDocument()
    expect(trigger.getAttribute("aria-label")).toContain("contextUsageAria")
  })

  it("sizes the window from the window the external agent itself reported", () => {
    act(() => {
      useChatStore
        .getState()
        .replaceMessages([
          assistantWithUsage("a-1", { contextTokens: 136_000, contextWindow: 272_000 }),
        ])
    })
    render(<ContextUsageIndicator sessionId={SID} modelId="claude-sonnet-4-6" />)
    const node = screen.getByTestId("context-usage-indicator")
    // Not the catalog's 1M guess for the session model.
    expect(node).toHaveAttribute("data-max-tokens", "272000")
    expect(node).toHaveAttribute("data-used-tokens", "136000")
  })

  it("updates a selected gateway window without reusing the previous model's capacity", () => {
    useChatStore
      .getState()
      .replaceMessages([assistantWithUsage("reply", { inputTokens: 100, contextWindow: 64_000 })])
    const { rerender } = render(
      <ContextUsageIndicator sessionId={SID} selectedModelContextWindow={64_000} />
    )
    const node = screen.getByTestId("context-usage-indicator")
    expect(node).toHaveAttribute("data-max-tokens", "64000")
    rerender(<ContextUsageIndicator sessionId={SID} selectedModelContextWindow={1_000_000} />)
    expect(node).toHaveAttribute("data-max-tokens", "1000000")
    expect(node).toHaveAttribute("data-used-tokens", "100")
  })

  it("never claims the sidecar's compaction policy over an external turn", () => {
    act(() => {
      useChatStore.getState().replaceMessages([
        {
          id: "a-1",
          role: "assistant",
          parts: [{ type: "text", text: "hi" }],
          metadata: {
            run: { providerId: "external" },
            usage: { contextTokens: 136_000, contextWindow: 272_000 },
          },
        } as unknown as UIMessage,
      ])
    })
    render(<ContextUsageIndicator sessionId={SID} modelId="claude-sonnet-4-6" />)
    const node = screen.getByTestId("context-usage-indicator")
    expect(node).toHaveAttribute("data-compaction", "agent-owned")
    expect(node).toHaveAttribute("data-window-source", "agent")
  })

  it("uses the built-in threshold for a turn the sidecar ran", () => {
    act(() => {
      useChatStore
        .getState()
        .replaceMessages([assistantWithUsage("a-1", { inputTokens: 100, outputTokens: 20 })])
    })
    render(<ContextUsageIndicator sessionId={SID} modelId="claude-sonnet-4-6" />)
    expect(screen.getByTestId("context-usage-indicator")).toHaveAttribute(
      "data-compaction",
      "builtin"
    )
  })

  it("falls back to the estimate when no SDK snapshot is supplied", () => {
    render(<ContextUsageIndicator sessionId={SID} modelId="claude-sonnet-4-6" sdkUsage={null} />)
    const node = screen.getByTestId("context-usage-indicator")
    expect(node).toHaveAttribute("data-max-tokens", "1000000")
  })

  it("routes View full usage to ConversationFocus when a dock focus host is mounted", async () => {
    const handler = jest.fn()
    const release = registerConversationFocusHandler(handler)
    try {
      render(<ContextUsageIndicator sessionId={SID} modelId="claude-sonnet-4-6" />)
      fireEvent.focus(screen.getByTestId("context-trigger"))
      const btn = await screen.findByTestId("context-usage-open-full", {}, { timeout: 2000 })
      fireEvent.click(btn)
      expect(handler).toHaveBeenCalledWith(SID, { kind: "session-usage" })
      await waitFor(() =>
        expect(screen.queryByTestId("context-usage-open-full")).not.toBeInTheDocument()
      )
    } finally {
      release()
      __resetConversationFocusForTesting()
    }
  })
})

const totals = (over: Partial<SessionUsageTotals> = {}): SessionUsageTotals => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheCreationInputTokens: 0,
  cacheReadInputTokens: 0,
  totalCostUsd: 0,
  turns: 0,
  ...over,
})

describe("ContextTurnSummary", () => {
  it("keeps a value in every row before the first reply lands", () => {
    render(<ContextTurnSummary usage={null} session={totals()} />)
    // The regression: these three rows used to render a label with an empty
    // column next to it whenever the token count was zero/absent.
    for (const label of ["usageInput", "usageOutput", "usageCached"]) {
      const row = screen.getByText(label).parentElement
      expect(row?.textContent).toBe(`${label}—`)
    }
    expect(screen.getByText("noUsageYet")).toBeInTheDocument()
    expect(screen.getByTestId("session-total")).toHaveTextContent("—")
  })

  it("renders a measured zero as 0, not as unknown", () => {
    render(
      <ContextTurnSummary
        usage={{ inputTokens: 120, outputTokens: 0 }}
        session={totals({ inputTokens: 120, turns: 1 })}
      />
    )
    expect(screen.getByText("usageOutput").parentElement?.textContent).toBe("usageOutput0")
    expect(screen.getByText("usageInput").parentElement?.textContent).toContain("120")
  })

  it("prints an absent field as unknown even when a sibling field is present", () => {
    // ACP reports occupancy with no prompt/completion split; rendering the
    // missing halves as 0 would claim the turn spent nothing.
    render(
      <ContextTurnSummary
        usage={{ contextTokens: 136_000, contextWindow: 272_000 }}
        session={totals({ turns: 1 })}
        assistantTurns={1}
      />
    )
    for (const label of ["usageInput", "usageOutput", "usageCached"]) {
      expect(screen.getByText(label).parentElement?.textContent).toBe(`${label}—`)
    }
    expect(screen.getByTestId("session-total")).toHaveTextContent("—")
  })

  it("sums cache reads and cache writes into the cached row", () => {
    render(
      <ContextTurnSummary
        usage={{ cacheReadInputTokens: 1_200, cacheCreationInputTokens: 800 }}
        session={totals({ turns: 1 })}
      />
    )
    // Previously always blank: the vendored slot read a field the indicator
    // never populated, so the cache row rendered `null` at any size.
    expect(screen.getByText("usageCached").parentElement?.textContent).toContain("2K")
  })

  it("prices a slice when the model is known and drops the hint when it is not", () => {
    const { rerender } = render(
      <ContextTurnSummary
        usage={{ inputTokens: 1_000_000 }}
        session={totals({ turns: 1 })}
        modelId="claude-sonnet-4-5"
        providerId="anthropic"
      />
    )
    expect(screen.getByText("usageInput").parentElement?.textContent).toMatch(/\$/)
    rerender(
      <ContextTurnSummary usage={{ inputTokens: 1_000_000 }} session={totals({ turns: 1 })} />
    )
    expect(screen.getByText("usageInput").parentElement?.textContent).not.toMatch(/\$/)
  })

  it("distinguishes an unreporting runtime from a session that has not run", () => {
    // External-agent turns land with no usage metadata at all; calling that
    // "nothing has happened yet" mislabels which fact is missing.
    const { rerender } = render(<ContextTurnSummary usage={null} session={totals()} />)
    expect(screen.getByText("noUsageYet")).toBeInTheDocument()
    rerender(<ContextTurnSummary usage={null} session={totals()} assistantTurns={3} />)
    expect(screen.getByText("usageNotReported")).toBeInTheDocument()
  })

  it("drops the empty-state hint once a turn has been recorded", () => {
    render(
      <ContextTurnSummary
        usage={{ inputTokens: 10, outputTokens: 4 }}
        session={totals({ inputTokens: 10, outputTokens: 4, turns: 2 })}
      />
    )
    expect(screen.queryByText("noUsageYet")).toBeNull()
    expect(screen.queryByText("usageNotReported")).toBeNull()
    expect(screen.getByTestId("session-total")).toHaveTextContent("14")
  })

  it("reads persisted session-context-store windowUsage when messages are unloaded (Companion/cold preview)", () => {
    useSessionContextStore.getState().reset()
    useSessionContextStore.getState().recordSnapshot(
      SID,
      {
        windowUsage: { contextTokens: 50_000, contextWindow: 200_000 },
        updatedAt: Date.now(),
      },
      { persist: false }
    )
    useChatStore.getState().replaceMessages([])
    render(<ContextUsageIndicator sessionId={SID} modelId="claude-sonnet-4-5" />)
    const node = screen.getByTestId("context-usage-indicator")
    expect(node).toHaveAttribute("data-used-tokens", "50000")
    expect(node).toHaveAttribute("data-max-tokens", "200000")
    useSessionContextStore.getState().reset()
  })
})
