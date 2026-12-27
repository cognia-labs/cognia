/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen, within, waitFor } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key,
}))

jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: (fn: () => unknown) => {
    try {
      return fn()
    } catch {
      return undefined
    }
  },
}))

// The execution binding field lists deployment profiles; none are saved here.
jest.mock("@/hooks/data/use-client-live-query", () => ({
  useClientLiveQuery: (_query: unknown, _deps: unknown, initial: unknown) => initial,
}))
jest.mock("@/lib/db/provider-profiles", () => ({ listDeploymentProfiles: async () => [] }))

jest.mock("@/lib/db/skills", () => ({ listSkills: jest.fn() }))
jest.mock("@/lib/db/mcp-servers", () => ({ listMcpServers: jest.fn() }))
jest.mock("@/lib/db/twins", () => ({ listTwins: jest.fn() }))

jest.mock("@/lib/plugin/registries/native-anthropic-tool-registry", () => ({
  listNativeAnthropicToolEntries: () => [],
}))
jest.mock("@/lib/plugin/registries/character-pack-registry", () => ({
  listAllPackCharacters: () => [],
}))
const resolveCharacterByIdMock = jest.fn<unknown, [string]>(() => undefined)
jest.mock("@/lib/db/characters", () => ({
  listCharacters: () => Promise.resolve([]),
  resolveCharacterById: (id: string) => resolveCharacterByIdMock(id),
}))
jest.mock("@/lib/agent/builtin-catalog/projection", () => ({
  resolveAllSubagents: () => ({}),
}))
jest.mock("@/lib/ai/agent/external/config/presets", () => ({
  getPresetConfig: jest.requireActual("@/lib/ai/agent/external/config/presets").getPresetConfig,
  getAvailablePresets: () => [],
  // `ExternalPresetSection` (inside the dialog) builds its picker from this.
  // Omitting it made every render in this file throw "getRunnablePresets is
  // not a function" the moment that section joined the tree.
  getRunnablePresets: () => [],
  getPresetDisplayInfo: () => null,
  // The runtime Select derives its options from the real preset catalog (via
  // `runtime-options`). Keep that export REAL — a hand-listed copy here would
  // reintroduce exactly the drift `runtime-options` exists to prevent.
  BUILTIN_EXECUTABLE_PRESET_IDS: jest.requireActual("@/lib/ai/agent/external/config/presets")
    .BUILTIN_EXECUTABLE_PRESET_IDS,
}))

jest.mock("@/components/agent/external-agent/cognia-model-picker", () => ({
  CogniaModelPicker: ({
    value,
    onChange,
  }: {
    value: unknown
    onChange: (binding: unknown) => void
  }) => (
    <div>
      <output>{JSON.stringify(value)}</output>
      <button onClick={() => onChange({ providerId: "", modelId: "" })}>
        Draft Cognia binding
      </button>
      <button
        onClick={() => onChange({ providerId: "kimi", modelId: "coder", accountId: "account-a" })}
      >
        Select Cognia binding
      </button>
      <button onClick={() => onChange(null)}>Clear Cognia binding</button>
    </div>
  ),
}))

const updateTeammateMock = jest.fn()
// The live rows Save merges onto; empty means "the row the dialog opened with".
const mockStoreState: { teammates?: Record<string, unknown> } = {}
jest.mock("@/stores/squads/agent-team-store/store", () => ({
  useAgentTeamStore: (selector: (state: unknown) => unknown) =>
    selector({ updateTeammate: updateTeammateMock, ...mockStoreState }),
}))

// The pair field's picker: one button per kind of choice it can report.
jest.mock("@/components/shared/model-select", () => ({
  ModelSelect: (props: {
    model: string
    provider: string
    placeholder?: string
    onSelect: (choice: { providerId: string; modelId: string }) => void
    onSelectAuto?: () => void
    onResetToInherited?: () => void
  }) => (
    <div>
      <output data-testid="model-select-value">
        {`${props.provider}|${props.model}|${props.placeholder ?? ""}`}
      </output>
      <button onClick={() => props.onSelect({ providerId: "openai", modelId: "gpt-5.6" })}>
        Pick OpenAI
      </button>
      <button onClick={() => props.onSelectAuto?.()}>Pick Auto</button>
      {props.onResetToInherited ? (
        <button onClick={props.onResetToInherited}>Reset model</button>
      ) : null}
    </div>
  ),
}))

