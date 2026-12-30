import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { loggers } from "@cognia/logging"
import { bumpProviderCatalogRevision } from "@cognia/provider-core/providers/catalog-revision"
import { activateAccountDatabase, clearAccountDatabaseSelection, getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"

const snapshot = {
  revision: { id: "r1" },
  offerings: [],
  aliases: [
    {
      id: "legacy:gpt-test",
      kind: "legacy",
      target: { type: "model", ref: "openai:gpt-test" },
      replacementRef: "openai:gpt-next",
    },
  ],
}
const searchModels = jest.fn((..._args: unknown[]) => [
  {
    model: {
      id: "openai:gpt-test",
      name: "GPT Test",
      creator: "openai",
      modalities: { input: ["text"], output: ["text"] },
      capabilities: { tools: true },
      limits: { context: 64000 },
      lifecycle: "deprecated",
      provenance: {},
    },
    offerings: [
      {
        id: "openai:gpt-test",
        providerRef: "openai",
        modelRef: "openai:gpt-test",
        upstreamId: "gpt-test",
        endpointType: "responses",
        lifecycle: "active",
        available: true,
        source: { kind: "bundled", id: "test" },
      },
    ],
  },
])

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))
jest.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 76,
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({
        index,
        key: index,
        size: 76,
        start: index * 76,
      })),
  }),
}))
const mockGetCatalogSnapshot = jest.fn(async (_id: string) => snapshot)
jest.mock("@/lib/db/provider-catalog", () => ({
  ...jest.requireActual("@/lib/db/provider-catalog"),
  getCatalogSnapshot: (id: string) => mockGetCatalogSnapshot(id),
  providerCatalogRepository: {
    listProviders: () => [
      {
        id: "openai",
        name: "OpenAI",
        tier: "certified",
      },
    ],
    searchModels: (...args: unknown[]) => searchModels(...args),
  },
}))

import { ModelCatalogSection } from "./model-catalog-section"
import {
  SETTINGS_LIST_DETAIL_COLLAPSE,
  SETTINGS_PANE_TIERS,
} from "../common/settings-master-detail"

const restoreDb = setupDbTestFixture()

async function setActiveRevision(activeRevisionId: string) {
  await getDb().providerCatalogState.put({
    id: "singleton",
    activeRevisionId,
    stagedRevisionIds: [],
  })
}

