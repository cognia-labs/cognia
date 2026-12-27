/**
 * How `resolveSendOptions` delivers skill bodies in full mode — the default
 * for every caller that names no render mode, the scheduler's skill runs
 * among them. A skill named for the turn is delivered whole outside the
 * ceiling; the ceiling only decides which of the agent's own skills also fit,
 * and one it leaves out is not offered at all: no body, no tools.
 */

const loadProjectInstructions = jest.fn()
jest.mock("@/lib/agents/instructions/load", () => ({
  loadProjectInstructions: (...args: unknown[]) => loadProjectInstructions(...args),
}))

// Only a turn outside a plain browser may run on Claude Code.
const isStandaloneChatMode = jest.fn(() => true)
jest.mock("@/lib/runtime/standalone-mode", () => ({
  ...jest.requireActual("@/lib/runtime/standalone-mode"),
  isStandaloneChatMode: () => isStandaloneChatMode(),
}))

import { resolveSendOptions } from "./build-options"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import type { Character, ChatSession } from "@cognia/agent-config-types"
import { createSkill } from "@/lib/db/skills"
import { loadSkillForSession, releaseSkillLoadContext } from "@/lib/skills/runtime-loader"
import { LOCAL_PERSON_RUN, startToolExecutionRun } from "@/lib/execution/acting-authority"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  isStandaloneChatMode.mockReturnValue(true)
  loadProjectInstructions.mockReset()
  loadProjectInstructions.mockResolvedValue({
    section: "",
    files: [],
    markdownAgentFiles: [],
    warnings: [],
  })
})
afterAll(dbFixture.dispose)

const baseCharacter: Character = {
  id: "char_s",
  name: "Operator",
  avatarColor: "oklch(0.7 0.15 240)",
  systemPrompt: "PERSONA_PROMPT",
  allowedTools: ["Read"],
  createdAt: 1,
  updatedAt: 1,
}

async function runFor(sessionId: string) {
  return (await startToolExecutionRun(sessionId, { localAuthorization: LOCAL_PERSON_RUN })).id
}

describe("resolveSendOptions — full-mode skill delivery", () => {
  it("delivers a selected skill whole even when the agent's own skills fill the ceiling", async () => {
    const ambient = await createSkill({
      name: "Ambient skill",
      content: "AMBIENT_RULE" + "A ".repeat(20_000),
      allowedTools: ["Grep"],
    })
    const selected = await createSkill({
      name: "Explicit selected skill",
      content: "SELECTED_RULE_7319" + "B".repeat(1_000),
      allowedTools: ["Bash"],
      invocationPolicy: "explicit",
    })
    const opts = await resolveSendOptions({
      character: { ...baseCharacter, skillIds: [ambient.id] },
      session: { id: "skill-full-1", characterId: baseCharacter.id } as ChatSession,
      executionIdentity: { runId: await runFor("skill-full-1") },
      ephemeralSkillIds: [selected.id],
      skillRenderMode: "full",
    })
    const prompt = `${opts.systemPrompt ?? ""}\n${opts.appendSystemPrompt ?? ""}`
    expect(prompt).toContain("SELECTED_RULE_7319")
    expect(opts.allowedTools).toContain("Bash")
    // The ambient skill alone exceeds the ceiling: absent, and so are its tools.
    expect(prompt).not.toContain("AMBIENT_RULE")
    expect(opts.allowedTools).not.toContain("Grep")
  })

  it("delivers the scheduler's oversized skill under the default (full) render mode", async () => {
    const scheduled = await createSkill({
      name: "Scheduled skill",
      content: "SCHEDULED_RULE_9841" + "C".repeat(17_000),
      allowedTools: ["Bash"],
    })
    // The scheduler's skill executor call shape: the skill as an ephemeral id,
    // no render mode.
    const opts = await resolveSendOptions({
      character: baseCharacter,
      session: { id: "skill-full-2" } as ChatSession,
      executionIdentity: { runId: await runFor("skill-full-2") },
      ephemeralSkillIds: [scheduled.id],
    })
    const prompt = `${opts.systemPrompt ?? ""}\n${opts.appendSystemPrompt ?? ""}`
    expect(prompt).toContain("SCHEDULED_RULE_9841")
    expect(opts.allowedTools).toContain("Bash")
  })

  it("keeps an agent skill that fits, with its tools", async () => {
    const small = await createSkill({
      name: "Small skill",
      content: "SMALL_RULE_1182",
      allowedTools: ["Grep"],
    })
    const opts = await resolveSendOptions({
      character: { ...baseCharacter, skillIds: [small.id] },
      session: { id: "skill-full-3", characterId: baseCharacter.id } as ChatSession,
      executionIdentity: { runId: await runFor("skill-full-3") },
    })
    const prompt = `${opts.systemPrompt ?? ""}\n${opts.appendSystemPrompt ?? ""}`
    expect(prompt).toContain("SMALL_RULE_1182")
    expect(opts.allowedTools).toContain("Grep")
  })

  it("matches the composer's hybrid mode for the selected skill", async () => {
    const ambient = await createSkill({
      name: "Ambient skill",
      content: "A".repeat(15_500),
      allowedTools: [],
    })
    const selected = await createSkill({
      name: "Explicit selected skill",
      content: "SELECTED_RULE_7319" + "B".repeat(1_000),
      allowedTools: ["Bash"],
      invocationPolicy: "explicit",
    })
    const opts = await resolveSendOptions({
      character: { ...baseCharacter, skillIds: [ambient.id] },
      session: { id: "skill-hybrid", characterId: baseCharacter.id } as ChatSession,
      executionIdentity: { runId: await runFor("skill-hybrid") },
      ephemeralSkillIds: [selected.id],
      skillRenderMode: "hybrid",
    })
    const prompt = `${opts.systemPrompt ?? ""}\n${opts.appendSystemPrompt ?? ""}`
    expect(prompt).toContain("SELECTED_RULE_7319")
    expect(opts.pluginTools?.map((tool) => tool.name)).toContain("load_skill")
    releaseSkillLoadContext("skill-hybrid")
  })
})

