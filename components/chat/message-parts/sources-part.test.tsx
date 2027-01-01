/**
 * @jest-environment jsdom
 */
import React from "react"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { SourcesPart, SourcesToolbarTrigger } from "./sources-part"
import type { SourcesPart as SourcesPartType, SourcesPartItem } from "@/lib/chat/parts-extensions"
import en from "@/i18n/messages/en.json"
import zhCN from "@/i18n/messages/zh-CN.json"

const mockLocate = jest.fn()
const mockReadRange = jest.fn()
const mockCreateReader = jest.fn((_input: unknown) => ({
  locate: mockLocate,
  readRange: mockReadRange,
}))
jest.mock("@/lib/knowledge-base/runtime/progressive-reading", () => ({
  createKnowledgeReader: (input: unknown) => mockCreateReader(input),
}))
const mockJump = jest.fn()
jest.mock("@/lib/chat/cross-session-jump", () => ({
  jumpToSessionMessage: (...args: unknown[]) => mockJump(...args),
}))
const mockToastError = jest.fn()
const mockToastSuccess = jest.fn()
jest.mock("sonner", () => ({
  toast: {
    error: (...args: unknown[]) => mockToastError(...args),
    success: (...args: unknown[]) => mockToastSuccess(...args),
  },
}))
const mockManageMemory = jest.fn()
jest.mock("@/lib/memory/control-plane/manage", () => ({
  manageMemory: (...args: unknown[]) => mockManageMemory(...args),
}))
const mockRevealSessionPanel = jest.fn()
const mockGetMemory = jest.fn()
jest.mock("@/lib/db/memories", () => ({
  getMemory: (...args: unknown[]) => mockGetMemory(...args),
}))
/** The memory as stored now, which the excerpt on a source only samples. */
const storedMemory = (text: string, version = 1) => ({ text, version, status: "active" })

jest.mock("@/lib/artifacts/reveal", () => ({
  revealSessionPanel: (...args: unknown[]) => mockRevealSessionPanel(...args),
}))

