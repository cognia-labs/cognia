/**
 * @jest-environment jsdom
 */
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { ModelMapping } from "@cognia/provider-types/model-mapping"

type CardSettings = Parameters<typeof RouterFusionRoleModels>[0]["settings"]
const mockState: { current: { settings: CardSettings } } = { current: { settings: null } }
const mockSave = jest.fn(
  async (_edit: (current: readonly ModelMapping[]) => ModelMapping[]) => undefined
)
const mockToast = { success: jest.fn(), error: jest.fn() }
jest.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => mockToast.success(...args),
    error: (...args: unknown[]) => mockToast.error(...args),
  },
}))
const mockGenerate = jest.fn()
jest.mock("@cognia/provider-routing/default-mappings", () => ({
  generateDefaultMappings: (...args: unknown[]) => mockGenerate(...args),
}))

const mockFollowsHost = jest.fn(() => false)
jest.mock("@/hooks/ai/use-aliases-follow-host", () => ({
  useAliasesFollowHost: () => mockFollowsHost(),
}))

import { useExternalAgentStore } from "@/stores/agent/external-agent-store"

import {
  panelSeatsDistinctMembers,
  roleModelRows,
  RouterFusionRoleModels,
} from "./router-fusion-role-models"

function mapping(alias: string, ...entries: Array<[string, string]>): ModelMapping {
  return {
    id: `m-${alias}`,
    alias,
    providers: entries.map(([providerId, modelId]) => ({ providerId, modelId })),
    distribution: "priority",
    enabled: true,
    createdAt: 0,
    updatedAt: 0,
  }
}

const FULL = [
  mapping("fast", ["openai", "gpt-5-mini"]),
  mapping("balanced", ["anthropic", "claude-sonnet-5"]),
  mapping("powerful", ["openai", "gpt-5"]),
]

function renderCard() {
  return render(
    <RouterFusionRoleModels settings={mockState.current.settings} saveMappings={mockSave} />
  )
}

beforeEach(() => {
  jest.clearAllMocks()
  mockGenerate.mockReturnValue([])
  mockState.current = { settings: { modelMappings: FULL, providerSettings: {} } }
  useExternalAgentStore.setState({ agents: {} })
})

describe("roleModelRows", () => {
  it("reads each role alias on the keys, on Claude Code and on Codex", () => {
    expect(roleModelRows(FULL)).toEqual([
      expect.objectContaining({
        roleClass: "economy",
        alias: "fast",
        refs: [{ providerId: "openai", modelId: "gpt-5-mini" }],
        // No Anthropic model in fast: Claude Code's own tier.
        claudeCode: { engine: "claude-code", modelId: "haiku" },
        codex: "gpt-5-mini",
      }),
      expect.objectContaining({
        roleClass: "independent",
        alias: "balanced",
        claudeCode: { engine: "claude-code", modelId: "claude-sonnet-5" },
        // No OpenAI model in balanced: the Codex configuration's own model.
        codex: null,
      }),
      expect.objectContaining({
        roleClass: "baseline",
        alias: "powerful",
        claudeCode: { engine: "claude-code", modelId: "opus" },
      }),
    ])
  })

  it("seats an OpenAI-first alias on the Codex peer of a Claude Code thread", () => {
    const rows = roleModelRows(FULL, "codex-1")
    expect(rows[0]!.claudeCode).toEqual({ engine: "codex", modelId: "gpt-5-mini" })
    expect(rows[1]!.claudeCode).toEqual({ engine: "claude-code", modelId: "claude-sonnet-5" })
  })

  it("ignores a disabled mapping and matches the alias whatever its case", () => {
    const rows = roleModelRows([
      { ...mapping("fast", ["openai", "gpt-5-mini"]), enabled: false },
      mapping("Balanced", ["openai", "gpt-5"]),
    ])
    expect(rows[0]!.refs).toEqual([])
    expect(rows[1]!.refs).toEqual([{ providerId: "openai", modelId: "gpt-5" }])
  })
})

describe("panelSeatsDistinctMembers", () => {
  it("needs two different models across fast and balanced", () => {
    expect(panelSeatsDistinctMembers(roleModelRows(FULL))).toBe(true)
    const same = [mapping("fast", ["openai", "gpt-5"]), mapping("balanced", ["openai", "gpt-5"])]
    expect(panelSeatsDistinctMembers(roleModelRows(same))).toBe(false)
    // A second entry in either alias is enough for the router to find a pair.
    const pair = [
      mapping("fast", ["openai", "gpt-5"]),
      mapping("balanced", ["openai", "gpt-5"], ["anthropic", "claude-sonnet-5"]),
    ]
    expect(panelSeatsDistinctMembers(roleModelRows(pair))).toBe(true)
  })

  it("leaves a missing alias to the missing-alias notice", () => {
    expect(panelSeatsDistinctMembers(roleModelRows([mapping("fast", ["openai", "gpt-5"])]))).toBe(
      true
    )
  })
})

