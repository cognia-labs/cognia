/**
 * @jest-environment node
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  LOAD_SKILL_TOOL_NAME,
  LOAD_SKILL_RESOURCE_TOOL_NAME,
  buildLoadSkillManifestEntry,
  buildLoadSkillManifestEntries,
  buildLoadSkillSchema,
  handleCliLoadSkill,
  handleCliLoadSkillResource,
  parseLoadSkillArgs,
  registerCliSkillLoadContext,
  releaseCliSkillLoadContext,
  renderLoadedSkill,
} from "./skill-load-tool"
import type { Skill, SkillResource } from "@cognia/agent-config-types"
import type { PluginToolExecRequest } from "@/lib/plugin/bridge/agent-tool-types"
import { registerSkill, unregisterSkillsByPlugin } from "@/lib/plugin/registries/skill-registry"

function skill(over: Partial<Skill> = {}): Skill {
  return {
    id: "deep-research",
    name: "Deep Research",
    description: "Fan out web searches",
    content: "Step 1. Search broadly.\nStep 2. Verify each claim.",
    createdAt: 0,
    updatedAt: 0,
    ...over,
  } as Skill
}

function req(args: Record<string, unknown>): PluginToolExecRequest {
  return {
    name: LOAD_SKILL_TOOL_NAME,
    args,
    sessionId: "sess-1",
    toolUseId: "tu-1",
  } as PluginToolExecRequest
}

const resources: SkillResource[] = [
  {
    id: "r1",
    skillId: "deep-research",
    kind: "reference",
    name: "rubric.md",
    path: "references/rubric.md",
    content: "Verify primary sources.",
    encoding: "utf-8",
    createdAt: 0,
    updatedAt: 0,
  },
]

describe("buildLoadSkillSchema / manifest", () => {
  it("keeps skill_id as a static string schema without volatile enums", () => {
    const schema = buildLoadSkillSchema([
      { id: "a", name: "A" },
      { id: "b", name: "B" },
    ]) as {
      properties: { skill_id: { type: string; enum?: string[] }; input?: { type: string } }
      required: string[]
    }
    expect(schema.properties.skill_id.type).toBe("string")
    expect(schema.properties.skill_id.enum).toBeUndefined()
    expect(schema.properties.input?.type).toBe("string")
    expect(schema.required).toEqual(["skill_id"])
  })

  it("omits the enum when no skills are advertised", () => {
    const schema = buildLoadSkillSchema([]) as {
      properties: { skill_id: { enum?: string[] } }
    }
    expect(schema.properties.skill_id.enum).toBeUndefined()
  })

  it("manifest stays compact and static without duplicating the system prompt catalog", () => {
    const entry = buildLoadSkillManifestEntry([
      { id: "deep-research", name: "Deep Research", description: "Fan out" },
    ])
    expect(entry.name).toBe(LOAD_SKILL_TOOL_NAME)
    expect(entry.description).toContain("skills catalog")
    expect(entry.description).not.toContain("deep-research: Fan out")
  })

  it("manifest description stays identical regardless of skill list length", () => {
    expect(buildLoadSkillManifestEntry([]).description).toBe(
      buildLoadSkillManifestEntry([{ id: "a", name: "A", description: "desc" }]).description
    )
  })

  it("advertises both scoped read-only loaders", () => {
    expect(
      buildLoadSkillManifestEntries([{ id: "deep-research", name: "Deep Research" }]).map(
        (entry) => entry.name
      )
    ).toEqual([LOAD_SKILL_TOOL_NAME, LOAD_SKILL_RESOURCE_TOOL_NAME])
  })

  it("keeps both body and resource schemas static across skill sets (scope is enforced at call time)", () => {
    const entries = buildLoadSkillManifestEntries(
      [{ id: "skill_builtin_ocr_extraction", name: "OCR" }],
      ["skill_builtin_workflow_authoring"]
    )
    const body = entries[0].jsonSchema as {
      properties: { skill_id: { type: string; enum?: string[] } }
    }
    const resource = entries[1].jsonSchema as {
      properties: { skill_id: { type: string; enum?: string[] } }
    }
    expect(body.properties.skill_id.type).toBe("string")
    expect(body.properties.skill_id.enum).toBeUndefined()
    expect(resource.properties.skill_id.type).toBe("string")
    expect(resource.properties.skill_id.enum).toBeUndefined()
  })

  it("keeps the resource id schema open when catalog metadata lookup degrades", () => {
    const resource = buildLoadSkillManifestEntries([])[1].jsonSchema as {
      properties: { skill_id: { enum?: string[] } }
    }
    expect(resource.properties.skill_id.enum).toBeUndefined()
  })
})

describe("parseLoadSkillArgs", () => {
  it("reads skill_id and common aliases", () => {
    expect(parseLoadSkillArgs({ skill_id: "x" })).toBe("x")
    expect(parseLoadSkillArgs({ skillId: " y " })).toBe("y")
    expect(parseLoadSkillArgs({ id: "z" })).toBe("z")
    expect(parseLoadSkillArgs({ name: "n" })).toBe("n")
  })

  it("returns null for a missing/blank id", () => {
    expect(parseLoadSkillArgs({})).toBeNull()
    expect(parseLoadSkillArgs({ skill_id: "  " })).toBeNull()
    expect(parseLoadSkillArgs({ skill_id: 7 })).toBeNull()
  })
})

describe("renderLoadedSkill", () => {
  it("renders the name heading + trimmed body", () => {
    expect(renderLoadedSkill(skill())).toBe(
      "# Deep Research\n\nStep 1. Search broadly.\nStep 2. Verify each claim."
    )
  })

  it("notes an empty body", () => {
    expect(renderLoadedSkill(skill({ content: "   " }))).toContain("empty body")
  })
})

it("loads an offered pet skill from a CLI store that predates it", async () => {
  const { ensureCliDb, disposeOpenCliDb } = await import("../db/bootstrap")
  const { getDb } = await import("@/lib/db/schema")
  const id = "skill_builtin_hatch_pet"
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-skill-upgrade-"))
  const load = () => handleCliLoadSkill(req({ skill_id: "builtin:hatch-pet" }))
  try {
    const initial = await ensureCliDb({ home })
    expect(await getDb().skills.get(id)).toBeDefined()
    await getDb().skills.delete(id)
    await initial.dispose()

    await ensureCliDb({ home })
    expect(await getDb().skills.get(id)).toBeUndefined()
    registerCliSkillLoadContext("sess-1", { allowedSkillIds: [] })
    expect((await load()).result).toMatchObject({ ok: false, code: "out_of_scope" })
    registerCliSkillLoadContext("sess-1", {
      allowedSkillIds: [id],
      allowScriptMaterialization: false,
    })
    const response = await load()
    expect(response.result).toMatchObject({
      ok: true,
      skillId: id,
      skillName: "hatch-pet",
      content: expect.stringMatching(/references\/animation\.md[\s\S]*scripts\/pet_atlas\.py/),
    })
    const resource = await handleCliLoadSkillResource({
      ...req({ skill_id: id, path: "scripts/pet_atlas.py" }),
      name: LOAD_SKILL_RESOURCE_TOOL_NAME,
    })
    expect(resource.result).toMatchObject({ ok: true, binary: false, content: expect.any(String) })
    expect(await getDb().skills.get(id)).toBeUndefined()
    await getDb().skills.put(skill({ id, content: "My instructions", status: "enabled" }))
    expect((await load()).result).toMatchObject({
      ok: true,
      content: expect.stringContaining("My instructions"),
    })
    await getDb().skills.update(id, { status: "disabled" })
    expect((await load()).result).toMatchObject({ ok: false, code: "out_of_scope" })
  } finally {
    releaseCliSkillLoadContext("sess-1")
    await disposeOpenCliDb()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

describe("handleCliLoadSkill", () => {
  beforeEach(() => {
    releaseCliSkillLoadContext("sess-1")
    registerCliSkillLoadContext("sess-1", {
      allowedSkillIds: ["deep-research"],
      get: async (id) => (id === "deep-research" ? skill() : undefined),
      listResources: async () => resources,
    })
  })

  afterEach(() => releaseCliSkillLoadContext("sess-1"))

  it("returns the skill body as the tool result", async () => {
    const res = await handleCliLoadSkill(req({ skill_id: "deep-research" }))
    expect(res).toMatchObject({ sessionId: "sess-1", toolUseId: "tu-1" })
    expect(res.result).toEqual({
      ok: true,
      skillId: "deep-research",
      skillName: "Deep Research",
      content: expect.stringContaining("# Deep Research"),
    })
    const sent = JSON.stringify(res.result)
    expect(sent).toContain("references/rubric.md")
    expect(sent.split("Verify each claim").length - 1).toBe(1)
    expect(res.error).toBeUndefined()
  })

  it("loads a skill an enabled plugin contributes", async () => {
    registerSkill(
      "cli-plugin:guide",
      {
        id: "cli-plugin:guide",
        name: "Plugin guide",
        description: "d",
        source: { kind: "inline", markdown: "PLUGIN-GUIDE-BODY" },
      },
      { pluginId: "cli-plugin" }
    )
    try {
      registerCliSkillLoadContext("sess-1", {
        allowedSkillIds: ["cli-plugin:guide"],
        listResources: async () => [],
        recordUsage: async () => undefined,
      })
      const res = await handleCliLoadSkill(req({ skill_id: "cli-plugin:guide" }))
      expect(res.result).toMatchObject({
        ok: true,
        content: expect.stringContaining("PLUGIN-GUIDE-BODY"),
      })
    } finally {
      unregisterSkillsByPlugin("cli-plugin")
    }
  })

  it("counts a skill once per turn, whether the prompt carried it or the model loaded it", async () => {
    const recordUsage = jest.fn(async (_ids: string[]) => undefined)
    const bind = (turnId: string, attemptId = "a1") =>
      registerCliSkillLoadContext("sess-1", {
        allowedSkillIds: ["deep-research", "in-prompt"],
        deliveredSkillIds: ["in-prompt"],
        turnId,
        attemptId,
        get: async (id) => skill({ id }),
        listResources: async () => [],
        recordUsage,
      })
    const load = (skillId: string, turnId: string, attemptId = "a1") =>
      handleCliLoadSkill({ ...req({ skill_id: skillId }), turnId, attemptId })

    bind("count-1")
    await load("deep-research", "count-1")
    await load("deep-research", "count-1")
    await load("in-prompt", "count-1")
    bind("count-1", "a2")
    await load("deep-research", "count-1", "a2")
    expect(recordUsage.mock.calls.flatMap(([ids]) => ids).sort()).toEqual([
      "deep-research",
      "in-prompt",
    ])

    bind("count-2")
    expect(recordUsage.mock.calls.flatMap(([ids]) => ids).sort()).toEqual([
      "deep-research",
      "in-prompt",
      "in-prompt",
    ])
  })

  it("reports a missing id without throwing", async () => {
    const res = await handleCliLoadSkill(req({ skill_id: "nope" }))
    expect(res.result).toMatchObject({ ok: false, code: "out_of_scope" })
  })

  it("guides the model when no id is supplied", async () => {
    const res = await handleCliLoadSkill(req({}))
    expect(res.result).toContain("provide `{skill_id}`")
  })

  it("collapses a Dexie read failure onto an error string", async () => {
    registerCliSkillLoadContext("sess-1", {
      allowedSkillIds: ["x"],
      get: async () => {
        throw new Error("db locked")
      },
    })
    const res = await handleCliLoadSkill(req({ skill_id: "x" }))
    expect(res.error).toContain("load_skill failed: db locked")
  })

  it("rejects a disabled row even when its id was mistakenly registered", async () => {
    registerCliSkillLoadContext("sess-1", {
      allowedSkillIds: ["deep-research"],
      get: async () => skill({ status: "disabled" }),
    })
    const res = await handleCliLoadSkill(req({ skill_id: "deep-research" }))
    expect(res.result).toMatchObject({ ok: false, code: "out_of_scope" })
  })

  it("pages a resource through the shared scoped loader", async () => {
    const resourceReq = {
      ...req({ skill_id: "deep-research", path: "references/rubric.md", limit: 6 }),
      name: LOAD_SKILL_RESOURCE_TOOL_NAME,
    }
    const res = await handleCliLoadSkillResource(resourceReq)
    expect(res.result).toMatchObject({
      ok: true,
      content: "Verify",
      nextOffset: 6,
    })
  })

  it("forks context: fork skills through deps.forkSkill and enforces cycle/depth guards (Q9)", async () => {
    registerCliSkillLoadContext("sess-1", {
      allowedSkillIds: ["deep-research"],
      get: async () => skill({ context: "fork", agent: "researcher" }),
      listResources: async () => [],
      forkDepth: 0,
      forkChain: [],
    })
    const forkSkill = jest.fn(async () => ({ ok: true as const, text: "Fork summary" }))
    const okRes = await handleCliLoadSkill(
      req({ skill_id: "deep-research", input: "analyze repo" }),
      { forkSkill }
    )
    expect(forkSkill).toHaveBeenCalledWith(
      expect.objectContaining({
        input: "analyze repo",
        forkDepth: 1,
        forkChain: ["deep-research"],
      })
    )
    expect(okRes.result).toMatchObject({ ok: true, forked: true, content: "Fork summary" })

    registerCliSkillLoadContext("sess-1", {
      allowedSkillIds: ["deep-research"],
      get: async () => skill({ context: "fork" }),
      listResources: async () => [],
      forkDepth: 1,
      forkChain: ["deep-research"],
    })
    const cycleRes = await handleCliLoadSkill(req({ skill_id: "deep-research" }), { forkSkill })
    expect(cycleRes.result).toMatchObject({ ok: false, code: "fork_cycle" })
  })
})