describe("SourcesPart", () => {
  it("returns null when no sources are present", () => {
    const { container } = render(<SourcesPart part={{ type: "sources", sources: [] }} />)
    expect(container.firstChild).toBeNull()
  })

  it("renders a degraded notice when twinDegraded is set even with zero sources", () => {
    const { container } = render(
      <SourcesPart part={{ type: "sources", sources: [], twinDegraded: true }} />
    )
    expect(container.firstChild).not.toBeNull()
    expect(screen.getByTestId("sources-part-degraded")).toBeTruthy()
  })

  it("renders the degraded notice alongside retrieved sources", () => {
    const part: SourcesPartType = {
      type: "sources",
      sources: [{ id: "t1", title: "doc.md", origin: "twin-rag" }],
      twinDegraded: true,
    }
    render(<SourcesPart part={part} defaultOpen />)
    expect(screen.getByTestId("sources-part-degraded")).toBeTruthy()
    expect(screen.getByTestId("sources-part-section-twin-rag")).toBeTruthy()
  })

  it("tells a degraded memory search from one that found nothing", () => {
    const { rerender } = render(
      <SourcesPart part={{ type: "sources", sources: [], memoryDegraded: true }} />
    )
    expect(screen.getByRole("status")).toBe(screen.getByTestId("sources-part-memory-degraded"))

    rerender(
      <SourcesPart
        part={{
          type: "sources",
          sources: [{ id: "t1", title: "doc.md", origin: "twin-rag" }],
          twinDegraded: true,
          memoryDegraded: true,
        }}
      />
    )
    expect(screen.getAllByRole("status")).toHaveLength(2)

    rerender(<SourcesPart part={{ type: "sources", sources: [] }} />)
    expect(screen.queryByRole("status")).toBeNull()
  })

  it("renders no degraded notice on a healthy turn", () => {
    const part: SourcesPartType = {
      type: "sources",
      sources: [{ id: "t1", title: "doc.md", origin: "twin-rag" }],
    }
    render(<SourcesPart part={part} defaultOpen />)
    expect(screen.queryByTestId("sources-part-degraded")).toBeNull()
  })

  it("renders one row per source with an origin badge", () => {
    const part: SourcesPartType = {
      type: "sources",
      sources: [
        {
          id: "a1",
          title: "Web result",
          url: "https://example.com",
          origin: "anthropic",
          snippet: "snip1",
        },
        { id: "t1", title: "Twin doc", origin: "twin-rag", score: 0.42 },
        { id: "f1", title: "Note 1", origin: "footnote" },
      ],
    }
    render(<SourcesPart part={part} defaultOpen />)

    const rows = screen.getAllByTestId("sources-part-row")
    expect(rows).toHaveLength(3)

    // Sections are partitioned: twin-rag first, then twin-style (none here),
    // then other origins (anthropic + footnote) in input order.
    const origins = screen.getAllByTestId("sources-part-origin").map((n) => n.textContent)
    expect(origins).toEqual(["Twin", "Web", "Note"])

    expect(screen.getByTestId("sources-part-score")).toHaveTextContent("0.42")
  })

  it("wraps url sources in an anchor tag with rel=noopener", () => {
    const part: SourcesPartType = {
      type: "sources",
      sources: [{ id: "a1", title: "with url", url: "https://example.com", origin: "anthropic" }],
    }
    render(<SourcesPart part={part} defaultOpen />)
    const link = screen.getByRole("link")
    expect(link).toHaveAttribute("href", "https://example.com")
    expect(link).toHaveAttribute("target", "_blank")
    expect(link).toHaveAttribute("rel", expect.stringContaining("noopener"))
  })

  it("renders a Cognia pre-search source as a clickable web source", () => {
    const part: SourcesPartType = {
      type: "sources",
      sources: [
        {
          id: "c1",
          title: "Configured search result",
          url: "https://example.com/result",
          origin: "cognia-web",
        },
      ],
    }
    render(<SourcesPart part={part} defaultOpen />)
    expect(screen.getByTestId("sources-part-origin")).toHaveTextContent("Cognia Web")
    expect(screen.getByRole("link")).toHaveAttribute("href", "https://example.com/result")
  })

  it("omits anchor for sources without url", () => {
    const part: SourcesPartType = {
      type: "sources",
      sources: [{ id: "t1", title: "no-url", origin: "twin-rag" }],
    }
    render(<SourcesPart part={part} defaultOpen />)
    expect(screen.queryByRole("link")).toBeNull()
  })

  it("uses the count in the trigger label", () => {
    const part: SourcesPartType = {
      type: "sources",
      sources: [
        { id: "a", title: "1", origin: "anthropic" },
        { id: "b", title: "2", origin: "anthropic" },
      ],
    }
    render(<SourcesPart part={part} />)
    expect(screen.getByTestId("sources-part-trigger")).toHaveTextContent("Used 2 sources")
  })

  it("renders a Style badge for twin-style origin items", () => {
    const part: SourcesPartType = {
      type: "sources",
      sources: [{ id: "s1", title: "tone", origin: "twin-style", snippet: "concise" }],
    }
    render(<SourcesPart part={part} defaultOpen />)
    expect(screen.getByTestId("sources-part-origin")).toHaveTextContent("Style")
  })

  it("renders reusable Agent Knowledge Base citations in their own section", () => {
    render(
      <SourcesPart
        part={{
          type: "sources",
          sources: [
            {
              id: "kb-1",
              title: "Product / Guide",
              origin: "agent-knowledge-base",
              snippet: "Grounded context",
            },
          ],
        }}
      />
    )

    expect(screen.getByTestId("sources-part-section-agent-knowledge-base")).toBeTruthy()
    expect(screen.getByText("Agent KB")).toBeTruthy()
  })

  it("renders project knowledge in its own source section", () => {
    render(
      <SourcesPart
        part={{
          type: "sources",
          sources: [
            {
              id: "project-1",
              title: "ARCHITECTURE.md",
              origin: "project-knowledge",
              snippet: "Workspace context",
            },
          ],
        }}
      />
    )

    expect(screen.getByTestId("sources-part-section-project-knowledge")).toBeTruthy()
    expect(screen.getByText("Project")).toBeTruthy()
  })

  it("renders a View source link for twin-rag items with chunkRef", () => {
    const part: SourcesPartType = {
      type: "sources",
      sources: [
        {
          id: "t1",
          title: "doc.md",
          origin: "twin-rag",
          chunkRef: { twinId: "twin_a", sourceId: "src1", chunkId: "v1" },
        },
      ],
    }
    render(<SourcesPart part={part} defaultOpen />)
    const link = screen.getByTestId("sources-part-view-source")
    const href = link.getAttribute("href") ?? ""
    expect(href).toContain("/twin")
    expect(href).toContain("twinId=twin_a")
    expect(href).toContain("tab=sources")
    expect(href).toContain("sourceId=src1")
    expect(href).toContain("chunkId=v1")
  })

  it("groups retrieved chunks and style samples into labeled sections", () => {
    const part: SourcesPartType = {
      type: "sources",
      sources: [
        { id: "t1", title: "doc.md", origin: "twin-rag" },
        { id: "s1", title: "tone", origin: "twin-style" },
      ],
    }
    render(<SourcesPart part={part} defaultOpen />)
    expect(screen.getByTestId("sources-part-section-twin-rag")).toBeTruthy()
    expect(screen.getByTestId("sources-part-section-twin-style")).toBeTruthy()
  })

  it("defaults to open when the only sources are twin-*", () => {
    const part: SourcesPartType = {
      type: "sources",
      sources: [{ id: "t1", title: "doc.md", origin: "twin-rag" }],
    }
    render(<SourcesPart part={part} />)
    // CollapsibleContent renders only when open; presence of the section
    // header confirms the strip auto-expanded.
    expect(screen.getByTestId("sources-part-section-twin-rag")).toBeTruthy()
  })

  it("defaults to closed when a non-twin source is mixed in", () => {
    const part: SourcesPartType = {
      type: "sources",
      sources: [
        { id: "t1", title: "doc.md", origin: "twin-rag" },
        { id: "a1", title: "web", origin: "anthropic", url: "https://x" },
      ],
    }
    render(<SourcesPart part={part} />)
    // Mixed origin → caller decides; default-open heuristic does not fire.
    expect(screen.queryByTestId("sources-part-section-twin-rag")).toBeNull()
  })

  it("renders recalled memories in a dedicated memory section", () => {
    const part: SourcesPartType = {
      type: "sources",
      sources: [{ id: "memory-m1", title: "prefers pnpm", origin: "memory", score: 0.8 }],
    }
    render(<SourcesPart part={part} defaultOpen />)
    expect(screen.getByTestId("sources-part-section-memory")).toBeTruthy()
    expect(screen.getByText("prefers pnpm")).toBeTruthy()
  })

  it("auto-expands when the only sources are recalled memories", () => {
    const part: SourcesPartType = {
      type: "sources",
      sources: [{ id: "memory-m1", title: "prefers pnpm", origin: "memory" }],
    }
    render(<SourcesPart part={part} />)
    expect(screen.getByTestId("sources-part-section-memory")).toBeTruthy()
  })
})

