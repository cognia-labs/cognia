import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { ModelMapping } from "@cognia/provider-types/model-mapping"

import providers from "@/i18n/messages/en/providers.json"

import { aliasesFollowHost } from "@/lib/ai/routing/alias-authority"

import { ModelAliasList } from "./model-alias-list"

const strings = providers.routingView

const removeModelMapping = jest.fn().mockResolvedValue(undefined)
const upsertModelMapping = jest.fn().mockResolvedValue(undefined)
const stateRef: { current: Record<string, unknown> } = { current: {} }

jest.mock("@/stores/settings", () => ({
  useSettingsStore: (selector: (state: unknown) => unknown) => selector(stateRef.current),
}))

jest.mock("@/lib/ai/routing/alias-authority", () => ({ aliasesFollowHost: jest.fn(() => false) }))

const mapping = (id: string, alias: string, over: Partial<ModelMapping> = {}): ModelMapping => ({
  id,
  alias,
  providers: [
    { providerId: "groq", modelId: "llama" },
    { providerId: "openai", modelId: "gpt-4o-mini" },
  ],
  distribution: "priority",
  enabled: true,
  createdAt: 1,
  updatedAt: 1,
  ...over,
})

const keyed = (providerId: string) => ({ providerId, enabled: true, apiKey: "key-under-test" })

function setSettings(mappings: ModelMapping[], settings: Record<string, unknown> = {}) {
  stateRef.current = {
    settings: {
      modelMappings: mappings,
      providerSettings: { groq: keyed("groq"), openai: keyed("openai") },
      customProviders: [],
      ...settings,
    },
    removeModelMapping,
    upsertModelMapping,
  }
}

beforeEach(() => {
  removeModelMapping.mockClear()
  upsertModelMapping.mockClear()
})

describe("ModelAliasList", () => {
  it("shows the empty state when no aliases exist", () => {
    setSettings([])
    render(<ModelAliasList />)
    expect(screen.getByText("No aliases yet")).toBeInTheDocument()
  })

  it("renders alias rows with their fallback chain and disabled badge", () => {
    setSettings([mapping("m1", "fast"), mapping("m2", "smart", { enabled: false })])
    render(<ModelAliasList />)
    expect(screen.getByTestId("alias-row-fast")).toBeInTheDocument()
    expect(screen.getAllByText("llama · Groq").length).toBeGreaterThan(0)
    expect(screen.getByText("Disabled")).toBeInTheDocument()
  })

  it("deletes an alias through the store action", async () => {
    const user = userEvent.setup()
    setSettings([mapping("m1", "fast")])
    render(<ModelAliasList />)
    await user.click(screen.getByRole("button", { name: "Delete alias" }))
    expect(removeModelMapping).toHaveBeenCalledWith("m1")
  })

  it("opens the editor pre-seeded from the edit button", async () => {
    const user = userEvent.setup()
    setSettings([mapping("m1", "fast")])
    render(<ModelAliasList />)
    await user.click(screen.getByRole("button", { name: "Edit alias" }))
    const dialog = await screen.findByRole("dialog")
    expect(dialog).toBeInTheDocument()
    expect(screen.getByLabelText("Alias")).toHaveValue("fast")
  })

  it("opens the editor dialog from the add button", async () => {
    const user = userEvent.setup()
    setSettings([])
    render(<ModelAliasList />)
    await user.click(screen.getByRole("button", { name: /Add alias/ }))
    expect(await screen.findByRole("dialog")).toBeInTheDocument()
  })

  it("names each way of spreading requests", () => {
    setSettings([
      mapping("m1", "a"),
      mapping("m2", "b", { distribution: "weighted" }),
      mapping("m3", "c", { distribution: "round-robin" }),
    ])
    render(<ModelAliasList />)
    expect(screen.getByTestId("alias-row-a")).toHaveTextContent(strings.distributionPriority)
    expect(screen.getByTestId("alias-row-b")).toHaveTextContent(strings.distributionWeighted)
    expect(screen.getByTestId("alias-row-c")).toHaveTextContent(strings.distributionRoundRobin)
  })

  describe("aliases that do nothing", () => {
    const row = (alias: string) => screen.getByTestId(`alias-row-${alias}`)

    it("points at the second of two names and at a reserved one, not at the first", () => {
      setSettings([mapping("m1", "fast"), mapping("m2", "FAST"), mapping("m3", "auto")])
      render(<ModelAliasList />)
      expect(row("fast")).not.toHaveTextContent(/Never used/)
      expect(row("FAST")).toHaveTextContent(strings.aliasUnusedTaken)
      expect(row("auto")).toHaveTextContent(strings.aliasUnusedReserved)
    })

    it("lets an alias serve a name while the one above it is off", () => {
      setSettings([mapping("m1", "fast", { enabled: false }), mapping("m2", "FAST")])
      render(<ModelAliasList />)
      expect(screen.queryByText(/Never used/)).not.toBeInTheDocument()
    })

    it.each([
      [
        "its providers are off",
        { providerSettings: { groq: { ...keyed("groq"), enabled: false } } },
      ],
      ["no provider exists any more", { providerSettings: {}, only: "removed-provider" }],
      ["the routing settings keep them out", { autoRouting: { excludedProviders: ["groq"] } }],
    ])(
      "says that nothing can run when %s",
      (_, { only = "groq", ...settings }: { only?: string; [key: string]: unknown }) => {
        setSettings(
          [mapping("m1", "fast", { providers: [{ providerId: only, modelId: "llama" }] })],
          settings
        )
        render(<ModelAliasList />)
        expect(row("fast")).toHaveTextContent(strings.aliasNothingRuns)
      }
    )

    it("stays quiet while one of the models can run, and about an alias that is off", () => {
      setSettings(
        [mapping("m1", "fast"), mapping("m2", "off", { enabled: false, providers: [] })],
        {
          providerSettings: { groq: { ...keyed("groq"), enabled: false }, openai: keyed("openai") },
        }
      )
      render(<ModelAliasList />)
      expect(screen.queryByText(strings.aliasNothingRuns)).not.toBeInTheDocument()
      expect(row("off")).not.toHaveTextContent(/skipped/)
    })

    it("names each model that is skipped and why, beside the ones that can run", () => {
      setSettings([mapping("m1", "fast")], {
        providerSettings: { groq: { ...keyed("groq"), enabled: false }, openai: keyed("openai") },
      })
      render(<ModelAliasList />)
      expect(row("fast")).toHaveTextContent("llama · Groq is skipped: the provider is turned off.")
      expect(row("fast")).not.toHaveTextContent(/OpenAI is skipped/)
    })
  })

  describe("on a paired device", () => {
    beforeEach(() => jest.mocked(aliasesFollowHost).mockReturnValue(true))
    afterEach(() => jest.mocked(aliasesFollowHost).mockReturnValue(false))

    it("shows the Host's aliases with what cannot run here, and offers no edit", () => {
      setSettings([mapping("m1", "fast")], { providerSettings: { openai: keyed("openai") } })
      render(<ModelAliasList />)
      expect(screen.getByRole("note")).toHaveTextContent(strings.aliasesFollowHost)
      expect(screen.getByTestId("alias-row-fast")).toHaveTextContent(
        "llama · Groq is skipped: the provider has no key or sign-in here."
      )
      expect(screen.queryByRole("button")).not.toBeInTheDocument()
    })

    it("says where aliases come from when the Host has none", () => {
      setSettings([])
      render(<ModelAliasList />)
      expect(screen.getByText(strings.noAliasesOnHost)).toBeInTheDocument()
      expect(screen.queryByRole("button")).not.toBeInTheDocument()
    })
  })
})
