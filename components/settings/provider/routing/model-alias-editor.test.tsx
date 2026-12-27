import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { ModelMapping } from "@cognia/provider-types/model-mapping"

import providers from "@/i18n/messages/en/providers.json"
import { AliasNameError } from "@/lib/ai/routing/alias-name"

import { ModelAliasEditor } from "./model-alias-editor"

const strings = providers.routingView

const upsertModelMapping = jest.fn().mockResolvedValue(undefined)
const openai = {
  providerId: "openai",
  enabled: true,
  apiKey: "key-under-test",
  enabledModels: ["gpt-4o-mini"],
}
const stateRef: { current: Record<string, unknown> } = {
  current: {
    settings: {
      providerSettings: { openai },
      customProviders: [],
      modelMappings: [],
    },
    upsertModelMapping,
  },
}

jest.mock("@/stores/settings", () => ({
  useSettingsStore: (selector: (state: unknown) => unknown) => selector(stateRef.current),
}))

const existing: ModelMapping = {
  id: "m1",
  alias: "fast",
  providers: [{ providerId: "openai", modelId: "gpt-4o-mini" }],
  distribution: "priority",
  enabled: true,
  createdAt: 1,
  updatedAt: 1,
}

beforeEach(() => upsertModelMapping.mockClear())