describe("SourcesPart project origins", () => {
  const claim: SourcesPartItem = {
    id: "claim-m1",
    title: "The repo pins Rust to 1.77.2",
    origin: "project-claim",
    messageRef: { sessionId: "s7", messageId: "m3" },
  }

  beforeEach(() => {
    mockJump.mockReset().mockResolvedValue(true)
    mockToastError.mockReset()
  })

  it("gives mined claims their own section, separate from personal memory", () => {
    // A claim is a fact about the repository; a memory is a fact about the
    // user. Sharing a section would tell the reader they are the same kind of
    // thing, which is the same mistake the retriever partition exists to stop.
    render(
      <SourcesPart
        part={{
          type: "sources",
          sources: [claim, { id: "memory-x", title: "prefers dark mode", origin: "memory" }],
        }}
        defaultOpen
      />
    )
    expect(screen.getByTestId("sources-part-section-project-claim")).toBeTruthy()
    expect(screen.getByTestId("sources-part-section-memory")).toBeTruthy()
  })

  it("separates a searched history hit from a durable claim", () => {
    render(
      <SourcesPart
        part={{
          type: "sources",
          sources: [
            claim,
            { id: "hist-1", title: "we switched to pnpm", origin: "project-history" },
          ],
        }}
        defaultOpen
      />
    )
    expect(screen.getByTestId("sources-part-section-project-claim")).toBeTruthy()
    expect(screen.getByTestId("sources-part-section-project-history")).toBeTruthy()
  })

  it("jumps in-app to the turn a claim was learned from", async () => {
    render(<SourcesPart part={{ type: "sources", sources: [claim] }} defaultOpen />)
    const button = screen.getByTestId("sources-part-jump")
    // A <button>, not a <Link>: under the static export a query-param Link is a
    // full page navigation, which throws away the point of an in-app jump.
    expect(button.tagName).toBe("BUTTON")
    button.click()
    await waitFor(() => expect(mockJump).toHaveBeenCalledWith("s7", "m3", { align: "center" }))
  })

  it("says so when the source turn is gone instead of looking ignored", async () => {
    // `jumpToSessionMessage` answers false for a deleted session, a compacted
    // message, or a user who navigated away mid-wait. Swallowing that leaves a
    // button that silently does nothing.
    mockJump.mockResolvedValue(false)
    render(<SourcesPart part={{ type: "sources", sources: [claim] }} defaultOpen />)
    screen.getByTestId("sources-part-jump").click()
    // `waitFor`, not microtask pumping: the handler awaits a dynamic import
    // before the jump promise, so the number of ticks is an implementation
    // detail this assertion should not encode.
    await waitFor(() => expect(mockToastError).toHaveBeenCalled())
  })

  it("shows no jump affordance for a claim with no source anchor", () => {
    // Half an anchor is a dead button, so the ref is only set when both ids are
    // present — and the row must then render without one.
    render(
      <SourcesPart
        part={{ type: "sources", sources: [{ ...claim, messageRef: undefined }] }}
        defaultOpen
      />
    )
    expect(screen.queryByTestId("sources-part-jump")).toBeNull()
  })

  it("auto-expands when project claims are the only sources", () => {
    render(<SourcesPart part={{ type: "sources", sources: [claim] }} />)
    expect(screen.getByTestId("sources-part-section-project-claim")).toBeTruthy()
  })
})