const mockExternalAgents: Record<string, unknown> = {
  strict: {
    id: "strict",
    name: "Codex strict",
    enabled: true,
    metadata: { preset: "codex" },
    createdAt: "2025-01-01T00:00:00Z",
  },
  lenient: {
    id: "lenient",
    name: "Codex lenient",
    enabled: true,
    metadata: { preset: "codex-app-server" },
    createdAt: "2026-01-01T00:00:00Z",
  },
}
jest.mock("@/stores/agent/external-agent-store", () => ({
  useExternalAgentStore: (selector: (state: unknown) => unknown) =>
    selector({ agents: mockExternalAgents }),
}))

const mockSettings: { settings: unknown } = { settings: null }
jest.mock("@/stores/settings", () => ({
  useSettingsStore: (selector: (state: unknown) => unknown) => selector(mockSettings),
}))
jest.mock("./use-squad-app-settings", () => ({
  useSquadAppSettings: () => mockSettings.settings,
}))

import { TeammateConfigDialog } from "./teammate-config-dialog"
import { listTwins } from "@/lib/db/twins"
import { DEFAULT_TEAM_CONFIG } from "@cognia/plugin-contract/types/agent/agent-team"
import type { AgentTeam, AgentTeammate } from "@cognia/plugin-contract/types/agent/agent-team"

const listTwinsMock = listTwins as jest.Mock

const TWINS = [
  { id: "tw1", name: "Alice", createdAt: 0, updatedAt: 0 },
  { id: "tw2", name: "Bob", createdAt: 0, updatedAt: 0 },
]

/** Scope down to the twin `<Select>` via its label, since PresetEditor renders other selects too. */
function getTwinSelectTrigger() {
  const label = screen.getByText("rosterSection.twin")
  const block = label.closest("div")!
  return within(block).getByRole("combobox")
}

/** Click Save and return the one write it made. */
async function save(id = "t1") {
  fireEvent.click(screen.getByRole("button", { name: "save" }))
  await waitFor(() => expect(updateTeammateMock).toHaveBeenCalledTimes(1))
  const [writtenId, updates] = updateTeammateMock.mock.calls[0]
  expect(writtenId).toBe(id)
  return updates as Partial<AgentTeammate> & { config: AgentTeammate["config"] }
}

function pickRuntime(name: string) {
  fireEvent.click(
    within(screen.getByText("rosterSection.runtime").parentElement!).getByRole("combobox")
  )
  fireEvent.click(screen.getByRole("option", { name }))
}

const team: AgentTeam = {
  id: "team-1",
  name: "Test Team",
  description: "",
  task: "task",
  status: "idle",
  config: { ...DEFAULT_TEAM_CONFIG },
  leadId: "lead-1",
  teammateIds: ["lead-1", "t1"],
  taskIds: [],
  messageIds: [],
  progress: 0,
  totalTokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  createdAt: new Date(),
}

const teammate: AgentTeammate = {
  id: "t1",
  teamId: "team-1",
  name: "Alice",
  description: "Reviewer",
  role: "teammate",
  status: "idle",
  config: {},
  completedTaskIds: [],
  tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  progress: 0,
  createdAt: new Date(),
}

const lead: AgentTeammate = { ...teammate, id: "lead-1", name: "Lead", role: "lead" }

const SETTINGS = {
  defaultProvider: "anthropic",
  defaultModel: "claude-sonnet-4-6",
  providerSettings: {
    anthropic: { enabled: true, apiKey: "k", defaultModel: "claude-sonnet-4-6" },
    openai: { enabled: true, apiKey: "k", defaultModel: "gpt-5.6" },
  },
}

beforeEach(() => {
  updateTeammateMock.mockReset()
  delete mockStoreState.teammates
  listTwinsMock.mockReset()
  listTwinsMock.mockReturnValue(TWINS)
  mockSettings.settings = SETTINGS
})

