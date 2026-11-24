/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

let mockLive: unknown
jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: () => mockLive,
}))
jest.mock("@/lib/retrieval/settings-store", () => ({
  observeRetrievalSettings: jest.fn(),
  saveRetrievalSettings: jest.fn(),
}))
jest.mock("@/hooks/use-platform", () => ({ usePlatform: jest.fn() }))
jest.mock("@cognia/vector/readiness", () => ({ verifyVectorBackendReadiness: jest.fn() }))
jest.mock("@tauri-apps/api/core", () => ({ invoke: jest.fn() }))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
// The model pickers read the user's providers from the settings store; a
// plain select stands in for them here.
jest.mock("@/components/settings/common/model-override-fields", () => ({
  useUtilityProviderOptions: () => [{ id: "openai", name: "OpenAI" }],
  ModelOverrideFields: ({
    value,
    onChange,
    labels,
  }: {
    value?: { providerOverride?: string; model?: string }
    onChange: (patch: { providerOverride?: string; model?: string }) => void
    labels: { provider: string; useDefault: string }
  }) => (
    <select
      aria-label={labels.provider}
      value={value?.providerOverride ?? ""}
      onChange={(event) =>
        onChange({ providerOverride: event.target.value || undefined, model: undefined })
      }
    >
      <option value="">{labels.useDefault}</option>
      <option value="openai">OpenAI</option>
    </select>
  ),
}))
// Radix Select as a native <select>, labelled by its trigger's aria-label.
jest.mock("@/components/ui/select", () => {
  const React = jest.requireActual("react") as typeof import("react")
  type Harvest = { ariaLabel?: string; options: Array<{ value: string; label: React.ReactNode }> }
  const collect = (node: React.ReactNode, sink: Harvest): void => {
    React.Children.forEach(node, (child) => {
      if (!React.isValidElement(child)) return
      const props = child.props as {
        children?: React.ReactNode
        value?: string
        "aria-label"?: string
      }
      const kind = (child.type as { displayName?: string }).displayName
      if (kind === "Trigger" && props["aria-label"]) sink.ariaLabel = props["aria-label"]
      if (kind === "Item") {
        sink.options.push({ value: props.value ?? "", label: props.children })
        return
      }
      collect(props.children, sink)
    })
  }
  const Trigger = ({ children }: { children?: React.ReactNode }) => <>{children}</>
  Trigger.displayName = "Trigger"
  const Item = ({ children }: { value: string; children: React.ReactNode }) => <>{children}</>
  Item.displayName = "Item"
  const Select = ({
    value,
    onValueChange,
    children,
  }: {
    value: string
    onValueChange: (value: string) => void
    children: React.ReactNode
  }) => {
    const harvest: Harvest = { options: [] }
    collect(children, harvest)
    return (
      <select
        aria-label={harvest.ariaLabel}
        value={value}
        onChange={(event) => onValueChange(event.target.value)}
      >
        {harvest.options.map((option) => (
          <option key={option.value} value={option.value}>
            {typeof option.label === "string" ? option.label : option.value}
          </option>
        ))}
      </select>
    )
  }
  return {
    Select,
    SelectTrigger: Trigger,
    SelectContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    SelectValue: () => null,
    SelectItem: Item,
  }
})

import { toast } from "sonner"
import { usePlatform } from "@/hooks/use-platform"
import { saveRetrievalSettings } from "@/lib/retrieval/settings-store"
import { DEFAULT_RETRIEVAL_SETTINGS, type RetrievalSettings } from "@/types/retrieval/settings"
import { RetrievalSettingsSection } from "./retrieval-settings-section"

const mockedSave = saveRetrievalSettings as jest.MockedFunction<typeof saveRetrievalSettings>
const mockedToast = toast as unknown as { success: jest.Mock; error: jest.Mock }
const saveButton = () => screen.getByRole("button", { name: "Save retrieval settings" })

const ready: RetrievalSettings = {
  ...DEFAULT_RETRIEVAL_SETTINGS,
  storage: { vectorBackend: "native" },
  embedding: { provider: "openai", model: "text-embedding-3-small", apiKey: "sk" },
}

beforeEach(() => {
  jest.clearAllMocks()
  mockLive = DEFAULT_RETRIEVAL_SETTINGS
  jest.mocked(usePlatform).mockReturnValue("tauri")
  mockedSave.mockResolvedValue({ reindexQueued: false })
})