describe("SourcesPart origin label catalogue", () => {
  // `ORIGIN_LABEL_KEY` is a `Record<origin, string>`, so tsc catches a new
  // origin — but nothing catches a key that has no translation, which renders
  // as the raw key path. This is that gate, in both locales.
  const ORIGINS: SourcesPartItem["origin"][] = [
    "anthropic",
    "cognia-web",
    "twin-rag",
    "twin-style",
    "agent-knowledge-base",
    "project-knowledge",
    "project-claim",
    "project-history",
    "memory",
    "footnote",
  ]

  it.each([
    ["en", en],
    ["zh-CN", zhCN],
  ])("%s has a label for every origin", (_locale, messages) => {
    const labels = (messages as { chat: { sourcesPart: { originLabel: Record<string, string> } } })
      .chat.sourcesPart.originLabel
    const missing = ORIGINS.filter((origin) => {
      const key = origin.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase())
      return typeof labels[key] !== "string"
    })
    expect(missing).toEqual([])
  })

  it.each([
    ["en", en],
    ["zh-CN", zhCN],
  ])("%s has a header for every grouped section", (_locale, messages) => {
    const block = (messages as { chat: { sourcesPart: Record<string, unknown> } }).chat.sourcesPart
    const headers = [
      "retrievedChunksHeader",
      "styleSamplesHeader",
      "recalledMemoriesHeader",
      "projectClaimsHeader",
      "projectHistoryHeader",
      "agentKnowledgeHeader",
      "projectKnowledgeHeader",
    ]
    expect(headers.filter((key) => typeof block[key] !== "string")).toEqual([])
  })
})

describe("retrieval feedback on a recalled memory", () => {
  const part: SourcesPartType = {
    type: "sources",
    sources: [
      { id: "memory-m1", memoryRef: "m1", title: "prefers pnpm", origin: "memory" },
      { id: "t1", title: "doc.md", origin: "twin-rag" },
    ],
  }

  beforeEach(() => {
    mockManageMemory.mockReset()
    mockToastSuccess.mockReset()
    mockToastError.mockReset()
    mockManageMemory.mockResolvedValue({ ok: true, memoryId: "m1" })
  })

  it("offers the three verdicts only on rows that name a memory", () => {
    render(<SourcesPart part={part} defaultOpen />)
    expect(screen.getAllByTestId("sources-part-feedback")).toHaveLength(1)
    expect(screen.getByTestId("sources-part-feedback-helpful")).toBeTruthy()
    expect(screen.getByTestId("sources-part-feedback-wrong")).toBeTruthy()
    expect(screen.getByTestId("sources-part-feedback-outdated")).toBeTruthy()
  })

  it("also offers them on a mined project claim", () => {
    render(
      <SourcesPart
        part={{
          type: "sources",
          sources: [
            { id: "claim-c1", memoryRef: "c1", title: "pins rust", origin: "project-claim" },
          ],
        }}
        defaultOpen
      />
    )
    expect(screen.getByTestId("sources-part-feedback")).toBeTruthy()
  })

  it("does not offer them on a history hit, which is a message and not a memory", () => {
    render(
      <SourcesPart
        part={{
          type: "sources",
          sources: [{ id: "history-m7", title: "Repo setup", origin: "project-history" }],
        }}
        defaultOpen
      />
    )
    expect(screen.queryByTestId("sources-part-feedback")).toBeNull()
  })

  it.each(["helpful", "wrong", "outdated"] as const)("routes a %s vote", async (verdict) => {
    render(<SourcesPart part={part} defaultOpen />)
    screen.getByTestId(`sources-part-feedback-${verdict}`).click()
    await waitFor(() =>
      expect(mockManageMemory).toHaveBeenCalledWith({
        kind: "retrieval-feedback",
        id: "m1",
        verdict,
      })
    )
    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalled())
  })

  it("locks the group after one vote so a double-click is not two votes", async () => {
    render(<SourcesPart part={part} defaultOpen />)
    const helpful = screen.getByTestId("sources-part-feedback-helpful")
    helpful.click()
    await waitFor(() => expect(helpful.getAttribute("aria-pressed")).toBe("true"))
    expect(screen.getByTestId("sources-part-feedback-wrong").hasAttribute("disabled")).toBe(true)
    helpful.click()
    expect(mockManageMemory).toHaveBeenCalledTimes(1)
  })

  it("re-opens the group and says so when the write fails", async () => {
    mockManageMemory.mockResolvedValue({ ok: false, reason: "not_found" })
    render(<SourcesPart part={part} defaultOpen />)
    const helpful = screen.getByTestId("sources-part-feedback-helpful")
    helpful.click()
    await waitFor(() => expect(mockToastError).toHaveBeenCalled())
    expect(helpful.hasAttribute("disabled")).toBe(false)
  })

  it("labels every button in both locales", () => {
    for (const messages of [en, zhCN]) {
      const labels = messages.chat.sourcesPart
      for (const key of ["feedbackHelpful", "feedbackWrong", "feedbackOutdated"] as const) {
        expect(typeof labels[key]).toBe("string")
        expect(labels[key].length).toBeGreaterThan(0)
      }
    }
  })
})

