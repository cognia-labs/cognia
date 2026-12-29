/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen } from "@testing-library/react"

import type { MemoryInsights } from "@/hooks/memory/use-memory-insights"
import { OverviewPanel } from "./overview-panel"

let reduceMotion = true
jest.mock("@/components/chat/motion/motion-reveal", () => ({
  useFlowMotion: () => ({ reduce: reduceMotion, durationScale: 1 }),
}))

beforeEach(() => {
  reduceMotion = true
})

const insights: MemoryInsights = {
  corpus: {
    stats: {
      total: 12,
      active: 10,
      pinned: 2,
      conflicts: 3,
      byType: { semantic: 4, episodic: 3, procedural: 3 },
    },
    byScope: { global: 5, workspace: 3, character: 1, agent: 1 },
    vector: { embedded: 7, outdated: 1, missing: 2, active: 10, coverage: 0.7 },
    averageTokens: 32,
  },
  jobs: [],
  maintenance: undefined,
  maintenanceWindowStart: 0,
  retrievalMode: { kind: "bm25", reason: "cloud_blocked", provider: "openai" },
  loading: false,
  refreshRetrievalMode: jest.fn(),
}

describe("OverviewPanel", () => {
  it("renders corpus health and vector coverage", () => {
    render(
      <OverviewPanel
        insights={{ ...insights, retrievalMode: { kind: "hybrid", provider: "openai" } }}
        onEnableHybrid={jest.fn()}
        onAllowCloudEmbedding={jest.fn()}
      />
    )

    expect(screen.getByTestId("memory-stat-active")).toHaveTextContent("10")
    expect(screen.getByTestId("memory-stat-conflicts")).toHaveTextContent("3")
    expect(screen.getByRole("meter", { name: "Vector coverage" })).toHaveAttribute(
      "aria-valuenow",
      "70"
    )
    expect(screen.getByText("70% · 7 of 10 up to date")).toBeInTheDocument()
    expect(
      screen.getByText(/1 changed since they were embedded, 2 not embedded yet/)
    ).toBeInTheDocument()
    expect(screen.getByRole("link", { name: "Open memory manager" })).toHaveAttribute(
      "href",
      "/memory"
    )
  })

  it("does not claim coverage while no vector store is running", () => {
    render(
      <OverviewPanel
        insights={insights}
        onEnableHybrid={jest.fn()}
        onAllowCloudEmbedding={jest.fn()}
      />
    )
    expect(screen.getByRole("meter", { name: "Vector coverage" })).toHaveAttribute(
      "aria-valuetext",
      "Unknown"
    )
    expect(screen.getByText(/7 of 10 have a recorded embedding/)).toBeInTheDocument()
    expect(screen.queryByText(/not embedded yet/)).toBeNull()
  })

  it("reads the corpus stats out as one divided strip, not five cards", () => {
    const { container } = render(
      <OverviewPanel
        insights={insights}
        onEnableHybrid={jest.fn()}
        onAllowCloudEmbedding={jest.fn()}
      />
    )

    const strip = screen.getByTestId("memory-stat-strip")
    expect(strip.tagName).toBe("DL")
    expect(strip.children).toHaveLength(5)
    expect(container.querySelector("[data-slot='card']")).toBeNull()
  })

  it("offers the action that repairs cloud-blocked retrieval", () => {
    const onAllowCloudEmbedding = jest.fn()
    render(
      <OverviewPanel
        insights={insights}
        onEnableHybrid={jest.fn()}
        onAllowCloudEmbedding={onAllowCloudEmbedding}
      />
    )

    fireEvent.click(screen.getByRole("button", { name: "Allow cloud embeddings" }))
    expect(onAllowCloudEmbedding).toHaveBeenCalledTimes(1)
  })

  it("animates the stat strip and the coverage bar when motion is allowed", () => {
    reduceMotion = false
    render(
      <OverviewPanel
        insights={insights}
        onEnableHybrid={jest.fn()}
        onAllowCloudEmbedding={jest.fn()}
      />
    )

    expect(screen.getByTestId("memory-stat-strip")).toBeInTheDocument()
    expect(screen.getByTestId("memory-coverage-bar")).toBeInTheDocument()
  })
})