describe("resolveSendOptions — skills the resident prompt names", () => {
  const send = async (sessionId: string, character: Character) =>
    resolveSendOptions({
      character,
      session: { id: sessionId, characterId: character.id } as ChatSession,
      executionIdentity: { runId: await runFor(sessionId) },
      skillRenderMode: "hybrid",
      // "Compare Q1-Q4 revenue": a chart request that matches no trigger word.
      skillIntents: [],
    })

  it("lets the model load the chart and diagram skills without a trigger word", async () => {
    const opts = await send("skill-visual", { ...baseCharacter, allowedTools: undefined })
    try {
      const prompt = opts.appendSystemPrompt ?? ""
      expect(prompt).toContain("`diagram-design`")
      // Named by the routing section, so not advertised a second time.
      expect(prompt).not.toContain("## Contextual skills")
      expect(opts.pluginTools?.map((tool) => tool.name)).toEqual(
        expect.arrayContaining(["load_skill", "load_skill_resource"])
      )
      for (const id of ["chart-design", "diagram-design"]) {
        await expect(loadSkillForSession("skill-visual", id)).resolves.toMatchObject({ ok: true })
      }
      await expect(loadSkillForSession("skill-visual", "hatch-pet")).resolves.toMatchObject({
        ok: false,
        code: "out_of_scope",
      })
    } finally {
      releaseSkillLoadContext("skill-visual")
    }
  })

  it.each([
    ["ai-sdk" as const, false],
    ["claude-agent-sdk" as const, true],
  ])("tells a team session on %s about dispatching only where it can", async (engine, told) => {
    isStandaloneChatMode.mockReturnValue(engine === "ai-sdk")
    const sessionId = `skill-team-${engine}`
    const opts = await resolveSendOptions({
      character: { ...baseCharacter, allowedTools: undefined },
      session: { id: sessionId, characterId: baseCharacter.id, kind: "team" } as ChatSession,
      executionIdentity: { runId: await runFor(sessionId) },
      engine,
      preloadedEnv: {},
    })
    releaseSkillLoadContext(sessionId)
    // The declared agents alone do not say so: the AI SDK engine runs none of them.
    expect(Object.keys(opts.agents ?? {})).not.toEqual([])
    expect(opts.pluginTools?.map((tool) => tool.name) ?? []).not.toContain("dispatch_agent")
    expect(JSON.stringify(opts).includes("can dispatch agents")).toBe(told)
  })

  it("offers no loader when the character's own tool list excludes it", async () => {
    const opts = await send("skill-visual-narrow", baseCharacter)
    expect(opts.pluginTools?.map((tool) => tool.name) ?? []).not.toContain("load_skill")
  })
})
