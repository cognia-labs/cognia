import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { mountWindowedRows } from "@/lib/testing/windowed-rows"
import { DefaultModelPicker } from "./default-model-picker"
import { PROVIDERS } from "@cognia/provider-types/provider"
import { externalAgentProviderId } from "@/lib/ai/agent/external/session/session-models"

const save = jest.fn()
type AnySettings = Record<string, unknown>
const stateRef: { current: { settings: AnySettings } } = {
  current: {
    settings: {
      providerSettings: {
        openai: {
          providerId: "openai",
          enabled: true,
          apiKey: "k",
          defaultModel: "gpt-4o-mini",
          enabledModels: ["gpt-4o-mini", "gpt-4.1"],
        },
        anthropic: {
          providerId: "anthropic",
          enabled: true,
          defaultModel: "claude-haiku-4-5",
          enabledModels: ["claude-haiku-4-5"],
        },
      },
      customProviders: [],
      defaultModel: "gpt-4o-mini",
      defaultProvider: "openai",
    },
  },
}

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${Object.values(values).join(",")}` : key,
}))

jest.mock("@/stores/settings", () => ({
  useSettingsStore: (selector: (state: unknown) => unknown) =>
    selector({
      settings: stateRef.current.settings,
      save: (...args: unknown[]) => save(...args),
    }),
}))

mountWindowedRows()

describe("DefaultModelPicker", () => {
  beforeEach(() => {
    save.mockClear()
    stateRef.current = {
      settings: {
        providerSettings: {
          openai: {
            providerId: "openai",
            enabled: true,
            apiKey: "k",
            defaultModel: "gpt-4o-mini",
            enabledModels: ["gpt-4o-mini", "gpt-4.1"],
          },
        },
        customProviders: [],
        defaultModel: "gpt-4o-mini",
        defaultProvider: "openai",
      },
    }
  })

  it("renders the trigger labelled with the active model", () => {
    render(<DefaultModelPicker />)
    expect(screen.getByRole("button", { name: /^modelLabel/ })).toBeInTheDocument()
    expect(screen.getByTestId("default-model")).toHaveTextContent("GPT-4o Mini")
  })

  it("renders 'No default selected' label when settings has no defaultModel", () => {
    stateRef.current = {
      settings: {
        ...stateRef.current.settings,
        defaultModel: undefined as unknown as string,
        defaultProvider: undefined as unknown as string,
      },
    }
    render(<DefaultModelPicker />)
    expect(screen.getByText("modelUnset")).toBeInTheDocument()
  })

  it("says that a default provider without a model runs its own default", () => {
    stateRef.current = {
      settings: { ...stateRef.current.settings, defaultModel: undefined as unknown as string },
    }
    render(<DefaultModelPicker />)
    expect(screen.getByText("providerDefault:OpenAI")).toBeInTheDocument()
  })

  it("opening the popover shows model options", async () => {
    const user = userEvent.setup()
    render(<DefaultModelPicker />)
    await user.click(screen.getByRole("button", { name: /^modelLabel/ }))
    expect(screen.getByText("gpt-4.1")).toBeInTheDocument()
  })

  it("selecting a model persists provider+model via save", async () => {
    const user = userEvent.setup()
    render(<DefaultModelPicker />)
    await user.click(screen.getByRole("button", { name: /^modelLabel/ }))
    await user.click(screen.getByText("gpt-4.1"))
    expect(save).toHaveBeenCalledWith({
      defaultModel: "gpt-4.1",
      defaultProvider: "openai",
    })
  })

  it("the empty choice persists undefined provider+model", async () => {
    const user = userEvent.setup()
    render(<DefaultModelPicker />)
    await user.click(screen.getByRole("button", { name: /^modelLabel/ }))
    await user.click(screen.getByRole("option", { name: "modelUnset" }))
    expect(save).toHaveBeenCalledWith({
      defaultModel: undefined,
      defaultProvider: undefined,
    })
  })

  it("resolves an agent-owned app default away and says which agent holds it", () => {
    // The composer writes an external agent's own model to the app default when
    // a model is picked on a chat with no row yet. No provider serves that id,
    // and `resolveSendOptions` drops it, so this page must not claim it as the
    // sidecar's default.
    stateRef.current = {
      settings: {
        ...stateRef.current.settings,
        defaultModel: "commandcode/meta/muse-spark-1.3-contributor",
        defaultProvider: externalAgentProviderId("pi-rpc"),
      },
    }
    render(<DefaultModelPicker />)
    expect(
      screen.queryByText("commandcode/meta/muse-spark-1.3-contributor")
    ).not.toBeInTheDocument()
    expect(screen.getByText("modelUnset")).toBeInTheDocument()
    expect(screen.getByTestId("default-model-agent-owned")).toHaveTextContent(
      "modelAgentOwned:pi-rpc"
    )
  })

  it("shows a stored default this device lacks, with a warning", () => {
    stateRef.current = {
      settings: {
        ...stateRef.current.settings,
        defaultModel: "relay-large",
        defaultProvider: "relay-on-the-laptop",
      },
    }
    render(<DefaultModelPicker />)
    expect(screen.getByTestId("default-model")).toHaveTextContent("relay-large")
    expect(screen.getByTestId("model-field-note")).toHaveTextContent("providerUnavailable")
  })

  it("names no agent for the legacy unscoped marker", () => {
    stateRef.current = {
      settings: {
        ...stateRef.current.settings,
        defaultModel: "commandcode/meta/muse-spark-1.3-contributor",
        defaultProvider: "cognia:external-agent",
      },
    }
    render(<DefaultModelPicker />)
    expect(screen.getByTestId("default-model-agent-owned")).toHaveTextContent(
      "modelAgentOwnedUnnamed"
    )
  })

  it("says nothing about external agents for an ordinary provider default", () => {
    render(<DefaultModelPicker />)
    expect(screen.queryByTestId("default-model-agent-owned")).not.toBeInTheDocument()
  })

  it("offers to drop a stale agent-owned default, which the picker shows as unset", async () => {
    stateRef.current = {
      settings: {
        ...stateRef.current.settings,
        defaultModel: "commandcode/meta/muse-spark-1.3-contributor",
        defaultProvider: externalAgentProviderId("pi-rpc"),
      },
    }
    const user = userEvent.setup()
    render(<DefaultModelPicker />)
    await user.click(screen.getByRole("button", { name: "modelClearAgentOwned" }))
    expect(save).toHaveBeenCalledWith({
      defaultModel: undefined,
      defaultProvider: undefined,
    })
  })

  it("offers nothing to clear when there is no default at all", async () => {
    stateRef.current = {
      settings: {
        ...stateRef.current.settings,
        defaultModel: undefined,
        defaultProvider: undefined,
      },
    }
    const user = userEvent.setup()
    render(<DefaultModelPicker />)
    await user.click(screen.getByRole("button", { name: /^modelLabel/ }))
    expect(screen.queryByRole("option", { name: "modelUnset" })).not.toBeInTheDocument()
  })

  it("offers the anthropic catalog when no providers are configured", async () => {
    stateRef.current = {
      settings: {
        providerSettings: {},
        customProviders: [],
        defaultModel: undefined,
        defaultProvider: undefined,
      },
    }
    const user = userEvent.setup()
    render(<DefaultModelPicker />)
    await user.click(screen.getByRole("button", { name: /^modelLabel/ }))
    expect(screen.getByRole("listbox")).toHaveTextContent(PROVIDERS.anthropic.defaultModel)
  })

  it("says so when every provider is switched off", async () => {
    stateRef.current = {
      settings: {
        providerSettings: { anthropic: { providerId: "anthropic", enabled: false } },
        customProviders: [],
        defaultModel: undefined,
        defaultProvider: undefined,
      },
    }
    const user = userEvent.setup()
    render(<DefaultModelPicker />)
    await user.click(screen.getByRole("button", { name: /^modelLabel/ }))
    expect(screen.queryAllByRole("option")).toHaveLength(0)
    expect(screen.getByText("noProviders")).toBeInTheDocument()
  })
})
