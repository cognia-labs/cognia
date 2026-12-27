/**
 * @jest-environment jsdom
 */

import { act, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { RouterFusionRunSummary } from "@cognia/agent-config-types"

import { useFusionCollabStore } from "@/stores/chat/fusion-collab-store"
import { useFusionProgressStore } from "@/stores/chat/fusion-progress-store"

import { RouterFusionProgressCard } from "./router-fusion-progress-card"

const summary: RouterFusionRunSummary = {
  runId: "r1",
  mode: "cascade",
  actionId: "cascade_schema",
  ruleId: "R1_explicit_mode",
  status: "running",
  qualityStatus: null,
  roles: { cheap: "a::fast", strong: "b::strong" },
  capMicrousd: 1_000_000,
  spentMicrousd: 3_000,
  modelCalls: 2,
  costStatus: "pending",
  errorCode: null,
  timeline: {
    phases: [
      { phase: "cascade", step: "cheap", at: 1 },
      { phase: "cascade", step: "escalate", at: 2 },
    ],
    calls: { started: 2, finished: 1, unknown: 0 },
    candidates: { members: null, rejected: 0, evidenceRejected: 0 },
    judge: null,
    escalated: { reason: "VERIFICATION_FAILED" },
    degraded: null,
    verification: null,
    compactions: 0,
  },
}

beforeEach(() => {
  useFusionProgressStore.setState({ bySession: {} })
  useFusionCollabStore.setState({ bySession: {} })
})

describe("RouterFusionProgressCard", () => {
  it("[ACC:OFF-02] renders nothing without a fusion run in flight", () => {
    render(<RouterFusionProgressCard sessionId="s1" />)
    expect(screen.queryByTestId("router-fusion-progress")).toBeNull()
    render(<RouterFusionProgressCard sessionId={null} />)
    expect(screen.queryByTestId("router-fusion-progress")).toBeNull()
  })

  it("shows a starting run against its cap before the first journal fold", () => {
    useFusionProgressStore
      .getState()
      .start("s1", { runId: "r1", mode: "panel", startedAt: 1, capMicrousd: 2_000_000 })
    render(<RouterFusionProgressCard sessionId="s1" />)
    const card = screen.getByTestId("router-fusion-progress")
    expect(card).toHaveTextContent("Panel running · Starting")
    expect(card).toHaveTextContent("The answer appears once it is verified.")
    expect(card).toHaveTextContent("$0.0000 of $2.0000")
    expect(screen.queryByTestId("router-fusion-progress-details-trigger")).toBeNull()
  })

  it("follows the run's phase, calls and spend, and expands into its details", async () => {
    const user = userEvent.setup()
    useFusionProgressStore
      .getState()
      .start("s1", { runId: "r1", mode: "cascade", startedAt: 1, capMicrousd: 1_000_000 })
    render(<RouterFusionProgressCard sessionId="s1" />)
    act(() => useFusionProgressStore.getState().update("s1", summary))
    const card = screen.getByTestId("router-fusion-progress")
    expect(card).toHaveTextContent("Cascade running · Escalated to the strong model")
    expect(card).toHaveTextContent("2 model calls · $0.003000 of $1.0000")
    await user.click(screen.getByTestId("router-fusion-progress-details-trigger"))
    const details = await screen.findByTestId("router-fusion-progress-details")
    expect(details).toHaveTextContent("The draft failed verification")
    expect(details).toHaveTextContent("Strong draft")

    act(() => useFusionProgressStore.getState().clear("s1"))
    expect(screen.queryByTestId("router-fusion-progress")).toBeNull()
  })

  it("renders the live Plan-Execute collaboration strip, expands role-split usage, and dismisses after settlement", async () => {
    const user = userEvent.setup()
    useFusionCollabStore.getState().applyEvent("s1", {
      mode: "plan_execute",
      event: "phase_changed",
      phase: "execute",
      activeRole: "executor",
      reason: "handoff",
      handoffCount: 1,
      allowedPaths: ["src/search/store.ts"],
      roleUsage: {
        planner: {
          calls: 1,
          inputTokens: 1200,
          outputTokens: 200,
          cacheReadTokens: 800,
          cacheWriteTokens: 0,
          missingUsageCalls: 0,
          providerId: "anthropic",
          model: "claude-opus",
        },
        executor: {
          calls: 3,
          inputTokens: 4200,
          outputTokens: 600,
          cacheReadTokens: 2500,
          cacheWriteTokens: 0,
          missingUsageCalls: 1,
          providerId: "openai",
          model: "gpt-5-mini",
        },
      },
    })

    render(<RouterFusionProgressCard sessionId="s1" />)
    const strip = screen.getByTestId("router-fusion-collab-strip")
    expect(strip).toHaveAttribute("data-mode", "plan_execute")
    expect(strip).toHaveAttribute("data-active", "true")
    expect(strip).toHaveTextContent("Balanced · Plan-Execute · Economic executor working")
    expect(strip).toHaveTextContent("Handed off to executor")
    expect(screen.queryByTestId("router-fusion-collab-dismiss")).toBeNull()

    await user.click(screen.getByTestId("router-fusion-collab-usage-trigger"))
    const details = await screen.findByTestId("router-fusion-collab-usage-details")
    expect(details).toHaveTextContent("Planner")
    expect(details).toHaveTextContent("anthropic / claude-opus")
    expect(details).toHaveTextContent("800 cached")
    expect(details).toHaveTextContent("Executor")
    expect(details).toHaveTextContent("1 unbilled / estimated call")
    expect(details).toHaveTextContent("src/search/store.ts")

    act(() =>
      useFusionCollabStore.getState().applyEvent("s1", {
        mode: "plan_execute",
        event: "turn_summary",
      })
    )
    expect(screen.getByTestId("router-fusion-collab-strip")).toHaveAttribute("data-active", "false")
    expect(screen.getByTestId("router-fusion-collab-strip")).toHaveTextContent("Completed")
    await user.click(screen.getByTestId("router-fusion-collab-dismiss"))
    expect(screen.queryByTestId("router-fusion-collab-strip")).toBeNull()
  })

  it("renders aborted/failed terminal states distinctly and surfaces requestedScopeExpansion", () => {
    useFusionCollabStore.getState().applyEvent("s2", {
      mode: "plan_execute",
      event: "phase_changed",
      phase: "plan",
      activeRole: "planner",
      reason: "handback_active",
      requestedScopeExpansion: ["src/cache/store.ts"],
    })
    const { rerender } = render(<RouterFusionProgressCard sessionId="s2" />)
    expect(screen.getByTestId("router-fusion-collab-strip")).toHaveTextContent(
      "Requested scope expansion: src/cache/store.ts"
    )
    act(() => useFusionCollabStore.getState().settle("s2", "failed", "error"))
    rerender(<RouterFusionProgressCard sessionId="s2" />)
    expect(screen.getByTestId("router-fusion-collab-strip")).toHaveTextContent("Ended with error")
    expect(screen.getByTestId("router-fusion-collab-strip")).not.toHaveTextContent("Completed")
  })
})