describe("TeammateConfigDialog", () => {
  it("renders the dialog header keyed by teammate name", () => {
    render(
      <TeammateConfigDialog open={true} onOpenChange={() => {}} teammate={teammate} team={team} />
    )
    expect(screen.getByText(/title:/)).toBeInTheDocument()
    expect(screen.getByText(/Alice/)).toBeInTheDocument()
  })

  it("explains that the chosen agent backs the teammate", () => {
    render(
      <TeammateConfigDialog open={true} onOpenChange={() => {}} teammate={teammate} team={team} />
    )
    expect(screen.getByTestId("teammate-character-hint")).toHaveTextContent("characterHint")
  })

  it("mounts without throwing when team has no capability default pool or settings", () => {
    mockSettings.settings = null
    expect(() =>
      render(
        <TeammateConfigDialog open={true} onOpenChange={() => {}} teammate={teammate} team={team} />
      )
    ).not.toThrow()
  })

  it("hides the preset library's decoration and Advanced fields for a member", () => {
    render(<TeammateConfigDialog open onOpenChange={() => {}} teammate={teammate} team={team} />)
    expect(screen.queryByLabelText("Icon emoji")).not.toBeInTheDocument()
    expect(screen.queryByText("Category")).not.toBeInTheDocument()
    expect(screen.queryByText("Working directory")).not.toBeInTheDocument()
  })

  describe("one draft, written on Save", () => {
    it("writes nothing while editing and discards the draft on Cancel", () => {
      const onOpenChange = jest.fn()
      render(
        <TeammateConfigDialog open onOpenChange={onOpenChange} teammate={teammate} team={team} />
      )
      fireEvent.click(getTwinSelectTrigger())
      fireEvent.click(within(screen.getByRole("listbox")).getByText("Bob"))
      fireEvent.click(screen.getByTestId("teammate-sandbox-enabled"))
      expect(updateTeammateMock).not.toHaveBeenCalled()

      fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
      expect(onOpenChange).toHaveBeenCalledWith(false)
      expect(updateTeammateMock).not.toHaveBeenCalled()
    })

    it("merges only the changed fields onto the live row", async () => {
      // Opened before another surface pinned a twin and set a temperature.
      mockStoreState.teammates = {
        t1: { ...teammate, config: { specialization: "old", twinId: "tw1", temperature: 0.9 } },
      }
      render(
        <TeammateConfigDialog
          open
          onOpenChange={() => {}}
          teammate={{ ...teammate, config: { specialization: "old" } }}
          team={team}
        />
      )
      const input = screen.getByLabelText("rosterSection.specialization")
      fireEvent.change(input, { target: { value: " new " } })
      fireEvent.blur(input)
      const updates = await save()
      expect(updates).toEqual({
        config: { specialization: "new", twinId: "tw1", temperature: 0.9 },
      })
    })

    it("writes the name and description only when they changed", async () => {
      render(<TeammateConfigDialog open onOpenChange={() => {}} teammate={teammate} team={team} />)
      fireEvent.change(screen.getByDisplayValue("Alice"), { target: { value: "Alicia" } })
      const updates = await save()
      expect(updates.name).toBe("Alicia")
      expect(updates).not.toHaveProperty("description")
    })
  })

  describe("provider/model pair", () => {
    it("saves the picked pair together for an ordinary member", async () => {
      render(<TeammateConfigDialog open onOpenChange={() => {}} teammate={teammate} team={team} />)
      fireEvent.click(screen.getByRole("button", { name: "Pick OpenAI" }))
      const updates = await save()
      expect(updates.config).toMatchObject({ provider: "openai", model: "gpt-5.6" })
    })

    it("saves Auto as a routing target with no pinned provider", async () => {
      mockSettings.settings = { autoRouting: { enabled: true } }
      render(
        <TeammateConfigDialog
          open
          onOpenChange={() => {}}
          teammate={{ ...teammate, config: { provider: "openai", model: "gpt-5.6" } }}
          team={team}
        />
      )
      fireEvent.click(screen.getByRole("button", { name: "Pick Auto" }))
      const updates = await save()
      expect(updates.config.model).toBe("auto")
      expect(updates.config).not.toHaveProperty("provider")
    })

    it("resets both halves back to inherit", async () => {
      render(
        <TeammateConfigDialog
          open
          onOpenChange={() => {}}
          teammate={{ ...teammate, config: { provider: "openai", model: "gpt-5.6" } }}
          team={team}
        />
      )
      fireEvent.click(screen.getByRole("button", { name: "Reset model" }))
      const updates = await save()
      expect(updates.config).toEqual({})
    })

    it("names the Squad default a member inherits, and the app default for the lead", () => {
      const squad = {
        ...team,
        config: { ...team.config, defaultProvider: "openai" as const, defaultModel: "gpt-5.6" },
      }
      const { unmount } = render(
        <TeammateConfigDialog open onOpenChange={() => {}} teammate={teammate} team={squad} />
      )
      expect(screen.getByTestId("teammate-model-hint")).toHaveTextContent(
        /hint\.inherit.*inheritedTeam.*OpenAI · gpt-5\.6/
      )
      unmount()
      render(<TeammateConfigDialog open onOpenChange={() => {}} teammate={lead} team={squad} />)
      expect(screen.getByTestId("teammate-model-hint")).toHaveTextContent(
        /hint\.inherit.*inheritedApp.*claude-sonnet-4-6/
      )
    })

    it("lets the lead pick its own pair", async () => {
      render(<TeammateConfigDialog open onOpenChange={() => {}} teammate={lead} team={team} />)
      fireEvent.click(screen.getByRole("button", { name: "Pick OpenAI" }))
      const updates = await save("lead-1")
      expect(updates.config).toMatchObject({ provider: "openai", model: "gpt-5.6" })
    })

    it("offers an external member its agent's own model id instead of the provider picker", async () => {
      render(
        <TeammateConfigDialog
          open
          onOpenChange={() => {}}
          teammate={{ ...teammate, config: { runtime: "codex" } }}
          team={team}
        />
      )
      expect(screen.queryByRole("button", { name: "Pick OpenAI" })).not.toBeInTheDocument()
      const input = screen.getByTestId("teammate-model-native")
      fireEvent.change(input, { target: { value: "gpt-5.6-codex" } })
      fireEvent.blur(input)
      const updates = await save()
      expect(updates.config).toMatchObject({ runtime: "codex", model: "gpt-5.6-codex" })
    })
  })

  describe("effort and permission cap", () => {
    it("saves the member's effort and permission cap", async () => {
      render(<TeammateConfigDialog open onOpenChange={() => {}} teammate={teammate} team={team} />)
      fireEvent.click(screen.getByTestId("preset-effort"))
      fireEvent.click(await screen.findByRole("option", { name: "effort.high" }))
      fireEvent.click(screen.getByTestId("preset-permission-mode"))
      fireEvent.click(await screen.findByRole("option", { name: "permission.plan" }))
      const updates = await save()
      expect(updates.config).toMatchObject({ effort: "high", permissionMode: "plan" })
      expect(screen.getByTestId("capability-parameter-hint")).toHaveTextContent(
        "parameterHint.builtIn"
      )
    })

    it("says a member on a remote worker takes neither effort nor temperature", () => {
      render(
        <TeammateConfigDialog
          open
          onOpenChange={() => {}}
          teammate={{
            ...teammate,
            config: {
              provider: "openai",
              execution: { mode: "inherit", executionTarget: { mode: "auto" } },
            },
          }}
          team={team}
        />
      )
      expect(screen.getByTestId("capability-parameter-hint")).toHaveTextContent(
        "parameterHint.remote"
      )
      expect(screen.getByTestId("teammate-temperature-override")).toBeDisabled()
      expect(screen.getByTestId("teammate-temperature-note")).toHaveTextContent("reach.remote")
    })

    it("offers the lead effort but no permission cap, and says why", () => {
      render(<TeammateConfigDialog open onOpenChange={() => {}} teammate={lead} team={team} />)
      expect(screen.getByTestId("preset-effort")).toBeInTheDocument()
      expect(screen.queryByTestId("preset-permission-mode")).not.toBeInTheDocument()
      expect(screen.getByTestId("capability-parameter-hint")).toHaveTextContent(
        "parameterHint.lead"
      )
    })

    it("shows the external parameter hint for a capability-only external preset", () => {
      render(
        <TeammateConfigDialog
          open
          onOpenChange={() => {}}
          teammate={{
            ...teammate,
            config: {
              runtime: "claude",
              capabilities: { externalAgentPresetIds: { replace: ["codex"] } },
            },
          }}
          team={team}
        />
      )
      expect(screen.getByTestId("capability-parameter-hint")).toHaveTextContent(
        "parameterHint.external"
      )
    })

    it("computes temperature reach using the backing agent's provider", () => {
      resolveCharacterByIdMock.mockImplementation((id) =>
        id === "agent-openai"
          ? { id: "agent-openai", providerId: "openai", model: "gpt-5.6" }
          : undefined
      )
      try {
        render(
          <TeammateConfigDialog
            open
            onOpenChange={() => {}}
            teammate={{
              ...teammate,
              config: {
                capabilities: { characterPackIds: { replace: ["agent-openai"] } },
              },
            }}
            team={team}
          />
        )
        // An OpenAI backing agent runs on the AI SDK engine (`reach = "always"`),
        // so the Claude Code `reach.textOnly` warning does not appear.
        expect(screen.queryByTestId("teammate-temperature-note")).not.toBeInTheDocument()
      } finally {
        resolveCharacterByIdMock.mockImplementation(() => undefined)
      }
    })

    it("resets the draft when switching teammates while the dialog stays open", async () => {
      const other: AgentTeammate = {
        ...teammate,
        id: "t2",
        name: "Architect",
        config: { specialization: "architecture" },
      }
      const { rerender } = render(
        <TeammateConfigDialog open onOpenChange={() => {}} teammate={teammate} team={team} />
      )
      expect(screen.getByText('title:{"name":"Alice"}')).toBeInTheDocument()
      // Dirty both PresetEditor state (name) and draft state (specialization) on t1.
      fireEvent.change(screen.getByDisplayValue("Alice"), { target: { value: "Dirty Name" } })
      fireEvent.change(screen.getByLabelText("rosterSection.specialization"), {
        target: { value: "dirty-spec" },
      })
      rerender(<TeammateConfigDialog open onOpenChange={() => {}} teammate={other} team={team} />)
      expect(screen.getByText('title:{"name":"Architect"}')).toBeInTheDocument()
      expect(screen.getByLabelText("rosterSection.specialization")).toHaveValue("architecture")
      expect(screen.queryByDisplayValue("Dirty Name")).not.toBeInTheDocument()
      expect((await save("t2")).config).toEqual({ specialization: "architecture" })
    })

    it("preserves unsaved PresetEditor edits when live team props tick while open on the same teammate", () => {
      const { rerender } = render(
        <TeammateConfigDialog open onOpenChange={() => {}} teammate={teammate} team={team} />
      )
      fireEvent.change(screen.getByDisplayValue(teammate.name), {
        target: { value: "Edited Member" },
      })
      rerender(
        <TeammateConfigDialog
          open
          onOpenChange={() => {}}
          teammate={teammate}
          team={{ ...team, progress: 50, status: "executing" }}
        />
      )
      expect(screen.getByDisplayValue("Edited Member")).toBeInTheDocument()
    })
  })

  describe("temperature", () => {
    it("inherits until overridden, and keeps an override's value through Save", async () => {
      const squad = { ...team, config: { ...team.config, defaultTemperature: 0.3 } }
      render(<TeammateConfigDialog open onOpenChange={() => {}} teammate={teammate} team={squad} />)
      expect(screen.queryByTestId("teammate-temperature-slider")).not.toBeInTheDocument()
      fireEvent.click(screen.getByTestId("teammate-temperature-override"))
      expect(screen.getByTestId("teammate-temperature-slider")).toBeInTheDocument()
      const updates = await save()
      expect(updates.config.temperature).toBe(0.3)
    })

    it("clears an override back to inherit", async () => {
      render(
        <TeammateConfigDialog
          open
          onOpenChange={() => {}}
          teammate={{ ...teammate, config: { temperature: 0 } }}
          team={team}
        />
      )
      fireEvent.click(screen.getByTestId("teammate-temperature-override"))
      const updates = await save()
      expect(updates.config).not.toHaveProperty("temperature")
    })

    it("is disabled with the reason for an external member", () => {
      render(
        <TeammateConfigDialog
          open
          onOpenChange={() => {}}
          teammate={{ ...teammate, config: { runtime: "codex" } }}
          team={team}
        />
      )
      expect(screen.getByTestId("teammate-temperature-override")).toBeDisabled()
      expect(screen.getByTestId("teammate-temperature-note")).toHaveTextContent("reach.never")
    })

    it("says a Claude Code member only takes it on text-only turns, and an AI SDK one always", () => {
      const { unmount } = render(
        <TeammateConfigDialog open onOpenChange={() => {}} teammate={teammate} team={team} />
      )
      expect(screen.getByTestId("teammate-temperature-note")).toHaveTextContent("reach.textOnly")
      unmount()
      render(
        <TeammateConfigDialog
          open
          onOpenChange={() => {}}
          teammate={{ ...teammate, config: { provider: "openai", model: "gpt-5.6" } }}
          team={team}
        />
      )
      expect(screen.queryByTestId("teammate-temperature-note")).not.toBeInTheDocument()
    })
  })

  it("shows the inherited sandbox ceiling and clamps teammate overrides before saving", async () => {
    const confinedTeam: AgentTeam = {
      ...team,
      config: {
        ...team.config,
        sandboxEnabled: true,
        sandboxPolicy: {
          maxCpuSeconds: 30,
          maxMemoryMb: 512,
          network: "allowlist",
          networkAllowlist: ["api.github.com"],
          writableRoots: ["/workspace"],
        },
      },
    }
    render(
      <TeammateConfigDialog
        open={true}
        onOpenChange={() => {}}
        teammate={{
          ...teammate,
          config: {
            sandboxPolicy: {
              maxCpuSeconds: 10,
              network: "off",
              writableRoots: ["/workspace/pkg"],
            },
          },
        }}
        team={confinedTeam}
      />
    )

    expect(screen.getByText(/sandboxSection\.inheritedCeiling/)).toHaveTextContent("30")
    expect(screen.getByTestId("teammate-sandbox-policy-cpu")).toHaveValue(10)
    fireEvent.change(screen.getByTestId("teammate-sandbox-policy-cpu"), {
      target: { value: "90" },
    })

    const updates = await save()
    expect(updates.config.sandboxPolicy).toEqual(
      expect.objectContaining({
        maxCpuSeconds: 30,
        network: "off",
        writableRoots: ["/workspace/pkg"],
      })
    )
  })

  describe("roster twin binding", () => {
    it("offers a None option plus every live twin", () => {
      render(
        <TeammateConfigDialog open={true} onOpenChange={() => {}} teammate={teammate} team={team} />
      )
      fireEvent.click(getTwinSelectTrigger())
      const listbox = screen.getByRole("listbox")
      expect(within(listbox).getByText("rosterSection.twinNone")).toBeInTheDocument()
      expect(within(listbox).getByText("Alice")).toBeInTheDocument()
      expect(within(listbox).getByText("Bob")).toBeInTheDocument()
    })

    it("selecting a twin writes it onto config.twinId", async () => {
      render(
        <TeammateConfigDialog open={true} onOpenChange={() => {}} teammate={teammate} team={team} />
      )
      fireEvent.click(getTwinSelectTrigger())
      fireEvent.click(within(screen.getByRole("listbox")).getByText("Bob"))
      expect(await save()).toEqual({ config: { twinId: "tw2" } })
    })

    it('selecting "None" clears an existing twinId', async () => {
      const boundTeammate: AgentTeammate = { ...teammate, config: { twinId: "tw1" } }
      render(
        <TeammateConfigDialog
          open={true}
          onOpenChange={() => {}}
          teammate={boundTeammate}
          team={team}
        />
      )
      fireEvent.click(getTwinSelectTrigger())
      fireEvent.click(within(screen.getByRole("listbox")).getByText("rosterSection.twinNone"))
      expect(await save()).toEqual({ config: {} })
    })
  })
})

