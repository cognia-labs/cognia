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
import type { Character, ChatSession, SendOptions } from "@cognia/agent-config-types"
import { createResource } from "@/lib/db/skill-resources"
import { getDb } from "@/lib/db/schema"
import { createSkill, getSkill } from "@/lib/db/skills"
import { __resetSkillsForTesting, registerSkill } from "@/lib/plugin/registries/skill-registry"
import { ChosenSkillError } from "@/lib/skills/chosen-skills"
import {
  loadSkillForSession,
  loadSkillResourceForSession,
  releaseSkillLoadContext,
} from "@/lib/skills/runtime-loader"
import type { BuildOptionsContext } from "./build-options"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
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

const promptOf = (opts: SendOptions) =>
  `${opts.systemPrompt ?? ""}\n${opts.appendSystemPrompt ?? ""}`
const toolNames = (opts: SendOptions) => opts.pluginTools?.map((tool) => tool.name) ?? []

/** A skill somebody chose reaches the model, or the run does not start. */
describe("resolveSendOptions — the skill somebody chose", () => {
  const sessions = new Set<string>()
  let serial = 0
  afterEach(() => {
    for (const id of sessions) releaseSkillLoadContext(id)
    sessions.clear()
    __resetSkillsForTesting()
  })

  /** Every tool is allowed unless the character or the test narrows it. */
  const send = async (
    ctx: Partial<BuildOptionsContext>,
    session: Partial<ChatSession> = {}
  ): Promise<{ opts: SendOptions; sessionId: string }> => {
    const sessionId = `chosen-${++serial}`
    sessions.add(sessionId)
    const opts = await resolveSendOptions({
      character: { ...baseCharacter, allowedTools: undefined },
      session: { id: sessionId, characterId: baseCharacter.id, ...session } as ChatSession,
      executionIdentity: { runId: await runFor(sessionId) },
      turnId: `turn-${serial}`,
      ...ctx,
    })
    return { opts, sessionId }
  }
  const refusal = async (...args: Parameters<typeof send>) => {
    const outcome = await send(...args).catch((error: unknown) => error)
    if (!(outcome instanceof ChosenSkillError)) throw new Error("the run was not refused")
    return outcome.skills
  }
  const load = (sessionId: string, skillId: string) =>
    loadSkillForSession({ sessionId, turnId: `turn-${serial}` }, skillId)

  // Reads as a heading only inside hatch-pet's own body.
  const HATCH_PET_BODY = async () =>
    (await (await import("@/lib/skills/built-in-catalog")).loadBuiltInSkillContent("hatch-pet"))
      .trim()
      .slice(0, 200)

  it.each([undefined, "full", "hybrid"] as const)(
    "delivers a picked catalog built-in whole in %s mode, with a loader for its files",
    async (skillRenderMode) => {
      const { opts, sessionId } = await send({
        ephemeralSkillIds: ["skill_builtin_hatch_pet"],
        skillRenderMode,
      })
      expect(promptOf(opts)).toContain(await HATCH_PET_BODY())
      expect(toolNames(opts)).toEqual(expect.arrayContaining(["load_skill", "load_skill_resource"]))
      await expect(load(sessionId, "hatch-pet")).resolves.toMatchObject({ ok: true })
      await expect(
        loadSkillResourceForSession(
          { sessionId, turnId: `turn-${serial}` },
          "skill_builtin_hatch_pet",
          "references/animation.md"
        )
      ).resolves.toMatchObject({ ok: true, content: expect.any(String) })
    }
  )

  it("delivers the same pick to an agent whose tool list admits no loader", async () => {
    const { opts } = await send({
      character: baseCharacter,
      ephemeralSkillIds: ["builtin:hatch-pet"],
    })
    expect(promptOf(opts)).toContain(await HATCH_PET_BODY())
    expect(opts.allowedTools).not.toContain("load_skill")
  })

  it("lists no contextual built-in on a turn that offers no loader for it", async () => {
    const { opts } = await send({ skillIntents: ["create-pet"] })
    expect(toolNames(opts)).not.toContain("load_skill")
    expect(promptOf(opts)).not.toContain("hatch-pet")
  })

  describe("a skill only one workspace has on", () => {
    const workspace = async (id: string, skillId: string) =>
      getDb().projects.put({
        id,
        name: id,
        capabilityOverlay: { skill: { [skillId]: true } },
      } as unknown as Project)

    it.each(["enhanced", "minimal"] as const)("lists and loads it there, in %s", async (mode) => {
      isStandaloneChatMode.mockReturnValue(false)
      const skill = await createSkill({
        name: "House style",
        description: "How we write",
        content: "HOUSE_STYLE_BODY",
        status: "disabled",
      })
      await workspace("ws-a", skill.id)
      const ctx: Partial<BuildOptionsContext> = {
        character: { ...baseCharacter, allowedTools: undefined, skillIds: [skill.id] },
        skillRenderMode: "hybrid",
        engine: "ai-sdk",
        preloadedEnv: {},
      }
      const a = await send(ctx, { projectId: "ws-a", engineMode: mode })
      expect(a.opts.engineMode).toBe(mode)
      expect(promptOf(a.opts)).toContain(skill.id)
      await expect(load(a.sessionId, skill.slug!)).resolves.toMatchObject({
        ok: true,
        content: expect.stringContaining("HOUSE_STYLE_BODY"),
      })

      await getDb().projects.put({ id: "ws-b", name: "ws-b" } as unknown as Project)
      const b = await send(ctx, { projectId: "ws-b", engineMode: mode })
      expect(promptOf(b.opts)).not.toContain(skill.id)
      await expect(load(b.sessionId, skill.slug!)).resolves.toMatchObject({ ok: false })
    })

    it("does the same for a built-in, and refuses the pick in the other workspace", async () => {
      const id = "skill_builtin_hatch_pet"
      await getDb().skills.update(id, { status: "disabled" })
      await workspace("ws-a", id)
      const pick = { ephemeralSkillIds: [id], skillRenderMode: "hybrid" as const }
      const a = await send(pick, { projectId: "ws-a" })
      expect(promptOf(a.opts)).toContain(await HATCH_PET_BODY())
      await expect(load(a.sessionId, id)).resolves.toMatchObject({ ok: true })

      await getDb().projects.put({ id: "ws-b", name: "ws-b" } as unknown as Project)
      await expect(refusal(pick, { projectId: "ws-b" })).resolves.toEqual([
        { id, reason: "disabled" },
      ])
    })
  })

  describe("in Minimal mode", () => {
    beforeEach(() => isStandaloneChatMode.mockReturnValue(false))

    it("keeps the picked skill when the agent's own skills overflow the catalog", async () => {
      const own = await Promise.all(
        Array.from({ length: 400 }, (_, i) =>
          createSkill({
            name: `Ambient ${i}`,
            description: `Handles ambient case number ${i}`,
            content: `AMBIENT_${i}`,
          })
        )
      )
      const picked = await createSkill({
        name: "Zz picked last",
        description: "The one that matters",
        content: "PICKED_BODY",
        invocationPolicy: "explicit",
      })
      const { opts, sessionId } = await send(
        {
          engine: "ai-sdk",
          preloadedEnv: {},
          character: {
            ...baseCharacter,
            allowedTools: undefined,
            skillIds: own.map((skill) => skill.id),
          },
          ephemeralSkillIds: [picked.id],
          skillRenderMode: "hybrid",
        },
        { engineMode: "minimal" }
      )
      expect(opts.engineMode).toBe("minimal")
      const prompt = promptOf(opts)
      expect(prompt).toContain(picked.id)
      // The ceiling did cut: the last of the agent's own skills is not listed.
      expect(own.filter((skill) => prompt.includes(skill.id)).length).toBeLessThan(own.length)
      expect(toolNames(opts)).toContain("load_skill")
      await expect(load(sessionId, picked.id)).resolves.toMatchObject({
        ok: true,
        content: expect.stringContaining("PICKED_BODY"),
      })
    })
  })

  describe("named by a step's capability grant", () => {
    const grant = (...add: string[]) => ({
      capabilityGrants: [{ version: 1, scope: "turn", skills: { add } }] as never,
    })

    it("delivers an explicit-only skill and one the agent's own skills would crowd out", async () => {
      const ambient = await createSkill({ name: "Ambient", content: "A ".repeat(7_000) })
      const explicit = await createSkill({
        name: "Explicit only",
        content: "EXPLICIT_ONLY_BODY",
        invocationPolicy: "explicit",
      })
      const late = await createSkill({ name: "Late", content: `LATE_BODY ${"b ".repeat(3_000)}` })
      const { opts } = await send({
        character: { ...baseCharacter, allowedTools: undefined, skillIds: [ambient.id] },
        ...grant(explicit.id, late.id),
      })
      expect(promptOf(opts)).toContain("EXPLICIT_ONLY_BODY")
      expect(promptOf(opts)).toContain("LATE_BODY")
    })

    it("does not start a run whose skills are missing or off, and names each", async () => {
      const off = await createSkill({ name: "Switched off", content: "x", status: "disabled" })
      await expect(refusal(grant("skill_gone", off.id))).resolves.toEqual([
        { id: "skill_gone", reason: "not_found" },
        { id: off.id, name: "Switched off", reason: "disabled" },
      ])
    })

    it("refuses a skill outside the set the run is confined to", async () => {
      const skill = await createSkill({ name: "Outside", content: "x" })
      await expect(
        refusal({
          capabilityGrants: [
            { version: 1, scope: "turn", skills: { add: [skill.id], only: [] } },
          ] as never,
        })
      ).resolves.toEqual([expect.objectContaining({ id: skill.id, reason: "not_permitted" })])
    })
  })

  describe("contributed by a plugin", () => {
    const markers = globalThis as Record<string, unknown>
    afterEach(() => {
      delete markers.__COGNIA_HEADLESS__
    })

    it("serves the files of its package, by every name the run knows it by", async () => {
      const { mkdir, mkdtemp, rm, writeFile } = await import("node:fs/promises")
      const { join } = await import("node:path")
      const root = await mkdtemp(join((await import("node:os")).tmpdir(), "cognia-plugin-"))
      try {
        await mkdir(join(root, "references"))
        await writeFile(
          join(root, "SKILL.md"),
          "---\nname: guide\ndescription: d\n---\nPLUGIN_BODY: read references/guide.md"
        )
        await writeFile(join(root, "references", "guide.md"), "GUIDE_TEXT")
        markers.__COGNIA_HEADLESS__ = true
        registerSkill(
          "plug:guide",
          {
            id: "plug:guide",
            name: "Guide",
            description: "d",
            source: { kind: "local-folder", path: root },
          },
          { pluginId: "plug" }
        )
        for (const ctx of [
          { ephemeralSkillIds: ["plug:guide"] },
          {
            character: {
              ...baseCharacter,
              allowedTools: undefined,
              pluginSkillIds: ["plug:guide"],
            },
            skillRenderMode: "hybrid" as const,
          },
        ]) {
          const { opts, sessionId } = await send(ctx)
          expect(toolNames(opts)).toContain("load_skill_resource")
          await expect(load(sessionId, "plug:guide")).resolves.toMatchObject({
            ok: true,
            content: expect.stringMatching(/PLUGIN_BODY[\s\S]*references\/guide\.md/),
          })
          await expect(
            loadSkillResourceForSession(
              { sessionId, turnId: `turn-${serial}` },
              "plug:guide",
              "references/guide.md"
            )
          ).resolves.toMatchObject({ ok: true, content: "GUIDE_TEXT" })
        }
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    })

    it("does not start a run with an Anthropic-hosted skill, and counts no use", async () => {
      registerSkill(
        "plug:hosted",
        {
          id: "plug:hosted",
          name: "Hosted",
          description: "d",
          source: { kind: "anthropic-managed", containerSkillId: "skill_01" },
        },
        { pluginId: "plug" }
      )
      await expect(refusal({ ephemeralSkillIds: ["plug:hosted"] })).resolves.toEqual([
        { id: "plug:hosted", name: "Hosted", reason: "managed" },
      ])
      // One of the agent's own does not stop the run.
      await send({
        character: { ...baseCharacter, allowedTools: undefined, pluginSkillIds: ["plug:hosted"] },
      })
      await expect(getDb().pluginSkillUsage.get("plug:hosted")).resolves.toBeUndefined()
    })
  })

  it("leaves a pick switched off for this conversation out, and runs", async () => {
    const skill = await createSkill({ name: "Muted", content: "MUTED_BODY" })
    const { opts } = await send({ ephemeralSkillIds: [skill.id] }, { disabledSkillIds: [skill.id] })
    expect(promptOf(opts)).not.toContain("MUTED_BODY")
  })

  it("skips a standing switch whose skill is gone", async () => {
    const skill = await createSkill({ name: "Standing", content: "STANDING_BODY" })
    const { opts } = await send({
      ephemeralSkillIds: [skill.id, "skill_gone"],
      standingSkillSelection: true,
    })
    expect(promptOf(opts)).toContain("STANDING_BODY")
  })

  describe("a forked skill", () => {
    const forked = () =>
      createSkill({ name: "Audit", content: "FORK_BODY", context: "fork" } as Parameters<
        typeof createSkill
      >[0])

    it("comes with the loader that runs it, even under a narrow tool list", async () => {
      const skill = await forked()
      const { opts, sessionId } = await send({
        character: baseCharacter,
        ephemeralSkillIds: [skill.id],
      })
      expect(promptOf(opts)).toContain("isolated forked subagent")
      expect(promptOf(opts)).not.toContain("FORK_BODY")
      expect(toolNames(opts)).toContain("load_skill")
      expect(opts.allowedTools).toContain("load_skill")
      await expect(load(sessionId, skill.id)).resolves.toMatchObject({ ok: true })
    })

    it("does not start a run that may not call the loader", async () => {
      const skill = await forked()
      await expect(
        refusal({
          character: { ...baseCharacter, disallowedTools: ["load_skill"] } as Character,
          ephemeralSkillIds: [skill.id],
        })
      ).resolves.toEqual([{ id: skill.id, name: "Audit", reason: "no_loader" }])
    })
  })

  it("counts a use when a body is delivered: once a turn, and not for a listing", async () => {
    const listed = await createSkill({ name: "Listed", content: "x" })
    const picked = await createSkill({ name: "Picked", content: "y" })
    const uses = async (id: string) => (await getSkill(id))?.usageCount ?? 0
    const ctx = {
      character: { ...baseCharacter, allowedTools: undefined, skillIds: [listed.id] },
      ephemeralSkillIds: [picked.id],
      skillRenderMode: "hybrid" as const,
    }
    const { sessionId } = await send(ctx)
    expect(await uses(picked.id)).toBe(1)
    expect(await uses(listed.id)).toBe(0)
    await load(sessionId, listed.id)
    await load(sessionId, listed.slug!)
    await load(sessionId, picked.id)
    // The same turn resolved again, as a retry on another engine does.
    await resolveSendOptions({
      ...ctx,
      session: { id: sessionId, characterId: baseCharacter.id } as ChatSession,
      executionIdentity: { runId: await runFor(sessionId) },
      turnId: `turn-${serial}`,
    })
    await load(sessionId, listed.id)
    expect([await uses(picked.id), await uses(listed.id)]).toEqual([1, 1])
  })

  it.each([10, 100])("lists %i skills without a read per skill", async (count) => {
    const own = await Promise.all(
      Array.from({ length: count }, (_, i) =>
        createSkill({ name: `Own ${i}`, description: "d", content: "BODY" })
      )
    )
    await createResource({
      skillId: own[0]!.id,
      kind: "reference",
      name: "a.md",
      path: "references/a.md",
      content: "x",
    })
    const db = getDb()
    const filesRead = jest.fn((row: unknown) => row)
    const queries = jest.spyOn(db.skillResources, "where")
    db.skillResources.hook("reading", filesRead)
    try {
      const { opts } = await send({
        character: {
          ...baseCharacter,
          allowedTools: undefined,
          skillIds: own.map((skill) => skill.id),
        },
        skillRenderMode: "hybrid",
      })
      expect(toolNames(opts)).toContain("load_skill_resource")
      expect(queries.mock.calls.length).toBeLessThanOrEqual(1)
      expect(filesRead).not.toHaveBeenCalled()
    } finally {
      queries.mockRestore()
      db.skillResources.hook("reading").unsubscribe(filesRead)
    }
  })
})
