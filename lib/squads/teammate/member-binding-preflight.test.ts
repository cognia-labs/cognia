import type { DeploymentProfile } from "@cognia/provider-types/provider-profile"

const mockListDeploymentProfiles = jest.fn<Promise<DeploymentProfile[]>, []>()
const mockGetSettings = jest.fn<Promise<unknown>, []>()
const mockResolveCharacterById = jest.fn<Promise<unknown>, [string]>()
jest.mock("@/lib/db/provider-profiles", () => ({
  listDeploymentProfiles: () => mockListDeploymentProfiles(),
}))
jest.mock("@/lib/db/settings", () => ({ getSettings: () => mockGetSettings() }))
jest.mock("@/lib/db/characters", () => ({
  resolveCharacterById: (id: string) => mockResolveCharacterById(id),
}))

import type {
  AgentTeamConfig,
  TeammateConfig,
} from "@cognia/plugin-contract/types/agent/agent-team"
import { __resetDeploymentCooldownsForTests, coolDownDeployment } from "./member-execution-target"
import {
  loadMemberBindingIssues,
  memberBindingIssues,
  type PreflightMember,
} from "./member-binding-preflight"
import type { TeammateModelCatalog } from "./teammate-model-selection"

function deployment(id: string, extra: Partial<DeploymentProfile> = {}): DeploymentProfile {
  return {
    id,
    providerRef: id,
    endpoint: `https://${id}.example`,
    transportProfileRef: "tp-test",
    credentialProfileRef: { kind: "legacy-provider-settings", providerId: id },
    models: [],
    legacyProviderId: id,
    enabled: true,
    ...extra,
  }
}

const DEPLOYMENTS = [
  deployment("openai", { modelRoles: { primary: "gpt-5.6", fast: "gpt-5.6-mini" } }),
  deployment("anthropic", { modelRoles: { primary: "claude-sonnet-4-6" } }),
  deployment("off", { enabled: false }),
]

const catalog: TeammateModelCatalog = {
  providersServing: (model) =>
    model.startsWith("gpt") ? ["openai"] : model.startsWith("claude") ? ["anthropic"] : [],
  isAlias: (model) => model === "fast",
  aliasModelFor: () => undefined,
}

const team = (config: Partial<AgentTeamConfig> = {}) => ({ config: config as AgentTeamConfig })
const member = (id: string, config: TeammateConfig): PreflightMember => ({
  id,
  role: "teammate",
  config,
})

beforeEach(() => {
  __resetDeploymentCooldownsForTests()
  mockListDeploymentProfiles.mockReset().mockResolvedValue(DEPLOYMENTS)
  mockGetSettings.mockReset().mockResolvedValue({})
  mockResolveCharacterById.mockReset().mockResolvedValue(undefined)
})