describe("ModelCatalogSection", () => {
  beforeEach(async () => {
    await restoreDb()
    await setActiveRevision("r1")
    searchModels.mockClear()
    mockGetCatalogSnapshot.mockClear()
  })

  it("reads the active revision again when a plugin upgrade aborts the initial read", async () => {
    const abort = Object.assign(new Error("plugin upgrade"), { name: "AbortError" })
    const read = jest.spyOn(getDb().providerCatalogState, "get").mockRejectedValueOnce(abort)
    try {
      render(<ModelCatalogSection />)
      await screen.findByText("GPT Test")
      expect(read).toHaveBeenCalledTimes(2)
      expect(mockGetCatalogSnapshot.mock.calls).toEqual([["r1"]])
    } finally {
      read.mockRestore()
    }
  })

  it("loads a fresh snapshot for each target, even with the same active revision id", async () => {
    const { unmount } = render(<ModelCatalogSection />)
    await screen.findByText("GPT Test")
    let release!: (value: typeof snapshot) => void
    mockGetCatalogSnapshot.mockImplementationOnce(
      () =>
        new Promise<typeof snapshot>((resolve) => {
          release = resolve
        })
    )
    try {
      act(() => activateAccountDatabase("catalog-views", "paired"))
      expect(screen.queryByText("GPT Test")).not.toBeInTheDocument()
      expect(screen.getByText("loading")).toBeInTheDocument()
      await setActiveRevision("r1")
      await waitFor(() => expect(mockGetCatalogSnapshot).toHaveBeenCalledTimes(2))
      act(() => clearAccountDatabaseSelection())
      await screen.findByText("GPT Test")
      expect(mockGetCatalogSnapshot.mock.calls).toEqual([["r1"], ["r1"], ["r1"]])
      const reads = searchModels.mock.calls.length
      await act(async () => release({ ...snapshot, aliases: [] }))
      expect(searchModels).toHaveBeenCalledTimes(reads)
      expect(screen.getByText("GPT Test")).toBeInTheDocument()
    } finally {
      unmount()
      activateAccountDatabase("catalog-views", "paired")
      await getDb().delete()
      clearAccountDatabaseSelection()
      mockGetCatalogSnapshot.mockReset().mockResolvedValue(snapshot)
    }
  })

  it("shows a newly hydrated index without rereading an unchanged revision", async () => {
    searchModels.mockReturnValueOnce([])
    render(<ModelCatalogSection />)
    await screen.findByText("emptyTitle")
    act(() => bumpProviderCatalogRevision())
    await screen.findByText("GPT Test")
    expect(mockGetCatalogSnapshot).toHaveBeenCalledTimes(1)
  })

  it("shows recovery and reports a snapshot failure in the active target", async () => {
    const warn = jest.spyOn(loggers.store, "warn").mockImplementation(() => undefined)
    const error = new Error("snapshot read failed")
    mockGetCatalogSnapshot.mockRejectedValueOnce(error)
    try {
      render(<ModelCatalogSection />)
      await screen.findByText("recoveryTitle")
      expect(warn).toHaveBeenCalledWith("Provider catalog snapshot read failed", { error })
      expect(mockGetCatalogSnapshot).toHaveBeenCalledTimes(1)
    } finally {
      warn.mockRestore()
    }
  })

  it("renders the virtualized catalog, filters, and routed offering id", async () => {
    render(<ModelCatalogSection />)
    await screen.findByText("GPT Test")

    expect(screen.getByRole("heading", { name: "title" })).toBeInTheDocument()
    expect(screen.getByPlaceholderText("searchPlaceholder")).toBeInTheDocument()
    expect(screen.getByText("GPT Test")).toBeInTheDocument()

    fireEvent.click(screen.getByText("GPT Test"))

    expect(screen.getByText("routedId: gpt-test")).toBeInTheDocument()
    expect(screen.getByText("OpenAI")).toBeInTheDocument()
    expect(screen.getByText("openai:gpt-next")).toBeInTheDocument()
  })

  it("reveals row capabilities and context at the shared settings pane tiers", async () => {
    const { container } = render(<ModelCatalogSection />)
    await screen.findByText("GPT Test")
    expect(
      container.querySelector(
        `[class*="@[${SETTINGS_LIST_DETAIL_COLLAPSE}px]/settings-pane:inline-flex"]`
      )
    ).not.toBeNull()
    const context = container.querySelector(
      `[class*="@[${SETTINGS_PANE_TIERS.compact}px]/settings-pane:inline"]`
    )
    expect(context).not.toBeNull()
    expect(context?.textContent).toMatch(/64/i)
  })

  it("switches from recommended Certified mode to advanced catalog mode", async () => {
    render(<ModelCatalogSection />)
    await screen.findByText("GPT Test")

    fireEvent.click(screen.getByRole("switch"))

    expect(searchModels).toHaveBeenLastCalledWith(expect.objectContaining({ tiers: undefined }))
  })

  describe("search", () => {
    const search = (value: string) =>
      fireEvent.change(screen.getByPlaceholderText("searchPlaceholder"), { target: { value } })

    it.each([
      ["its name", "gpt TEST"],
      ["words in any order", "test openai"],
      ["an old name", "legacy:gpt"],
      ["a provider that offers it", "OpenAI"],
    ])("finds a model by %s", async (_, query) => {
      render(<ModelCatalogSection />)
      await screen.findByText("GPT Test")
      search(query)
      expect(screen.getByText("GPT Test")).toBeInTheDocument()
    })

    it("answers with the keystroke, and again when a filter brings in other models", async () => {
      render(<ModelCatalogSection />)
      await screen.findByText("GPT Test")
      search("claude")
      expect(screen.queryByText("GPT Test")).not.toBeInTheDocument()
      expect(screen.getByText("emptyTitle")).toBeInTheDocument()

      const [{ model, offerings }] = searchModels()
      searchModels.mockReturnValueOnce([
        { model: { ...model, id: "anthropic:claude", name: "Claude" }, offerings },
      ])
      fireEvent.click(screen.getByRole("switch"))
      expect(screen.getByText("Claude")).toBeInTheDocument()
    })
  })

  it("reads a revision once, and again only when another becomes active", async () => {
    const { rerender } = render(<ModelCatalogSection />)
    await screen.findByText("GPT Test")
    rerender(<ModelCatalogSection />)
    expect(mockGetCatalogSnapshot.mock.calls).toEqual([["r1"]])

    await setActiveRevision("r2")
    await waitFor(() => expect(mockGetCatalogSnapshot.mock.calls).toEqual([["r1"], ["r2"]]))
    // The old catalog stays on screen while the next one is read.
    expect(screen.getByText("GPT Test")).toBeInTheDocument()
  })
})