describe("teammate exact external-agent config pin", () => {
  const pinTrigger = () => screen.getByTestId("teammate-config-pin")

  it("pins an external teammate to one saved config of its runtime family", async () => {
    const member: AgentTeammate = { ...teammate, config: { runtime: "codex", model: "m" } }
    render(<TeammateConfigDialog open onOpenChange={() => {}} teammate={member} team={team} />)
    fireEvent.click(pinTrigger())
    // Both surfaces of the Codex family are offered.
    expect(screen.getByRole("option", { name: "Codex lenient" })).toBeInTheDocument()
    fireEvent.click(screen.getByRole("option", { name: "Codex strict" }))
    expect(await save()).toEqual({
      config: { runtime: "codex", model: "m", externalAgentConfigId: "strict" },
    })
  })

  it("clears the pin back to any config of the preset", async () => {
    const member: AgentTeammate = {
      ...teammate,
      config: { runtime: "codex", externalAgentConfigId: "strict" },
    }
    render(<TeammateConfigDialog open onOpenChange={() => {}} teammate={member} team={team} />)
    fireEvent.click(pinTrigger())
    fireEvent.click(screen.getByRole("option", { name: 'any:{"preset":"codex"}' }))
    expect((await save()).config).toEqual({ runtime: "codex" })
  })

  it("drops the pin when the runtime changes", async () => {
    const member: AgentTeammate = {
      ...teammate,
      config: { runtime: "codex", externalAgentConfigId: "strict" },
    }
    render(<TeammateConfigDialog open onOpenChange={() => {}} teammate={member} team={team} />)
    pickRuntime("geminiCli")
    const { config } = await save()
    expect(config.runtime).toBe("gemini-cli")
    expect(config).not.toHaveProperty("externalAgentConfigId")
  })

  it("is not offered on the claude runtime or to the lead", () => {
    const { unmount } = render(
      <TeammateConfigDialog open onOpenChange={() => {}} teammate={teammate} team={team} />
    )
    expect(screen.queryByTestId("teammate-config-pin")).not.toBeInTheDocument()
    unmount()
    render(
      <TeammateConfigDialog
        open
        onOpenChange={() => {}}
        teammate={{ ...lead, config: { runtime: "codex" } }}
        team={team}
      />
    )
    expect(screen.queryByTestId("teammate-config-pin")).not.toBeInTheDocument()
  })

  it("keeps the pin when the member is saved through the editor", async () => {
    const member: AgentTeammate = {
      ...teammate,
      config: { runtime: "codex", externalAgentConfigId: "strict" },
    }
    render(<TeammateConfigDialog open onOpenChange={() => {}} teammate={member} team={team} />)
    expect((await save()).config).toEqual(
      expect.objectContaining({ runtime: "codex", externalAgentConfigId: "strict" })
    )
  })
})