describe("memberBindingIssues", () => {
  it("reports each member whose binding cannot run, with dispatch's diagnostic", () => {
    const issues = memberBindingIssues({
      team: team(),
      teammates: [
        member("ok", { execution: { mode: "pinned", deploymentRef: "openai", modelRole: "fast" } }),
        member("gone", { execution: { mode: "pinned", deploymentRef: "gone" } }),
        member("off", { execution: { mode: "pinned", deploymentRef: "off" } }),
        member("role", {
          execution: { mode: "pinned", deploymentRef: "anthropic", modelRole: "powerful" },
        }),
      ],
      deployments: DEPLOYMENTS,
      catalog,
    })
    expect(issues).toEqual([
      {
        teammateId: "gone",
        diagnostic: { code: "deployment_unknown", fix: "member", deploymentRef: "gone" },
      },
      {
        teammateId: "off",
        diagnostic: {
          code: "deployment_disabled",
          fix: "provider",
          deploymentRef: "off",
          providerId: "off",
        },
      },
      {
        teammateId: "role",
        diagnostic: {
          code: "role_unresolved",
          fix: "routing",
          role: "powerful",
          deploymentRef: "anthropic",
          providerId: "anthropic",
        },
      },
    ])
  })

  it("judges a member against the Squad default binding it inherits", () => {
    expect(
      memberBindingIssues({
        team: team({ defaultExecution: { mode: "pool", candidateIds: [] } }),
        teammates: [member("m", {})],
        deployments: DEPLOYMENTS,
        catalog,
      })
    ).toEqual([{ teammateId: "m", diagnostic: { code: "pool_empty", fix: "member" } }])
  })

  it("judges the pair the member's saved agent gives it", () => {
    const pinned = member("m", {
      execution: { mode: "pinned", deploymentRef: "openai" },
      capabilities: { characterPackIds: { add: ["agent-1"] } },
    })
    const input = { team: team(), teammates: [pinned], deployments: DEPLOYMENTS, catalog }
    expect(memberBindingIssues(input)).toEqual([])
    // An agent-level pair on another provider loses to the member's own pin.
    expect(
      memberBindingIssues({
        ...input,
        baseAgents: new Map([["agent-1", { providerId: "anthropic", model: "claude-sonnet-4-6" }]]),
      })
    ).toEqual([])
    // The same pair stated on the member itself contradicts its pin.
    expect(
      memberBindingIssues({
        ...input,
        teammates: [
          member("m", {
            provider: "anthropic",
            model: "claude-sonnet-4-6",
            execution: { mode: "pinned", deploymentRef: "openai" },
          }),
        ],
      })
    ).toEqual([
      {
        teammateId: "m",
        diagnostic: {
          code: "provider_conflict",
          fix: "member",
          deploymentRef: "openai",
          providerId: "anthropic",
          model: "claude-sonnet-4-6",
        },
      },
    ])
  })

  it("leaves the lead, external agents and a cooling pool alone", () => {
    coolDownDeployment("openai", 30_000)
    expect(
      memberBindingIssues({
        team: team(),
        teammates: [
          {
            id: "lead",
            role: "lead",
            config: { execution: { mode: "pinned", deploymentRef: "x" } },
          },
          member("codex", { runtime: "codex", execution: { mode: "pinned", deploymentRef: "x" } }),
          member("preset", {
            capabilities: { externalAgentPresetIds: { add: ["claude-code"] } },
            execution: { mode: "pinned", deploymentRef: "x" },
          }),
          member("cooling", { execution: { mode: "pool", candidateIds: ["openai"] } }),
        ],
        deployments: DEPLOYMENTS,
        catalog,
      })
    ).toEqual([])
  })
})

describe("loadMemberBindingIssues", () => {
  it("reads nothing when no member's binding names a deployment", async () => {
    await expect(
      loadMemberBindingIssues({ team: team(), teammates: [member("m", { model: "gpt-5.6" })] })
    ).resolves.toEqual([])
    expect(mockListDeploymentProfiles).not.toHaveBeenCalled()
    expect(mockGetSettings).not.toHaveBeenCalled()
  })

  it("judges the roster over this host's profiles, settings and saved agents", async () => {
    mockResolveCharacterById.mockResolvedValue({ id: "agent-1", providerId: "openai" })
    const issues = await loadMemberBindingIssues({
      team: team(),
      teammates: [
        member("a", {
          capabilities: { characterPackIds: { add: ["agent-1"] } },
          execution: { mode: "pinned", deploymentRef: "openai" },
        }),
        member("b", {
          capabilities: { characterPackIds: { add: ["agent-1"] } },
          execution: { mode: "pinned", deploymentRef: "gone" },
        }),
      ],
    })
    expect(issues).toEqual([
      {
        teammateId: "b",
        diagnostic: { code: "deployment_unknown", fix: "member", deploymentRef: "gone" },
      },
    ])
    // One read per saved agent, however many members it backs.
    expect(mockResolveCharacterById).toHaveBeenCalledTimes(1)
    expect(mockResolveCharacterById).toHaveBeenCalledWith("agent-1")
  })
})
