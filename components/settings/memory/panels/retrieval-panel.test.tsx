/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen, within } from "@testing-library/react"

import type { MemoryInsights } from "@/hooks/memory/use-memory-insights"
import { DEFAULT_MEMORY_CONFIG } from "@cognia/plugin-contract/types/memory/memory"
import { RetrievalPanel } from "./retrieval-panel"

jest.mock("@/components/chat/motion/motion-reveal", () => ({
  useFlowMotion: () => ({ reduce: true, durationScale: 1 }),
}))

const insights: MemoryInsights = {
  corpus: {
    stats: {
      total: 2,
      active: 2,
      pinned: 0,
      conflicts: 0,
      byType: { semantic: 1, episodic: 1, procedural: 0 },
    },
    byScope: { global: 1, workspace: 1, character: 0, agent: 0 },
    vector: { embedded: 0, outdated: 0, missing: 2, active: 2, coverage: 0 },
    averageTokens: 24,
  },
  jobs: [],
  maintenance: undefined,
  maintenanceWindowStart: 0,
  retrievalMode: { kind: "bm25", reason: "hybrid_disabled" },
  loading: false,
  refreshRetrievalMode: jest.fn(),
}

describe("RetrievalPanel", () => {
  it("updates the recall and hybrid switches", () => {
    const update = jest.fn()
    render(<RetrievalPanel config={DEFAULT_MEMORY_CONFIG} update={update} insights={insights} />)

    fireEvent.click(screen.getByRole("switch", { name: "Use memories" }))
    fireEvent.click(screen.getByRole("button", { name: "Enable hybrid retrieval" }))

    expect(update).toHaveBeenCalledWith({ useMemory: false })
    expect(update).toHaveBeenCalledWith({ hybridEnabled: true })
  })

  it("gates retrieval tuning when recall is disabled", () => {
    render(
      <RetrievalPanel
        config={{ ...DEFAULT_MEMORY_CONFIG, useMemory: false }}
        update={jest.fn()}
        insights={insights}
      />
    )

    expect(screen.getByTestId("memory-gate-reason")).toHaveTextContent("Turn on memory recall")
    expect(
      screen.getByRole("switch", { name: "Hybrid retrieval" }).closest("[inert]")
    ).not.toBeNull()
  })

  it("updates the session-recall routing switch", () => {
    const update = jest.fn()
    render(
      <RetrievalPanel
        config={{ ...DEFAULT_MEMORY_CONFIG, sessionRecallRouting: false }}
        update={update}
        insights={insights}
      />
    )

    const sessionRecall = screen.getByRole("switch", { name: "Past-conversation routing" })
    expect(sessionRecall).toHaveAttribute("id", "mem-session-recall")
    fireEvent.click(sessionRecall)
    expect(update).toHaveBeenCalledWith({ sessionRecallRouting: true })
  })

  it("reflects enabled session-recall routing", () => {
    render(
      <RetrievalPanel
        config={{ ...DEFAULT_MEMORY_CONFIG, sessionRecallRouting: true }}
        update={jest.fn()}
        insights={insights}
      />
    )
    expect(screen.getByRole("switch", { name: "Past-conversation routing" })).toBeChecked()
  })

  it("has no rerank switch of its own and points to the Retrieval page's reranker", () => {
    render(<RetrievalPanel config={DEFAULT_MEMORY_CONFIG} update={jest.fn()} insights={insights} />)
    expect(document.getElementById("mem-llm-rerank")).toBeNull()
    const note = screen.getByTestId("memory-rerank-shared")
    expect(note).toHaveTextContent(/follows the reranker on the Retrieval page/)
    expect(within(note).getByRole("link", { name: "Configure reranking" })).toHaveAttribute(
      "href",
      "/settings?section=retrieval"
    )
  })

  it("reads the belief weight as Off at zero and when unset", () => {
    render(
      <RetrievalPanel
        config={{ ...DEFAULT_MEMORY_CONFIG, beliefRankingWeight: undefined }}
        update={jest.fn()}
        insights={insights}
      />
    )
    expect(screen.getByTestId("mem-belief-weight-value")).toHaveTextContent("Off")
  })

  it("shows a non-zero belief weight to one decimal and commits rounded steps", () => {
    const update = jest.fn()
    render(
      <RetrievalPanel
        config={{ ...DEFAULT_MEMORY_CONFIG, beliefRankingWeight: 0.7 }}
        update={update}
        insights={insights}
      />
    )
    expect(screen.getByTestId("mem-belief-weight-value")).toHaveTextContent("0.7")
    fireEvent.keyDown(screen.getByRole("slider", { name: "Corroboration weight" }), {
      key: "ArrowRight",
    })
    expect(update).toHaveBeenCalledWith({ beliefRankingWeight: 0.8 })
  })

  it("gates the new retrieval controls with the rest when recall is disabled", () => {
    render(
      <RetrievalPanel
        config={{ ...DEFAULT_MEMORY_CONFIG, useMemory: false }}
        update={jest.fn()}
        insights={insights}
      />
    )
    expect(
      screen
        .getByRole("switch", { name: "Past-conversation routing", hidden: true })
        .closest("[inert]")
    ).not.toBeNull()
    expect(
      screen.getByRole("slider", { name: "Corroboration weight", hidden: true }).closest("[inert]")
    ).not.toBeNull()
  })

  it("points semantic recall at the shared retrieval settings instead of its own backend", () => {
    render(
      <RetrievalPanel
        config={{ ...DEFAULT_MEMORY_CONFIG, hybridEnabled: true }}
        update={jest.fn()}
        insights={insights}
      />
    )
    expect(screen.getByTestId("memory-backend-config")).toHaveTextContent(
      "set on the Retrieval page"
    )
    expect(screen.getByRole("link", { name: "Open Retrieval settings" })).toHaveAttribute(
      "href",
      "/settings?section=retrieval"
    )
    expect(screen.queryByLabelText("Embedding model")).not.toBeInTheDocument()
    expect(screen.queryByLabelText("Vector store")).not.toBeInTheDocument()
  })

  it("hides the shared-backend note while hybrid recall is off", () => {
    render(
      <RetrievalPanel
        config={{ ...DEFAULT_MEMORY_CONFIG, hybridEnabled: false }}
        update={jest.fn()}
        insights={insights}
      />
    )
    expect(screen.queryByTestId("memory-backend-config")).not.toBeInTheDocument()
  })
})