describe("RouterFusionRoleModels", () => {
  it("lists every role with its model on each lane", () => {
    renderCard()
    expect(screen.getByTestId("router-fusion-role-fast-keys")).toHaveTextContent(
      "gpt-5-mini · OpenAI"
    )
    expect(screen.getByTestId("router-fusion-role-fast-claude-code")).toHaveTextContent("haiku")
    expect(screen.getByTestId("router-fusion-role-balanced-codex")).toHaveTextContent(
      "The thread's model"
    )
    expect(screen.queryByTestId("router-fusion-role-models-missing")).toBeNull()
    expect(screen.queryByTestId("router-fusion-role-models-same-panel")).toBeNull()
  })

  it("names the Codex configuration a Claude Code thread would seat a role on", () => {
    useExternalAgentStore.setState({
      agents: {
        "codex-1": { id: "codex-1", enabled: true, protocol: "codex-app-server" },
      } as never,
    })
    renderCard()
    expect(screen.getByTestId("router-fusion-role-fast-claude-code")).toHaveTextContent(
      "gpt-5-mini on Codex"
    )
    expect(screen.getByTestId("router-fusion-role-powerful-claude-code")).toHaveTextContent(
      "gpt-5 on Codex"
    )
  })

  it("warns when a Panel on the keys cannot seat two independent members", () => {
    mockState.current = {
      settings: {
        modelMappings: [
          mapping("fast", ["openai", "gpt-5"]),
          mapping("balanced", ["openai", "gpt-5"]),
          mapping("powerful", ["openai", "gpt-5"]),
        ],
      },
    }
    renderCard()
    expect(screen.getByTestId("router-fusion-role-models-same-panel")).toHaveTextContent(
      "cannot seat two independent members"
    )
  })

  it("fills only the missing aliases from the enabled providers, keeping the person's", async () => {
    const user = userEvent.setup()
    const stale = { ...mapping("powerful", ["openai", "gpt-4"]), id: "old", enabled: false }
    mockState.current = {
      settings: {
        modelMappings: [FULL[0], stale],
        providerSettings: { anthropic: { enabled: true } } as never,
      },
    }
    const added = [
      mapping("balanced", ["anthropic", "claude-sonnet-5"]),
      mapping("powerful", ["anthropic", "claude-opus-5"]),
    ]
    mockGenerate.mockReturnValue([...added, mapping("reasoning", ["anthropic", "claude-opus-5"])])
    renderCard()
    expect(screen.getByTestId("router-fusion-role-models-missing")).toHaveTextContent(
      "Not set: balanced, powerful."
    )
    expect(screen.getByTestId("router-fusion-role-fast-keys")).toHaveTextContent("gpt-5-mini")
    await user.click(screen.getByTestId("router-fusion-role-models-fill"))
    await waitFor(() => expect(mockSave).toHaveBeenCalledTimes(1))
    // The disabled mapping that held the alias is replaced; fast is untouched.
    // An alias added elsewhere since the card was drawn stays.
    const elsewhere = mapping("mine", ["anthropic", "claude-opus-5"])
    const stored = [...(mockState.current.settings!.modelMappings ?? []), elsewhere]
    expect(mockSave.mock.calls[0][0](stored)).toEqual([FULL[0], elsewhere, ...added])
    expect(mockGenerate).toHaveBeenCalledWith(
      expect.objectContaining({ providerIds: expect.arrayContaining(["anthropic"]) })
    )
    await waitFor(() => expect(mockToast.success).toHaveBeenCalledWith("Added 2 aliases."))
  })

  it("offers no fill on a paired device, where the aliases are the Host's", () => {
    mockFollowsHost.mockReturnValueOnce(true)
    mockGenerate.mockReturnValue([mapping("fast", ["openai", "gpt-5-mini"])])
    mockState.current = { settings: { modelMappings: [], providerSettings: {} } }
    renderCard()
    expect(screen.getByTestId("router-fusion-role-models-missing")).toHaveTextContent(
      "edit them on the Host"
    )
    expect(screen.queryByTestId("router-fusion-role-models-fill")).not.toBeInTheDocument()
  })

  it("says a provider is needed when the catalog has nothing to fill with", () => {
    mockState.current = { settings: { modelMappings: [] } }
    renderCard()
    expect(screen.getByTestId("router-fusion-role-models-missing")).toHaveTextContent(
      "Enable a provider to fill them in."
    )
    expect(screen.getByTestId("router-fusion-role-models-fill")).toBeDisabled()
  })

  it("reports a failed save", async () => {
    const user = userEvent.setup()
    mockState.current = { settings: { modelMappings: [FULL[0]] } }
    mockGenerate.mockReturnValue([mapping("balanced", ["openai", "gpt-5"])])
    mockSave.mockRejectedValueOnce(new Error("disk"))
    jest.spyOn(console, "error").mockImplementation(() => undefined)
    renderCard()
    await user.click(screen.getByTestId("router-fusion-role-models-fill"))
    await waitFor(() => expect(mockToast.error).toHaveBeenCalled())
  })
})
