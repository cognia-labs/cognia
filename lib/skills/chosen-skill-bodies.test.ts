import { createResource } from "@/lib/db/skill-resources"
import { getDb } from "@/lib/db/schema"
import { createSkill } from "@/lib/db/skills"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { __resetSkillsForTesting, registerSkill } from "@/lib/plugin/registries/skill-registry"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import { readChosenSkillBodies } from "./chosen-skill-bodies"
import { ChosenSkillError, type RefusedSkill } from "./chosen-skills"

const mockDerivedHistory = jest.fn(
  async (_reader: unknown, messages: { text: string }[], _source: unknown) => ({ messages })
)
jest.mock("@/lib/execution/personal-visibility", () => ({
  ...jest.requireActual("@/lib/execution/personal-visibility"),
  preparePersonalDerivedHistory: (reader: unknown, messages: never, source: unknown) =>
    mockDerivedHistory(reader, messages, source),
}))

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  __resetSkillsForTesting()
  mockDerivedHistory.mockClear()
})
afterAll(dbFixture.dispose)

async function refused(
  grant: Parameters<typeof readChosenSkillBodies>[0],
  run: Parameters<typeof readChosenSkillBodies>[1] = {}
): Promise<readonly RefusedSkill[]> {
  const error = await readChosenSkillBodies(grant, run).catch((reason: unknown) => reason)
  if (!(error instanceof ChosenSkillError)) throw new Error("the run was not refused")
  return error.skills
}

describe("readChosenSkillBodies", () => {
  it("gives a library, a plugin and a built-in skill as text, files that were inlined included", async () => {
    const row = await createSkill({
      name: "House style",
      content: "LIBRARY_BODY",
      invocationPolicy: "explicit",
    })
    for (const [path, inline] of [
      ["references/short.md", true],
      ["references/long.md", false],
    ] as const)
      await createResource({
        skillId: row.id,
        kind: "reference",
        name: path,
        path,
        content: `TEXT OF ${path}`,
        inline,
      })
    registerSkill(
      "plug:guide",
      {
        id: "plug:guide",
        name: "Guide",
        description: "d",
        source: { kind: "inline", markdown: "PLUGIN_BODY" },
      },
      { pluginId: "plug" }
    )
    const { text, skillIds } = await readChosenSkillBodies(
      { add: [row.id, "plug:guide", "builtin:hatch-pet"] },
      {}
    )
    expect(new Set(skillIds)).toEqual(new Set([row.id, "plug:guide", "skill_builtin_hatch_pet"]))
    expect(text).toContain("LIBRARY_BODY")
    expect(text).toContain("PLUGIN_BODY")
    expect(text).toContain("## hatch-pet")
    expect(text).toContain("TEXT OF references/short.md")
    // Nothing on this run could open it, so it is not offered.
    expect(text).not.toContain("references/long.md")
  })

  it("has nothing to say when nothing was chosen", async () => {
    await expect(readChosenSkillBodies({}, {})).resolves.toEqual({ text: "", skillIds: [] })
  })

  it("names every skill it cannot give, and why", async () => {
    const off = await createSkill({ name: "Off", content: "x", status: "disabled" })
    const flow = await createSkill({ name: "Flow", content: "x", kind: "workflow" } as Parameters<
      typeof createSkill
    >[0])
    const outside = await createSkill({ name: "Outside", content: "x" })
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
    const add = ["gone", off.id, flow.id, "plug:hosted"]
    expect(await refused({ add: [...add, outside.id], only: add })).toEqual([
      { id: "gone", reason: "not_found" },
      { id: off.id, name: "Off", reason: "disabled" },
      { id: flow.id, name: "Flow", reason: "unavailable", detail: expect.any(String) },
      { id: "plug:hosted", name: "Hosted", reason: "managed" },
      { id: outside.id, reason: "not_permitted" },
    ])
  })

  it("follows the workspace's own switches", async () => {
    const row = await createSkill({ name: "Here only", content: "HERE", status: "disabled" })
    await getDb().projects.put({
      id: "ws-a",
      name: "ws-a",
      capabilityOverlay: { skill: { [row.id]: true } },
    } as unknown as Project)
    await expect(
      readChosenSkillBodies({ add: [row.id] }, { scope: { projectId: "ws-a" } })
    ).resolves.toMatchObject({ skillIds: [row.id] })
    expect(await refused({ add: [row.id] }, { scope: { projectId: "ws-b" } })).toEqual([
      { id: row.id, name: "Here only", reason: "disabled" },
    ])
  })

  it("withholds a skill recorded from a history this run may not read", async () => {
    const row = await createSkill({ name: "Recorded", content: "STEPS", source: "generated" })
    const run = { sessionId: "chat", executionRunId: "run-1" }
    await expect(readChosenSkillBodies({ add: [row.id] }, run)).resolves.toMatchObject({
      skillIds: [row.id],
    })
    expect(mockDerivedHistory).toHaveBeenCalledWith(
      "chat",
      [expect.objectContaining({ id: `recorded-skill:${row.id}` })],
      expect.objectContaining({ executionRunId: "run-1" })
    )
    mockDerivedHistory.mockResolvedValueOnce({ messages: [{ text: "[withheld]" }] })
    expect(await refused({ add: [row.id] }, run)).toEqual([{ id: row.id, reason: "private" }])
  })
})
