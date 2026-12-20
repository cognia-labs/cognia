/**
 * @jest-environment jsdom
 */
import { render, screen, fireEvent } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { ExecutionSection } from "./section-execution"
import en from "@/i18n/messages/en.json"
import type { AgentTeam } from "@cognia/plugin-contract/types/agent/agent-team"

const updateTeamConfigMock = jest.fn()
jest.mock("@/stores/squads/agent-team-store/store", () => ({
  useAgentTeamStore: (selector: (s: unknown) => unknown) =>
    selector({ updateTeamConfig: (...a: unknown[]) => updateTeamConfigMock(...a) }),
}))
jest.mock("./settings-save-indicator", () => ({ markSettingsSaved: jest.fn() }))
jest.mock("../use-squad-app-settings", () => ({
  useSquadAppSettings: () => ({
    defaultProvider: "anthropic",
    defaultModel: "claude-sonnet-4-6",
    providerSettings: {
      anthropic: { enabled: true, apiKey: "k", defaultModel: "claude-sonnet-4-6" },
      openai: { enabled: true, apiKey: "k", defaultModel: "gpt-5.6" },
    },
  }),
}))
jest.mock("@/components/shared/model-select", () => ({
  ModelSelect: (props: {
    placeholder?: string
    onSelect: (choice: { providerId: string; modelId: string }) => void
    onResetToInherited?: () => void
  }) => (
    <div>
      <output data-testid="picker-placeholder">{props.placeholder}</output>
      <button onClick={() => props.onSelect({ providerId: "openai", modelId: "gpt-5.6" })}>
        Pick OpenAI
      </button>
      {props.onResetToInherited ? (
        <button onClick={props.onResetToInherited}>Reset model</button>
      ) : null}
    </div>
  ),
}))

// The binding field's deployment profile store: one turned-on OpenAI deployment.
jest.mock("@/hooks/data/use-client-live-query", () => ({
  useClientLiveQuery: () => [
    {
      id: "openai",
      providerRef: "openai",
      endpoint: "https://openai.example",
      transportProfileRef: "tp",
      credentialProfileRef: { kind: "legacy-provider-settings", providerId: "openai" },
      models: [],
      legacyProviderId: "openai",
      enabled: true,
    },
  ],
}))
jest.mock("@/lib/db/provider-profiles", () => ({ listDeploymentProfiles: async () => [] }))

function makeTeam(config: Partial<AgentTeam["config"]> = {}): AgentTeam {
  return {
    id: "team-1",
    name: "Team",
    teammateIds: [],
    status: "idle",
    config: {
      maxTeammates: 5,
      maxConcurrentTeammates: 3,
      executionMode: "coordinated",
      displayMode: "expanded",
      ...config,
    },
  } as unknown as AgentTeam
}

const renderSection = (team: AgentTeam) =>
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <ExecutionSection team={team} />
    </NextIntlClientProvider>
  )

beforeEach(() => jest.clearAllMocks())