const knowledgePart: SourcesPartType = {
  type: "sources",
  sources: [
    {
      id: "kb-source",
      title: "Manual",
      origin: "agent-knowledge-base",
      knowledgeBaseRef: {
        knowledgeBaseId: "kb-1",
        sourceId: "source-1",
        chunkId: "chunk-1",
        generationId: "generation-1",
        charStart: 25_000,
        charEnd: 25_008,
        pageNumber: 8,
        pageEnd: 8,
      },
    },
  ],
}

function readyKnowledgeReader() {
  mockLocate.mockResolvedValue({
    generationId: "generation-1",
    charStart: 25_000,
    charEnd: 25_008,
    pageNumber: 8,
  })
  mockReadRange.mockResolvedValue({
    generationId: "generation-1",
    title: "Original manual",
    text: "x".repeat(1000) + "Evidence" + " context",
    charStart: 24_000,
    charEnd: 25_016,
    versionStatus: "historical",
  })
}

it("opens a bounded original passage in the reused reader and returns to chat on close", async () => {
  readyKnowledgeReader()
  render(<SourcesPart part={knowledgePart} />)
  fireEvent.click(screen.getByTestId("sources-part-view-knowledge"))
  expect(await screen.findByRole("dialog")).toBeInTheDocument()
  expect(screen.getByTestId("source-preview-highlight")).toHaveTextContent("Evidence")
  expect(screen.getByTestId("source-preview-location")).toHaveTextContent("Pages 8–8")
  expect(screen.getByRole("status")).toHaveTextContent("earlier document version")
  expect(mockLocate).toHaveBeenCalledWith(
    expect.objectContaining({
      generationId: "generation-1",
      sourceId: "source-1",
      charStart: 25_000,
      pageStart: 8,
    })
  )
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
  expect(screen.getByTestId("sources-part-view-knowledge")).toBeInTheDocument()
})

it("deduplicates pending clicks and rechecks a deleted source on the next open", async () => {
  mockLocate.mockClear()
  mockReadRange.mockClear()
  let resolve!: (value: unknown) => void
  mockLocate.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done
      })
  )
  readyKnowledgeReader()
  render(<SourcesPart part={knowledgePart} />)
  const button = screen.getByTestId("sources-part-view-knowledge")
  fireEvent.click(button)
  fireEvent.click(button)
  await waitFor(() => expect(mockLocate).toHaveBeenCalledTimes(1))
  expect(button).toBeDisabled()
  resolve({ generationId: "generation-1", charStart: 25_000, charEnd: 25_008 })
  await screen.findByRole("dialog")
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
  mockLocate.mockRejectedValueOnce({ code: "source_unavailable" })
  fireEvent.click(button)
  await waitFor(() =>
    expect(mockToastError).toHaveBeenCalledWith(expect.stringContaining("unavailable"))
  )
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  expect(button).not.toBeDisabled()
})

it("reports an expired revision without substituting current text and permits recovery", async () => {
  mockToastError.mockClear()
  mockReadRange.mockClear()
  mockLocate.mockRejectedValueOnce({ code: "revision_unavailable" })
  render(<SourcesPart part={knowledgePart} />)
  const button = screen.getByTestId("sources-part-view-knowledge")
  fireEvent.click(button)
  await waitFor(() =>
    expect(mockToastError).toHaveBeenCalledWith(expect.stringContaining("version"))
  )
  expect(mockReadRange).not.toHaveBeenCalled()
  readyKnowledgeReader()
  fireEvent.click(button)
  expect(await screen.findByTestId("source-preview-highlight")).toHaveTextContent("Evidence")
})

it("rejects a changed document hash before reading replacement text", async () => {
  mockReadRange.mockClear()
  mockToastError.mockClear()
  readyKnowledgeReader()
  mockLocate.mockResolvedValueOnce({
    generationId: "generation-1",
    contentHash: "saved-hash",
    documentVersion: "different-canonical-hash",
    charStart: 25_000,
    charEnd: 25_008,
  })
  const part = {
    ...knowledgePart,
    sources: knowledgePart.sources.map((source) => ({
      ...source,
      knowledgeBaseRef: { ...source.knowledgeBaseRef!, documentVersion: "saved-hash" },
    })),
  }
  render(<SourcesPart part={part} />)
  fireEvent.click(screen.getByTestId("sources-part-view-knowledge"))
  await waitFor(() =>
    expect(mockToastError).toHaveBeenCalledWith(expect.stringContaining("version"))
  )
  expect(mockReadRange).not.toHaveBeenCalled()
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
})

