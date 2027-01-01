import { __resetSkillsForTesting, registerSkill } from "@/lib/plugin/registries/skill-registry"

const recordSkillUsage = jest.fn(async (_ids: string[]) => undefined)
const recordPluginSkillUsage = jest.fn(
  async (_ids: string[], _pluginIds?: Map<string, string>) => undefined
)
jest.mock("@/lib/db/skills", () => ({
  recordSkillUsage: (ids: string[]) => recordSkillUsage(ids),
}))
jest.mock("@/lib/db/plugin-skill-usage", () => ({
  recordPluginSkillUsage: (ids: string[], pluginIds?: Map<string, string>) =>
    recordPluginSkillUsage(ids, pluginIds),
}))

import { countDeliveredSkills } from "./usage"

beforeEach(() => {
  recordSkillUsage.mockClear()
  recordPluginSkillUsage.mockClear()
  __resetSkillsForTesting()
})

describe("countDeliveredSkills", () => {
  it("counts a skill once per turn and session", async () => {
    await countDeliveredSkills({ sessionId: "s1", turnId: "t1" }, ["a", "a", "b"])
    await countDeliveredSkills({ sessionId: "s1", turnId: "t1" }, ["a", "c"])
    await countDeliveredSkills({ sessionId: "s1", turnId: "t2" }, ["a"])
    await countDeliveredSkills({ sessionId: "s2", turnId: "t1" }, ["a"])
    expect(recordSkillUsage.mock.calls).toEqual([[["a", "b"]], [["c"]], [["a"]], [["a"]]])
  })

  it("writes nothing when the turn already counted them all", async () => {
    await countDeliveredSkills({ sessionId: "s3", turnId: "t1" }, ["a"])
    recordSkillUsage.mockClear()
    await countDeliveredSkills({ sessionId: "s3", turnId: "t1" }, ["a"])
    await countDeliveredSkills({ sessionId: "s3", turnId: "t1" }, [])
    expect(recordSkillUsage).not.toHaveBeenCalled()
    expect(recordPluginSkillUsage).not.toHaveBeenCalled()
  })

  it("keeps a plugin's skills in their own table", async () => {
    registerSkill(
      "plug:guide",
      {
        id: "plug:guide",
        name: "Guide",
        description: "",
        source: { kind: "inline", markdown: "body" },
      },
      { pluginId: "plug" }
    )
    await countDeliveredSkills({ sessionId: "s4" }, ["plug:guide", "library"])
    expect(recordSkillUsage).toHaveBeenCalledWith(["library"])
    expect(recordPluginSkillUsage).toHaveBeenCalledWith(
      ["plug:guide"],
      new Map([["plug:guide", "plug"]])
    )
  })
})