describe("teammate Cognia model binding", () => {
  it("saves a complete binding and never an intermediate empty draft", async () => {
    const member: AgentTeammate = {
      ...teammate,
      config: { runtime: "pi-rpc", specialization: "review" },
    }
    render(<TeammateConfigDialog open onOpenChange={() => {}} teammate={member} team={team} />)
    fireEvent.click(screen.getByRole("button", { name: "Draft Cognia binding" }))
    fireEvent.click(screen.getByRole("button", { name: "Select Cognia binding" }))
    expect(updateTeammateMock).not.toHaveBeenCalled()
    expect((await save()).config).toEqual({
      ...member.config,
      cogniaModel: { providerId: "kimi", modelId: "coder", accountId: "account-a" },
    })
  })

  it("saves a cleared binding as null", async () => {
    const member: AgentTeammate = {
      ...teammate,
      config: { runtime: "pi-rpc", cogniaModel: { providerId: "kimi", modelId: "coder" } },
    }
    render(<TeammateConfigDialog open onOpenChange={() => {}} teammate={member} team={team} />)
    fireEvent.click(screen.getByRole("button", { name: "Clear Cognia binding" }))
    expect((await save()).config).toEqual({ runtime: "pi-rpc", cogniaModel: null })
  })

  it("does not offer external gateway configuration for the provider-backed lead", () => {
    render(
      <TeammateConfigDialog
        open
        onOpenChange={() => {}}
        teammate={{ ...teammate, role: "lead", config: { runtime: "pi-rpc" } }}
        team={team}
      />
    )
    expect(screen.queryByRole("button", { name: "Select Cognia binding" })).not.toBeInTheDocument()
  })

  it("keeps an existing binding clearable when its external backing is no longer present", async () => {
    const member: AgentTeammate = {
      ...teammate,
      config: { runtime: "claude", cogniaModel: { providerId: "kimi", modelId: "coder" } },
    }
    render(<TeammateConfigDialog open onOpenChange={() => {}} teammate={member} team={team} />)
    fireEvent.click(screen.getByRole("button", { name: "Clear Cognia binding" }))
    expect((await save()).config).toEqual({ runtime: "claude", cogniaModel: null })
  })

  it("clears the gateway binding when switching back to a builtin runtime without an external preset", async () => {
    const member: AgentTeammate = {
      ...teammate,
      config: { runtime: "pi-rpc", cogniaModel: { providerId: "kimi", modelId: "coder" } },
    }
    render(<TeammateConfigDialog open onOpenChange={() => {}} teammate={member} team={team} />)
    pickRuntime("claude")
    expect((await save()).config).toEqual({ runtime: "claude", cogniaModel: null })
  })

  it("clears a stale builtin gateway binding when saving the member", async () => {
    const member: AgentTeammate = {
      ...teammate,
      config: { runtime: "claude", cogniaModel: { providerId: "kimi", modelId: "coder" } },
    }
    render(<TeammateConfigDialog open onOpenChange={() => {}} teammate={member} team={team} />)
    expect((await save()).config).toEqual(
      expect.objectContaining({ runtime: "claude", cogniaModel: null })
    )
  })
})