it("discards an in-flight source read when its chat row is removed", async () => {
  mockToastError.mockClear()
  mockLocate.mockClear()
  mockReadRange.mockClear()
  let reject!: (value: unknown) => void
  mockLocate.mockImplementationOnce(
    () =>
      new Promise((_resolve, fail) => {
        reject = fail
      })
  )
  const { unmount } = render(<SourcesPart part={knowledgePart} />)
  fireEvent.click(screen.getByTestId("sources-part-view-knowledge"))
  await waitFor(() => expect(mockLocate).toHaveBeenCalledTimes(1))
  unmount()
  reject(new Error("late load failure"))
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(mockToastError).not.toHaveBeenCalled()
  expect(mockReadRange).not.toHaveBeenCalled()
})

it("matches canonical document versions independently of binary source fingerprints", async () => {
  mockReadRange.mockClear()
  mockToastError.mockClear()
  readyKnowledgeReader()
  mockLocate.mockResolvedValueOnce({
    generationId: "generation-1",
    contentHash: "binary-sha256",
    documentVersion: "canonical-text-sha256",
    charStart: 25_000,
    charEnd: 25_008,
    pageNumber: 8,
  })
  const part = {
    ...knowledgePart,
    sources: knowledgePart.sources.map((source) => ({
      ...source,
      knowledgeBaseRef: { ...source.knowledgeBaseRef!, documentVersion: "canonical-text-sha256" },
    })),
  }
  render(<SourcesPart part={part} />)
  fireEvent.click(screen.getByTestId("sources-part-view-knowledge"))
  expect(await screen.findByTestId("source-preview-highlight")).toHaveTextContent("Evidence")
  expect(mockToastError).not.toHaveBeenCalled()
  expect(mockReadRange).toHaveBeenCalledWith(
    expect.objectContaining({
      generationId: "generation-1",
      documentVersion: "canonical-text-sha256",
      charStart: 24_000,
    })
  )
})

describe("SourcesPart deleted memory placeholder and direct actions (N4, G2)", () => {
  beforeEach(() => {
    mockManageMemory.mockReset()
    mockToastSuccess.mockReset()
    mockToastError.mockReset()
  })

  it("renders a deleted placeholder without feedback or edit controls when a memory citation was scrubbed (N4)", () => {
    render(
      <SourcesPart
        part={{
          type: "sources",
          sources: [
            {
              id: "memory-m1",
              title: "",
              origin: "memory",
              memoryRef: "m1",
              score: 0.85,
            },
          ],
        }}
        defaultOpen
      />
    )
    expect(screen.getByTestId("sources-part-memory-deleted")).toHaveTextContent("Memory deleted")
    expect(screen.queryByTestId("sources-part-feedback")).toBeNull()
    expect(screen.queryByTestId("sources-part-memory-actions")).toBeNull()
  })

  it("supports direct inspect link, inline correction, and archive + undo from a recalled memory row (G2)", async () => {
    mockManageMemory.mockResolvedValue({ ok: true })
    mockGetMemory.mockResolvedValue(storedMemory("Uses npm"))
    render(
      <SourcesPart
        part={{
          type: "sources",
          sources: [
            {
              id: "memory-m1",
              title: "Uses npm",
              snippet: "Uses npm",
              origin: "memory",
              memoryRef: "m1",
              messageRef: { sessionId: "s1", messageId: "msg-1" },
            },
          ],
        }}
        defaultOpen
      />
    )

    expect(screen.getByTestId("sources-part-memory-inspect")).toHaveAttribute(
      "href",
      "/memory?id=m1"
    )
    expect(screen.getByTestId("sources-part-jump")).toBeInTheDocument()

    fireEvent.click(screen.getByTestId("sources-part-memory-edit"))
    const input = await screen.findByTestId("sources-part-memory-edit-input")
    fireEvent.change(input, { target: { value: "Uses pnpm across workspaces" } })
    fireEvent.click(screen.getByTestId("sources-part-memory-edit-save"))

    await waitFor(() =>
      expect(mockManageMemory).toHaveBeenCalledWith({
        kind: "update",
        id: "m1",
        expectedVersion: 1,
        patch: { text: "Uses pnpm across workspaces" },
      })
    )
    await waitFor(() =>
      expect(screen.getByTestId("sources-part-snippet")).toHaveTextContent(
        "Uses pnpm across workspaces"
      )
    )

    fireEvent.click(screen.getByTestId("sources-part-memory-archive"))
    await waitFor(() =>
      expect(mockManageMemory).toHaveBeenCalledWith({ kind: "invalidate", id: "m1" })
    )
    expect(screen.getByTestId("sources-part-memory-restore")).toBeInTheDocument()

    fireEvent.click(screen.getByTestId("sources-part-memory-restore"))
    await waitFor(() =>
      expect(mockManageMemory).toHaveBeenCalledWith({ kind: "restore", id: "m1" })
    )
  })
})