describe("ModelAliasEditor", () => {
  // The dialog is a grid, whose column grows with its content unless told not to.
  it("keeps its form as narrow as the dialog", () => {
    render(<ModelAliasEditor open onOpenChange={jest.fn()} mapping={existing} />)
    const form = [...screen.getByRole("dialog").children].find((child) =>
      child.contains(screen.getByLabelText("Alias"))
    )
    expect(form).toHaveClass("min-w-0")
  })

  it("disables save for a new draft until alias + a valid entry exist", () => {
    render(<ModelAliasEditor open onOpenChange={jest.fn()} mapping={null} />)
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled()
  })

  it("seeds the draft from an existing mapping and saves edits", async () => {
    const user = userEvent.setup()
    const onOpenChange = jest.fn()
    render(<ModelAliasEditor open onOpenChange={onOpenChange} mapping={existing} />)

    const aliasInput = screen.getByLabelText("Alias")
    expect(aliasInput).toHaveValue("fast")
    await user.clear(aliasInput)
    await user.type(aliasInput, "  faster  ")
    await user.click(screen.getByRole("button", { name: "Save" }))

    expect(upsertModelMapping).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "m1",
        alias: "faster", // trimmed
        providers: [{ providerId: "openai", modelId: "gpt-4o-mini" }],
      })
    )
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("adds an empty entry row via Add entry (filtered out on save)", async () => {
    const user = userEvent.setup()
    render(<ModelAliasEditor open onOpenChange={jest.fn()} mapping={existing} />)
    await user.click(screen.getByRole("button", { name: "Add entry" }))
    // Two rows now visible.
    expect(screen.getByTestId("alias-entry-1")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Save" }))
    // The empty second entry never reaches the store.
    expect(upsertModelMapping).toHaveBeenCalledWith(
      expect.objectContaining({ providers: [{ providerId: "openai", modelId: "gpt-4o-mini" }] })
    )
  })

  it("switches distribution to weighted (weight inputs appear) and saves it", async () => {
    const user = userEvent.setup()
    render(<ModelAliasEditor open onOpenChange={jest.fn()} mapping={existing} />)
    await user.click(screen.getByRole("combobox", { name: "Distribution" }))
    await user.click(await screen.findByRole("option", { name: "Weighted" }))
    expect(screen.getByLabelText("Weight")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Save" }))
    expect(upsertModelMapping).toHaveBeenCalledWith(
      expect.objectContaining({ distribution: "weighted" })
    )
  })

  it("switches distribution to round robin and saves it", async () => {
    const user = userEvent.setup()
    render(<ModelAliasEditor open onOpenChange={jest.fn()} mapping={existing} />)
    await user.click(screen.getByRole("combobox", { name: "Distribution" }))
    await user.click(await screen.findByRole("option", { name: "Round robin" }))
    await user.click(screen.getByRole("button", { name: "Save" }))
    expect(upsertModelMapping).toHaveBeenCalledWith(
      expect.objectContaining({ distribution: "round-robin" })
    )
  })

  it("reorders entries with move down / move up and removes one", async () => {
    const user = userEvent.setup()
    const twoEntries = {
      ...existing,
      providers: [
        { providerId: "openai", modelId: "gpt-4o-mini" },
        { providerId: "openai", modelId: "gpt-4o-mini" },
      ],
    }
    render(<ModelAliasEditor open onOpenChange={jest.fn()} mapping={twoEntries} />)
    // Move the first entry down (swap), then remove the (now-second) one.
    await user.click(screen.getAllByRole("button", { name: "Move down" })[0])
    await user.click(screen.getAllByRole("button", { name: "Remove entry" })[1])
    await user.click(screen.getByRole("button", { name: "Save" }))
    expect(upsertModelMapping).toHaveBeenCalledWith(
      expect.objectContaining({
        providers: [{ providerId: "openai", modelId: "gpt-4o-mini" }],
      })
    )
  })

  it("toggles the enabled switch into the draft", async () => {
    const user = userEvent.setup()
    render(<ModelAliasEditor open onOpenChange={jest.fn()} mapping={existing} />)
    await user.click(screen.getByLabelText("Enabled"))
    await user.click(screen.getByRole("button", { name: "Save" }))
    expect(upsertModelMapping).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }))
  })

  describe("what keeps the alias from working", () => {
    const setSettings = (patch: Record<string, unknown>) => {
      const before = stateRef.current
      stateRef.current = {
        ...before,
        settings: { ...(before.settings as Record<string, unknown>), ...patch },
      }
      return () => {
        stateRef.current = before
      }
    }
    let restore: () => void = () => undefined
    afterEach(() => restore())

    it.each([
      ["Auto", strings.aliasNameReserved],
      [" SMART ", strings.aliasNameTaken],
    ])("explains while typing why %s cannot be the name", async (name, message) => {
      restore = setSettings({
        modelMappings: [existing, { ...existing, id: "m2", alias: "smart" }],
      })
      const user = userEvent.setup()
      render(<ModelAliasEditor open onOpenChange={jest.fn()} mapping={existing} />)
      const input = screen.getByLabelText("Alias")
      await user.clear(input)
      await user.type(input, name)
      expect(screen.getByRole("alert")).toHaveTextContent(message)
      expect(input).toBeInvalid()
      expect(input).toHaveAccessibleDescription(message)
      expect(screen.getByRole("button", { name: "Save" })).toBeDisabled()

      await user.type(input, "er")
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
      expect(screen.getByRole("button", { name: "Save" })).toBeEnabled()
    })

    it("keeps the dialog open when another window took the name first", async () => {
      upsertModelMapping.mockRejectedValueOnce(new AliasNameError("taken", "fast"))
      const onOpenChange = jest.fn()
      const user = userEvent.setup()
      render(<ModelAliasEditor open onOpenChange={onOpenChange} mapping={existing} />)
      await user.click(screen.getByRole("button", { name: "Save" }))
      expect(await screen.findByRole("alert")).toHaveTextContent(strings.aliasNameTaken)
      expect(onOpenChange).not.toHaveBeenCalled()

      await user.type(screen.getByLabelText("Alias"), "er")
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    })

    it("says that a save failed, and lets it be tried again", async () => {
      upsertModelMapping.mockRejectedValueOnce(new Error("disk full"))
      const user = userEvent.setup()
      render(<ModelAliasEditor open onOpenChange={jest.fn()} mapping={existing} />)
      await user.click(screen.getByRole("button", { name: "Save" }))
      expect(await screen.findByRole("alert")).toHaveTextContent(strings.aliasSaveFailed)
      expect(screen.getByRole("button", { name: "Save" })).toBeEnabled()
    })

    it("warns that no model can run but still saves", async () => {
      const { unmount } = render(
        <ModelAliasEditor open onOpenChange={jest.fn()} mapping={existing} />
      )
      expect(screen.queryByText(strings.aliasNothingRuns)).not.toBeInTheDocument()
      unmount()

      restore = setSettings({ providerSettings: { openai: { ...openai, enabled: false } } })
      render(<ModelAliasEditor open onOpenChange={jest.fn()} mapping={existing} />)
      expect(screen.getByText(strings.aliasNothingRuns)).toBeInTheDocument()
      expect(screen.getByText(/OpenAI is skipped: the provider is turned off/)).toBeInTheDocument()
      expect(screen.getByRole("button", { name: "Save" })).toBeEnabled()
    })
  })
})
