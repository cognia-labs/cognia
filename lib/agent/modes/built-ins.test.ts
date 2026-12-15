import {
  BUILT_IN_AGENT_MODES,
  BUILT_IN_MODE_PROMPTS,
  MODE_PROMPT_PASSTHROUGH_VALUES,
  getAgentMode,
  getAgentModeByType,
  shippedModePrompt,
} from "./built-ins"
import { resolvePrompt } from "@/lib/prompts/resolve"
import { PRESENTATION_TOOL_NAMES } from "@/plugins/cognia-presentations/src/tools"
import { DEEP_RESEARCH_TOOL } from "@/plugins/deep-research/src/tool"
import builtinTools from "@/lib/settings/builtin-tools-data.json"
import { passesToolLists } from "@/sidecar/test-support/ai-sdk-parity"
import {
  __setPromptOverrideSnapshotForTests,
  buildPromptOverrideSnapshot,
} from "@/lib/prompts/snapshot"
import { validatePromptBody } from "@/lib/prompts/template"
import type { AgentModeType } from "@cognia/provider-types/agent-mode"
import type { RoutingContext } from "@cognia/provider-types/auto-router"

describe("shared agent mode contract", () => {
  it("keeps built-in modes usable by the routing context", () => {
    for (const mode of BUILT_IN_AGENT_MODES) {
      const agentMode: AgentModeType = mode.type
      const context: RoutingContext = { agentMode }
      expect(getAgentModeByType(context.agentMode!)).toBe(mode)
      expect(getAgentMode(mode.id)).toBe(mode)
    }
  })

  it("preserves plan and build permissions after moving the shared type", () => {
    expect(getAgentModeByType("plan")?.permissionMode).toBe("plan")
    expect(getAgentModeByType("build")?.permissionMode).toBe("acceptEdits")
    expect(getAgentMode("unknown")).toBeUndefined()
  })
})

describe("built-in mode prompts (ADR-0236)", () => {
  afterEach(() => __setPromptOverrideSnapshotForTests(null))

  it("defines one entry per mode that ships a prompt, with the shipped text as its default", () => {
    const withPrompt = BUILT_IN_AGENT_MODES.filter((mode) => mode.systemPrompt)
    expect([...BUILT_IN_MODE_PROMPTS.keys()]).toEqual(withPrompt.map((mode) => mode.id))
    for (const mode of withPrompt) {
      const def = BUILT_IN_MODE_PROMPTS.get(mode.id)!
      expect(def.id).toBe(`agent.mode.${mode.id}`)
      expect(def.defaultBody).toBe(mode.systemPrompt)
      expect(validatePromptBody(def, def.defaultBody)).toEqual([])
    }
    expect(BUILT_IN_MODE_PROMPTS.has("general")).toBe(false)
  })

  it("matches only the shipped text under the shipped id", () => {
    const research = getAgentMode("research")!
    expect(shippedModePrompt("research", research.systemPrompt)).toBe(
      BUILT_IN_MODE_PROMPTS.get("research")
    )
    expect(shippedModePrompt("research", "edited")).toBeUndefined()
    expect(shippedModePrompt("custom-research", research.systemPrompt)).toBeUndefined()
    expect(shippedModePrompt("general", undefined)).toBeUndefined()
    expect(shippedModePrompt(undefined, research.systemPrompt)).toBeUndefined()
  })

  it("lets an override use the mode template placeholders, leaving them for the send path", () => {
    const def = BUILT_IN_MODE_PROMPTS.get("writing")!
    const body = "Today is {{date}}; tools: {{tools_list}}."
    expect(validatePromptBody(def, body)).toEqual([])
    __setPromptOverrideSnapshotForTests(
      buildPromptOverrideSnapshot("test-db", [
        {
          bindingId: "pob",
          promptId: def.id,
          scope: "account",
          targetId: "",
          revisionId: "por-writing",
          body,
          contractVersion: def.contractVersion,
        },
      ])
    )
    expect(resolvePrompt(def, { values: MODE_PROMPT_PASSTHROUGH_VALUES }).text).toBe(body)
  })
})

describe("built-in mode tool lists", () => {
  it("matches the live file and artifact tools instead of promising unregistered execution", () => {
    for (const id of ["code-gen", "web-design", "data-analysis"]) {
      const allowed = new Set(getAgentMode(id)?.tools)
      expect(
        builtinTools.categories
          .flatMap((c) => c.tools)
          .some(
            (tool) =>
              tool.name === "read" &&
              passesToolLists(tool.name, builtinTools.serverName, allowed, new Set())
          )
      ).toBe(true)
      expect(allowed.has("artifact_create")).toBe(true)
      expect(allowed.has("execute_code")).toBe(false)
    }
  })

  it("binds the presentation and research presets to their registered capabilities", () => {
    expect(getAgentMode("ppt-generation")?.tools).toEqual([...PRESENTATION_TOOL_NAMES])
    expect(getAgentMode("research")?.tools).toContain(DEEP_RESEARCH_TOOL.name)
    expect(getAgentMode("research")?.systemPrompt).toMatch(/questions.*sourceDomains/)
    expect(DEEP_RESEARCH_TOOL.parametersSchema?.properties).toMatchObject({
      questions: { type: "array" },
      sourceDomains: { type: "array" },
    })
    const academic = getAgentMode("academic")!
    expect(academic.tools).toEqual(expect.arrayContaining(["web_search", "retrieval_search"]))
    expect(academic.systemPrompt).not.toMatch(/academic_search|academic_analysis|paper_comparison/)
  })
  it("search documents through retrieval_search, never the retired rag_search", () => {
    for (const mode of BUILT_IN_AGENT_MODES) {
      expect(mode.tools ?? []).not.toContain("rag_search")
      expect(mode.systemPrompt ?? "").not.toContain("rag_search")
    }
    expect(getAgentMode("workflow")?.tools).toContain("retrieval_search")
    expect(getAgentMode("academic")?.tools).toContain("retrieval_search")
    expect(getAgentMode("academic")?.systemPrompt).toContain("(retrieval_search)")
  })
})