describe("correcting a recalled memory", () => {
  const full = `Uses npm. ${"This project also has a long build note. ".repeat(8)}Never touch CI.`
  const excerpt = `${full.slice(0, 199).trimEnd()}…`
  const part = {
    type: "sources" as const,
    sources: [
      {
        id: "memory-m1",
        title: "Uses npm…",
        snippet: excerpt,
        origin: "memory" as const,
        memoryRef: "m1",
      },
    ],
  }
  const openEditor = async () => {
    render(<SourcesPart part={part} defaultOpen />)
    fireEvent.click(screen.getByTestId("sources-part-memory-edit"))
    return screen.findByTestId<HTMLTextAreaElement>("sources-part-memory-edit-input")
  }

  beforeEach(() => {
    mockManageMemory.mockReset()
    mockGetMemory.mockReset()
    mockToastError.mockReset()
    mockGetMemory.mockResolvedValue(storedMemory(full, 5))
  })

  it("edits the whole stored memory, never the excerpt on the reply", async () => {
    mockManageMemory.mockResolvedValue({ ok: true })
    const editor = await openEditor()
    expect(editor.value).toBe(full)
    fireEvent.change(editor, { target: { value: full.replace("npm", "pnpm") } })
    fireEvent.click(screen.getByTestId("sources-part-memory-edit-save"))
    await waitFor(() =>
      expect(mockManageMemory).toHaveBeenCalledWith({
        kind: "update",
        id: "m1",
        expectedVersion: 5,
        patch: { text: full.replace("npm", "pnpm") },
      })
    )
  })

  it("shows a newer wording and asks again before replacing it", async () => {
    mockManageMemory.mockResolvedValueOnce({ ok: false, reason: "version_conflict" })
    const editor = await openEditor()
    fireEvent.change(editor, { target: { value: "Uses pnpm" } })
    mockGetMemory.mockResolvedValue(storedMemory("Uses bun now", 6))
    fireEvent.click(screen.getByTestId("sources-part-memory-edit-save"))
    expect(await screen.findByTestId("sources-part-memory-changed")).toHaveTextContent(
      "Uses bun now"
    )
    expect(editor.value).toBe("Uses pnpm")

    mockManageMemory.mockResolvedValueOnce({ ok: true })
    fireEvent.click(screen.getByTestId("sources-part-memory-edit-save"))
    await waitFor(() =>
      expect(mockManageMemory).toHaveBeenLastCalledWith(
        expect.objectContaining({ expectedVersion: 6, patch: { text: "Uses pnpm" } })
      )
    )
    await waitFor(() => expect(screen.queryByTestId("sources-part-memory-changed")).toBeNull())
  })

  it("says so instead of opening an editor for a memory no longer in use", async () => {
    mockGetMemory.mockResolvedValue({ ...storedMemory(full), status: "invalidated" })
    render(<SourcesPart part={part} defaultOpen />)
    fireEvent.click(screen.getByTestId("sources-part-memory-edit"))
    await waitFor(() =>
      expect(mockToastError).toHaveBeenCalledWith("This memory is no longer active")
    )
    expect(screen.queryByTestId("sources-part-memory-edit-input")).toBeNull()
  })
})