/**
 * The Squad member's Router + Fusion action (ADR-0188 D3/D21). The picker is
 * the third axis of the member surface: the type carries the field, the
 * runtime reads it (`member-fusion-turn.ts`), and this is where a person sets
 * it.
 */
describe("teammate Router + Fusion action", () => {
  beforeEach(() => {
    mockSettings.settings = {
      routerFusion: { enabled: true, surfaces: { agentsWorkflows: true } },
    }
  })

  it("persists the member's chosen action onto its config", async () => {
    render(<TeammateConfigDialog open onOpenChange={() => {}} teammate={teammate} team={team} />)

    fireEvent.click(screen.getByTestId("fusion-action-trigger"))
    fireEvent.click(await screen.findByRole("option", { name: /actions\.cascade/ }))

    expect((await save()).config).toEqual(expect.objectContaining({ fusionAction: "cascade" }))
  })

  it("shows the member's stored action and disables delegate for a team with no project", async () => {
    render(
      <TeammateConfigDialog
        open
        onOpenChange={() => {}}
        teammate={{ ...teammate, config: { fusionAction: "panel" } }}
        team={team}
      />
    )
    expect(screen.getByTestId("fusion-action-trigger")).toHaveTextContent("actions.panel")
    fireEvent.click(screen.getByTestId("fusion-action-trigger"))
    expect(await screen.findByRole("option", { name: /actions\.delegate/ })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
  })

  it("asks the TEAM's project for a checkout, the one the runtime works in", async () => {
    // One source on both sides: `member-fusion-turn.ts` refuses a delegate turn
    // unless `team.projectId` has a primary root, and the picker asks the same.
    const { useProjectStore } = await import("@/stores/project/project-store")
    useProjectStore.setState({
      activeProjectId: "someone-elses",
      projects: [
        { id: "team-project", roots: [{ path: "/repo/team", isPrimary: true }] },
        { id: "someone-elses", roots: [{ path: "/repo/other", isPrimary: true }] },
        { id: "no-folder", roots: [] },
      ] as never,
    })
    const { rerender } = render(
      <TeammateConfigDialog
        open
        onOpenChange={() => {}}
        teammate={{ ...teammate, config: { fusionAction: "delegate" } }}
        team={{ ...team, projectId: "team-project" }}
      />
    )
    expect(screen.queryByRole("alert")).toBeNull()
    rerender(
      <TeammateConfigDialog
        open
        onOpenChange={() => {}}
        teammate={{ ...teammate, config: { fusionAction: "delegate" } }}
        team={{ ...team, projectId: "no-folder" }}
      />
    )
    expect(screen.getByRole("alert")).toHaveTextContent("errors.workspaceRequired")
  })

  it("persists a delegate member's delivery onto its config", async () => {
    render(
      <TeammateConfigDialog
        open
        onOpenChange={() => {}}
        teammate={{ ...teammate, config: { fusionAction: "delegate" } }}
        team={team}
      />
    )
    fireEvent.click(screen.getByTestId("fusion-delivery-trigger"))
    fireEvent.click(
      await screen.findByRole("option", { name: /delivery\.values\.workspace_updated/ })
    )
    expect((await save()).config).toEqual(
      expect.objectContaining({ fusionDelegateDelivery: "workspace_updated" })
    )
  })

  it("[ACC:OFF-AGENTS] still offers every mode while only the Agents ledger is off", async () => {
    mockSettings.settings = {
      routerFusion: { enabled: true, surfaces: { agentsWorkflows: false } },
    }
    render(<TeammateConfigDialog open onOpenChange={() => {}} teammate={teammate} team={team} />)
    fireEvent.click(screen.getByTestId("fusion-action-trigger"))
    expect(await screen.findByRole("option", { name: /actions\.panel/ })).not.toHaveAttribute(
      "aria-disabled",
      "true"
    )
  })

  it("offers nothing but Auto while Router + Fusion is off", async () => {
    mockSettings.settings = {
      routerFusion: { enabled: false, surfaces: { agentsWorkflows: true } },
    }
    render(<TeammateConfigDialog open onOpenChange={() => {}} teammate={teammate} team={team} />)
    fireEvent.click(screen.getByTestId("fusion-action-trigger"))
    expect(await screen.findByRole("option", { name: /actions\.panel/ })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
  })
})