describe("RetrievalSettingsSection", () => {
  it("says the index is keyword only until an embedding model is usable", () => {
    render(<RetrievalSettingsSection />)
    expect(screen.getByTestId("retrieval-index-mode")).toHaveAttribute("data-mode", "keyword")
    expect(screen.getByTestId("retrieval-index-mode")).toHaveTextContent("Keyword only")
    expect(screen.getByText(/indexed and searched by keyword only/i)).toBeInTheDocument()
  })

  it("names the model and the store once the embedding is ready", () => {
    mockLive = ready
    render(<RetrievalSettingsSection />)
    expect(screen.getByTestId("retrieval-index-mode")).toHaveTextContent(
      "openai · text-embedding-3-small on Native (local SQLite)"
    )
  })

  it("asks a cloud provider for its key and a local engine for its URL", async () => {
    const user = userEvent.setup()
    render(<RetrievalSettingsSection />)
    expect(screen.getByLabelText("API key")).toHaveAttribute("type", "password")
    expect(screen.queryByLabelText("Base URL")).toBeNull()
    await user.selectOptions(screen.getByLabelText("Provider"), "ollama")
    expect(screen.getByLabelText("Base URL")).toBeInTheDocument()
    expect(screen.queryByLabelText("API key")).toBeNull()
  })

  it("saves the embedding and announces the rebuild it queued", async () => {
    mockedSave.mockResolvedValue({ reindexQueued: true })
    const user = userEvent.setup()
    render(<RetrievalSettingsSection />)
    await user.type(screen.getByLabelText("API key"), "sk-new")
    await user.click(saveButton())
    await waitFor(() =>
      expect(mockedSave).toHaveBeenCalledWith(
        expect.objectContaining({ embedding: expect.objectContaining({ apiKey: "sk-new" }) })
      )
    )
    expect(mockedToast.success).toHaveBeenCalledWith(
      expect.stringContaining("every index is being rebuilt")
    )
  })

  it("sets the shared budget of the turn's retrieved knowledge, clamped to its bounds", async () => {
    const user = userEvent.setup()
    render(<RetrievalSettingsSection />)
    const topK = screen.getByLabelText("Excerpts per message")
    expect(topK).toHaveValue(8)
    fireEvent.change(topK, { target: { value: "99" } })
    fireEvent.blur(topK)
    const tokens = screen.getByLabelText("Token budget")
    fireEvent.change(tokens, { target: { value: "6000" } })
    fireEvent.blur(tokens)
    await user.click(saveButton())
    await waitFor(() =>
      expect(mockedSave).toHaveBeenCalledWith(
        expect.objectContaining({ budget: { topK: 50, tokenBudget: 6000 } })
      )
    )
  })

  it("reports a failed save", async () => {
    mockedSave.mockRejectedValue(new Error("keyring locked"))
    const user = userEvent.setup()
    render(<RetrievalSettingsSection />)
    await user.click(saveButton())
    await waitFor(() =>
      expect(mockedToast.error).toHaveBeenCalledWith(expect.stringContaining("keyring locked"))
    )
  })

  it("edits the vector store on desktop", async () => {
    const user = userEvent.setup()
    render(<RetrievalSettingsSection />)
    await user.selectOptions(screen.getByLabelText("Backend"), "qdrant")
    await user.type(screen.getByLabelText("URL"), "http://q")
    await user.click(saveButton())
    await waitFor(() =>
      expect(mockedSave).toHaveBeenCalledWith(
        expect.objectContaining({
          storage: expect.objectContaining({
            vectorBackend: "qdrant",
            qdrant: { url: "http://q" },
          }),
        })
      )
    )
  })

  it("keeps the vector store desktop-only in the browser", () => {
    jest.mocked(usePlatform).mockReturnValue("web")
    render(<RetrievalSettingsSection />)
    expect(screen.queryByLabelText("Backend")).toBeNull()
    expect(screen.getByText(/available in the desktop app/i)).toBeInTheDocument()
  })

  it("turns reranking on with a picked model, and clears the pick back to lexical", async () => {
    const user = userEvent.setup()
    render(<RetrievalSettingsSection />)
    await user.click(screen.getByLabelText("Rerank retrieved results"))
    await user.selectOptions(screen.getByLabelText("Rerank model provider"), "openai")
    await user.click(saveButton())
    await waitFor(() =>
      expect(mockedSave).toHaveBeenLastCalledWith(
        expect.objectContaining({
          reranker: { enabled: true, model: { providerOverride: "openai" } },
        })
      )
    )

    await user.selectOptions(screen.getByLabelText("Rerank model provider"), "")
    await user.click(saveButton())
    await waitFor(() =>
      expect(mockedSave).toHaveBeenLastCalledWith(
        expect.objectContaining({ reranker: { enabled: true } })
      )
    )
  })

  it("turns query expansion on with a strategy and a model", async () => {
    const user = userEvent.setup()
    render(<RetrievalSettingsSection />)
    await user.click(screen.getByLabelText("Expand queries with a model"))
    await user.selectOptions(screen.getByLabelText("Expansion strategy"), "stepback")
    await user.selectOptions(screen.getByLabelText("Expansion model provider"), "openai")
    await user.click(saveButton())
    await waitFor(() =>
      expect(mockedSave).toHaveBeenCalledWith(
        expect.objectContaining({
          queryExpansion: {
            enabled: true,
            strategy: "stepback",
            model: { providerOverride: "openai" },
          },
        })
      )
    )
  })
})