describe("SourcesToolbarTrigger (O8)", () => {
  beforeEach(() => {
    mockManageMemory.mockReset()
    mockManageMemory.mockResolvedValue({ ok: true })
    mockRevealSessionPanel.mockReset()
  })

  it("returns null when all parts have zero sources", () => {
    const { container } = render(
      <SourcesToolbarTrigger parts={[{ type: "sources", sources: [] }]} sessionId="s1" />
    )
    expect(container.firstChild).toBeNull()
  })

  it("opens a fixed-header scrollable popover without raw vector scores, renders labeled memory feedback, and opens the workbench panel", async () => {
    const parts: SourcesPartType[] = [
      {
        type: "sources",
        sources: [
          {
            id: "web-1",
            title: "TanStack Virtual Dynamic Height",
            url: "https://tanstack.com/virtual/latest/docs/guide/dynamic",
            snippet: "Avoid mutating measured row heights at 60Hz.",
            origin: "anthropic",
            score: 0.94,
          },
          {
            id: "mem-1",
            title: "ADR-0270 · Chrome Budget",
            snippet: "Conversation header controls stay minimal.",
            origin: "memory",
            score: 0.98,
            memoryRef: "mem-id-1",
          },
        ],
      },
      {
        // Duplicate ID across multiple parts should be deduplicated
        type: "sources",
        sources: [
          {
            id: "web-1",
            title: "TanStack Virtual Dynamic Height",
            url: "https://tanstack.com/virtual/latest/docs/guide/dynamic",
            origin: "anthropic",
          },
        ],
      },
    ]

    render(<SourcesToolbarTrigger parts={parts} sessionId="sess-o8" />)
    const trigger = screen.getByTestId("message-sources-toolbar-trigger")
    expect(trigger).toHaveTextContent(/2 sources|2 来源/)

    fireEvent.click(trigger)
    const header = await screen.findByTestId("sources-popover-header")
    const body = screen.getByTestId("sources-popover-body")
    // Header is pinned outside the scrollable body (sibling, not inside body)
    expect(body).not.toContainElement(header)
    expect(header).toHaveTextContent(/2 Sources|引用了 2 条来源/)

    // Raw vector similarity float scores are intentionally omitted in compact mode
    expect(screen.queryByTestId("sources-part-score")).toBeNull()
    expect(body).toHaveTextContent("tanstack.com")
    expect(body).toHaveTextContent("ADR-0270 · Chrome Budget")

    // Labeled memory feedback buttons invoke runMemoryCommand cleanly
    const helpfulBtn = screen.getByTestId("sources-part-feedback-helpful")
    expect(helpfulBtn).toHaveTextContent(/Helpful|有帮助/)
    fireEvent.click(helpfulBtn)
    await waitFor(() =>
      expect(mockManageMemory).toHaveBeenCalledWith({
        kind: "retrieval-feedback",
        id: "mem-id-1",
        verdict: "helpful",
      })
    )

    // Clicking "Open panel" reveals the session-sources workbench panel
    fireEvent.click(screen.getByTestId("sources-popover-open-panel"))
    expect(mockRevealSessionPanel).toHaveBeenCalledWith("sess-o8", "session-sources")
  })

  it("surfaces memoryDegraded + memoryBudget even with zero sources, omits panel button without sessionId, and handles Enter/Escape in memory edit", async () => {
    const parts: SourcesPartType[] = [
      {
        type: "sources",
        sources: [
          {
            id: "mem-edit",
            title: "Use pnpm",
            snippet: "Always run pnpm",
            origin: "memory",
            memoryRef: "m-edit",
          },
        ],
        memoryDegraded: true,
        memoryBudget: { used: 4, limit: 4, truncated: true },
      },
    ]

    render(<SourcesToolbarTrigger parts={parts} sessionId={null} />)
    const trigger = screen.getByTestId("message-sources-toolbar-trigger")
    expect(trigger).toHaveAttribute("data-degraded", "true")
    expect(screen.getByTestId("sources-toolbar-warning-icon")).toBeInTheDocument()

    fireEvent.click(trigger)
    await screen.findByTestId("sources-popover-header")
    expect(screen.queryByTestId("sources-popover-open-panel")).toBeNull()
    expect(screen.getByTestId("sources-memory-degraded")).toBeInTheDocument()
    expect(screen.getByTestId("sources-popover-memory-meta")).toHaveTextContent(/4/)

    // Escape inside edit input exits edit mode without closing the Popover
    mockGetMemory.mockResolvedValue(storedMemory("Uses npm"))
    fireEvent.click(screen.getByTestId("sources-part-memory-edit"))
    const input = await screen.findByTestId("sources-part-memory-edit-input")
    fireEvent.keyDown(input, { key: "Escape" })
    expect(screen.queryByTestId("sources-part-memory-edit-input")).toBeNull()
    expect(screen.getByTestId("sources-popover")).toBeInTheDocument()

    // Enter inside edit input saves cleanly
    fireEvent.click(screen.getByTestId("sources-part-memory-edit"))
    const nextInput = await screen.findByTestId("sources-part-memory-edit-input")
    fireEvent.change(nextInput, { target: { value: "Use pnpm workspaces" } })
    fireEvent.keyDown(nextInput, { key: "Enter" })
    await waitFor(() =>
      expect(mockManageMemory).toHaveBeenCalledWith({
        kind: "update",
        id: "m-edit",
        expectedVersion: 1,
        patch: { text: "Use pnpm workspaces" },
      })
    )
  })

  it("hoists KnowledgeSourceButton preview dialog outside PopoverContent so it survives closing the popover", async () => {
    mockLocate.mockResolvedValueOnce({
      generationId: "generation-1",
      contentHash: "hash-1",
      documentVersion: "v1",
      charStart: 10,
      charEnd: 20,
    })
    mockReadRange.mockResolvedValueOnce({
      title: "Architecture Guide",
      text: "Important Evidence line",
      charStart: 0,
      charEnd: 23,
      versionStatus: "current",
    })

    const parts: SourcesPartType[] = [
      {
        type: "sources",
        sources: [
          {
            id: "kb-1",
            title: "Architecture Guide",
            origin: "agent-knowledge-base",
            knowledgeBaseRef: {
              knowledgeBaseId: "kb-main",
              sourceId: "doc-1",
              chunkId: "chunk-1",
              generationId: "generation-1",
            },
          },
        ],
      },
    ]

    render(<SourcesToolbarTrigger parts={parts} sessionId="sess-kb" />)
    fireEvent.click(screen.getByTestId("message-sources-toolbar-trigger"))
    fireEvent.click(await screen.findByTestId("sources-part-view-knowledge"))

    // Popover closes while hoisted TwinSourcePreviewDialog remains mounted & visible
    await waitFor(() => expect(screen.queryByTestId("sources-popover")).toBeNull())
    expect(await screen.findByRole("dialog")).toHaveTextContent("Architecture Guide")
  })
})