describe("ExecutionSection", () => {
  it("renders the team default binding field and the depth input with its default", () => {
    renderSection(makeTeam())
    expect(screen.getByTestId("execution-section")).toBeInTheDocument()
    expect(screen.getByTestId("execution-binding-mode")).toBeInTheDocument()
    expect(screen.getByLabelText("Max Squad delegation depth")).toHaveValue(2)
  })

  it("saves the TEAM defaultExecution through the full-config update (no field loss)", async () => {
    renderSection(makeTeam({ defaultTimeout: 9_000 }))
    fireEvent.click(screen.getByTestId("execution-binding-mode"))
    fireEvent.click(await screen.findByRole("option", { name: "Pinned" }))
    expect(updateTeamConfigMock).toHaveBeenCalledWith(
      "team-1",
      expect.objectContaining({ defaultTimeout: 9_000, defaultExecution: { mode: "pinned" } })
    )
  })

  it("judges the Squad default binding against the Squad default pair, as a Squad default", () => {
    renderSection(
      makeTeam({
        defaultProvider: "anthropic",
        defaultModel: "claude-sonnet-4-6",
        defaultExecution: { mode: "pinned", deploymentRef: "openai" },
      })
    )
    // Both stated at the Squad level, so they must agree.
    expect(screen.getByTestId("execution-binding-preview")).toHaveAttribute(
      "data-issue",
      "provider_conflict"
    )
  })

  it("saves maxTeamDelegationDepth on blur and falls back to the default for garbage", () => {
    renderSection(makeTeam({ maxTeamDelegationDepth: 1 }))
    const input = screen.getByLabelText("Max Squad delegation depth")
    expect(input).toHaveValue(1)

    fireEvent.change(input, { target: { value: "3" } })
    fireEvent.blur(input)
    expect(updateTeamConfigMock).toHaveBeenCalledWith(
      "team-1",
      expect.objectContaining({ maxTeamDelegationDepth: 3 })
    )

    fireEvent.change(input, { target: { value: "-5" } })
    fireEvent.blur(input)
    expect(updateTeamConfigMock).toHaveBeenLastCalledWith(
      "team-1",
      expect.objectContaining({ maxTeamDelegationDepth: 2 })
    )
  })

  it("inherits the app default until the Squad names a member default pair", () => {
    renderSection(makeTeam())
    expect(screen.getByTestId("picker-placeholder")).toHaveTextContent(
      "Inherit · app default Anthropic · claude-sonnet-4-6"
    )
    expect(screen.getByText(/The lead keeps its own model/)).toBeInTheDocument()
  })

  it("saves the member default as one pair and resets both halves together", () => {
    renderSection(makeTeam({ defaultTimeout: 9_000 }))
    fireEvent.click(screen.getByRole("button", { name: "Pick OpenAI" }))
    expect(updateTeamConfigMock).toHaveBeenLastCalledWith(
      "team-1",
      expect.objectContaining({
        defaultTimeout: 9_000,
        defaultProvider: "openai",
        defaultModel: "gpt-5.6",
      })
    )
  })

  it("clears the member default pair without touching other fields", () => {
    renderSection(
      makeTeam({ defaultProvider: "openai", defaultModel: "gpt-5.6", defaultTimeout: 9_000 })
    )
    fireEvent.click(screen.getByRole("button", { name: "Reset model" }))
    const saved = updateTeamConfigMock.mock.calls.at(-1)?.[1] as AgentTeam["config"]
    expect(saved).not.toHaveProperty("defaultProvider")
    expect(saved).not.toHaveProperty("defaultModel")
    expect(saved.defaultTimeout).toBe(9_000)
  })

  it("saves a member default model typed by id on blur", () => {
    renderSection(makeTeam({ defaultProvider: "openai", defaultModel: "gpt-5.6" }))
    const input = screen.getByTestId("squad-default-model-manual")
    fireEvent.change(input, { target: { value: "gpt-5.6-mini" } })
    expect(updateTeamConfigMock).not.toHaveBeenCalled()
    fireEvent.blur(input)
    expect(updateTeamConfigMock).toHaveBeenLastCalledWith(
      "team-1",
      expect.objectContaining({ defaultProvider: "openai", defaultModel: "gpt-5.6-mini" })
    )
  })

  it("overrides and clears the members' default temperature", () => {
    renderSection(makeTeam())
    expect(screen.getByTestId("squad-default-temperature-note")).toHaveTextContent(
      "the lead keeps its own"
    )
    fireEvent.click(screen.getByTestId("squad-default-temperature-override"))
    expect(updateTeamConfigMock).toHaveBeenLastCalledWith(
      "team-1",
      expect.objectContaining({ defaultTemperature: 1 })
    )
  })

  it("clears an explicit 0 back to each provider's own temperature", () => {
    renderSection(makeTeam({ defaultTemperature: 0 }))
    fireEvent.click(screen.getByTestId("squad-default-temperature-override"))
    const saved = updateTeamConfigMock.mock.calls.at(-1)?.[1] as AgentTeam["config"]
    expect(saved).not.toHaveProperty("defaultTemperature")
  })
})
