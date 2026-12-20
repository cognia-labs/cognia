import {
  applyTeammateConfigPatch,
  diffTeammateConfig,
  presetStateToTeammateConfig,
  teammateToPresetState,
} from "./teammate-preset-adapter"
import { emptyEditorState } from "@/components/settings/presets/preset-editor-state"
import type {
  AgentTeam,
  AgentTeammate,
  TeammateConfig,
} from "@cognia/plugin-contract/types/agent/agent-team"
import { DEFAULT_TEAM_CONFIG } from "@cognia/plugin-contract/types/agent/agent-team"

function makeTeammate(
  overrides: Partial<AgentTeammate> = {},
  configOverrides: Partial<TeammateConfig> = {}
): Pick<AgentTeammate, "name" | "description" | "config"> {
  return {
    name: overrides.name ?? "Reviewer",
    description: overrides.description ?? "Reviews code",
    config: { ...configOverrides },
  }
}

function makeTeam(capabilities?: AgentTeam["config"]["capabilities"]): Pick<AgentTeam, "config"> {
  return {
    config: {
      ...DEFAULT_TEAM_CONFIG,
      capabilities,
    },
  }
}

describe("teammate-preset-adapter", () => {
  describe("teammateToPresetState", () => {
    it("populates identity fields from teammate name + description", () => {
      const state = teammateToPresetState(
        makeTeammate({ name: "Alice", description: "Lead reviewer" })
      )
      expect(state.name).toBe("Alice")
      expect(state.description).toBe("Lead reviewer")
    })

    it("maps systemPrompt → content and model → model", () => {
      const state = teammateToPresetState(
        makeTeammate(undefined, { systemPrompt: "be helpful", model: "sonnet" })
      )
      expect(state.content).toBe("be helpful")
      expect(state.model).toBe("sonnet")
    })

    it("splits TeammateConfig.tools into allow / deny by `!` prefix", () => {
      const state = teammateToPresetState(
        makeTeammate(undefined, { tools: ["Read", "Grep", "!Bash", "!Edit"] })
      )
      expect(state.allowedTools).toEqual(["Read", "Grep"])
      expect(state.disallowedTools).toEqual(["Bash", "Edit"])
    })

    it("falls back to team-default lists when teammate has no overlay", () => {
      const team = makeTeam({
        skillIds: ["s1", "s2"],
        mcpServerIds: ["m1"],
      })
      const state = teammateToPresetState(makeTeammate(), team)
      expect(state.skillIds).toEqual(["s1", "s2"])
      expect(state.mcpServerIds).toEqual(["m1"])
    })

    it("merges add/remove overlay against team default", () => {
      const team = makeTeam({ skillIds: ["s1", "s2", "s3"] })
      const teammate = makeTeammate(undefined, {
        capabilities: { skillIds: { add: ["s4"], remove: ["s2"] } },
      })
      const state = teammateToPresetState(teammate, team)
      expect(state.skillIds).toEqual(["s1", "s3", "s4"])
    })

    it("`replace` overlay short-circuits the team default", () => {
      const team = makeTeam({ skillIds: ["s1", "s2"] })
      const teammate = makeTeammate(undefined, {
        capabilities: { skillIds: { replace: ["custom"] } },
      })
      const state = teammateToPresetState(teammate, team)
      expect(state.skillIds).toEqual(["custom"])
    })

    it("picks the first id for single-valued character / external preset fields", () => {
      const teammate = makeTeammate(undefined, {
        capabilities: {
          characterPackIds: { replace: ["pack-a"] },
          externalAgentPresetIds: { replace: ["claude-code"] },
        },
      })
      const state = teammateToPresetState(teammate)
      expect(state.characterPackId).toBe("pack-a")
      expect(state.externalAgentPresetId).toBe("claude-code")
    })

    it("returns the base empty editor state when teammate config is minimal", () => {
      const state = teammateToPresetState(makeTeammate())
      expect(state.allowedTools).toEqual([])
      expect(state.skillIds).toEqual([])
      expect(state.content).toBe("")
    })
  })

  describe("presetStateToTeammateConfig", () => {
    it("clears capabilities overlay when state lists match team default", () => {
      const team = makeTeam({ skillIds: ["s1", "s2"] })
      const state = { ...emptyEditorState(), skillIds: ["s1", "s2"] }
      const out = presetStateToTeammateConfig(state, {}, team)
      expect(out.capabilities).toBeUndefined()
    })

    it("computes minimal add/remove overlay against the team default", () => {
      const team = makeTeam({ skillIds: ["s1", "s2", "s3"] })
      const state = { ...emptyEditorState(), skillIds: ["s1", "s3", "s4"] }
      const out = presetStateToTeammateConfig(state, {}, team)
      expect(out.capabilities?.skillIds).toEqual({
        add: ["s4"],
        remove: ["s2"],
      })
    })

    it("re-encodes deny tools as `!`-prefixed entries", () => {
      const state = {
        ...emptyEditorState(),
        allowedTools: ["Read"],
        disallowedTools: ["Bash"],
      }
      const out = presetStateToTeammateConfig(state, {})
      expect(out.tools).toEqual(["Read", "!Bash"])
    })

    it("trims systemPrompt + model and stores undefined when empty", () => {
      const state = {
        ...emptyEditorState(),
        content: "  ",
        model: "  ",
      }
      const out = presetStateToTeammateConfig(state, {})
      expect(out.systemPrompt).toBeUndefined()
      expect(out.model).toBeUndefined()
    })

    it("preserves previous fields not covered by the editor (specialization / runtime)", () => {
      const state = emptyEditorState()
      const out = presetStateToTeammateConfig(state, {
        specialization: "security",
        runtime: "codex",
        temperature: 0.4,
        cogniaModel: {
          providerId: "plugin:kimi:subscription",
          modelId: "kimi-for-coding",
          accountId: "account-a",
        },
      })
      expect(out.specialization).toBe("security")
      expect(out.runtime).toBe("codex")
      expect(out.temperature).toBe(0.4)
      expect(out.cogniaModel).toEqual({
        providerId: "plugin:kimi:subscription",
        modelId: "kimi-for-coding",
        accountId: "account-a",
      })
    })

    it("round-trips overlay → flat list → overlay against the same team default", () => {
      const team = makeTeam({ skillIds: ["s1", "s2"] })
      const original: TeammateConfig = {
        capabilities: { skillIds: { add: ["s3"], remove: ["s1"] } },
      }
      const teammate = makeTeammate(undefined, original)
      const state = teammateToPresetState(teammate, team)
      const out = presetStateToTeammateConfig(state, original, team)
      expect(out.capabilities?.skillIds).toEqual({ add: ["s3"], remove: ["s1"] })
    })
  })

  describe("provider/model pair, effort and permission cap", () => {
    it("round-trips the pair, effort and permission cap through the editor", () => {
      const original: TeammateConfig = {
        provider: "openai",
        model: "gpt-5.6",
        effort: "high",
        permissionMode: "plan",
      }
      const state = teammateToPresetState(makeTeammate(undefined, original))
      expect(state).toMatchObject({
        providerId: "openai",
        model: "gpt-5.6",
        effort: "high",
        permissionMode: "plan",
      })
      expect(presetStateToTeammateConfig(state, original)).toMatchObject(original)
    })

    it("clears the provider with the model when the picker returns to inherit", () => {
      const original: TeammateConfig = { provider: "openai", model: "gpt-5.6", effort: "low" }
      const state = {
        ...teammateToPresetState(makeTeammate(undefined, original)),
        providerId: "",
        model: "",
        effort: undefined,
      }
      const out = presetStateToTeammateConfig(state, original)
      expect(out.provider).toBeUndefined()
      expect(out.model).toBeUndefined()
      expect(out.effort).toBeUndefined()
    })
  })

  describe("diffTeammateConfig / applyTeammateConfigPatch", () => {
    it("patches only what the session changed onto the live config", () => {
      const opened: TeammateConfig = { model: "a", temperature: 0.4, specialization: "x" }
      const edited: TeammateConfig = { model: "b", temperature: 0.4, specialization: "x" }
      // Something else wrote a twin and a new temperature while the dialog was open.
      const live: TeammateConfig = { ...opened, twinId: "twin-1", temperature: 0.9 }
      const patch = diffTeammateConfig(opened, edited)
      expect(patch).toEqual({ model: "b" })
      expect(applyTeammateConfigPatch(live, patch)).toEqual({
        model: "b",
        temperature: 0.9,
        specialization: "x",
        twinId: "twin-1",
      })
    })

    it("removes a field the session cleared, including an explicit 0 kept as a value", () => {
      const opened: TeammateConfig = { temperature: 0.5, specialization: "x" }
      const edited: TeammateConfig = { temperature: 0 }
      const patch = diffTeammateConfig(opened, edited)
      expect(patch).toEqual({ temperature: 0, specialization: undefined })
      const next = applyTeammateConfigPatch({ ...opened }, patch)
      expect(next).toEqual({ temperature: 0 })
      expect("specialization" in next).toBe(false)
    })

    it("compares nested values by content", () => {
      const opened: TeammateConfig = { capabilities: { skillIds: { add: ["s1"] } } }
      const edited: TeammateConfig = { capabilities: { skillIds: { add: ["s1"] } } }
      expect(diffTeammateConfig(opened, edited)).toEqual({})
    })
  })
})
