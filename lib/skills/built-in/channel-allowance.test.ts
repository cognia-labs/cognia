import {
  channelSkillRefusal,
  intersectChannelSkillAllowances,
  intersectSkillSelectors,
} from "./channel-allowance"
import type { BuiltInSkill } from "./types"

type Skill = Pick<BuiltInSkill, "id" | "family" | "imAccess">

const read: Skill = { id: "lark.calendar.list", family: "lark", imAccess: "always" }
const write: Skill = { id: "lark.calendar.create", family: "lark", imAccess: "always" }
const destroy: Skill = { id: "lark.calendar.delete", family: "lark", imAccess: "opt-in" }
const blocked: Skill = { id: "desktop.only", family: "desktop", imAccess: "blocked" }
const skills = [read, write, destroy, blocked]

const admitted = (allowance: Parameters<typeof channelSkillRefusal>[1]) =>
  skills.filter((skill) => !channelSkillRefusal(skill, allowance)).map((skill) => skill.id)

describe("channelSkillRefusal — one reading of a conversation's allowance", () => {
  it('lets inherit and "all" admit every always skill and no opt-in one', () => {
    expect(admitted(undefined)).toEqual([read.id, write.id])
    expect(admitted("all")).toEqual([read.id, write.id])
    expect(channelSkillRefusal(destroy, undefined)).toBe("destructive_opt_in_required")
  })

  it("lets a list admit what it names, an opt-in skill included", () => {
    expect(admitted(["lark.*"])).toEqual([read.id, write.id, destroy.id])
    expect(admitted([destroy.id])).toEqual([destroy.id])
    expect(channelSkillRefusal(write, [destroy.id])).toBe("not_allowed_for_channel")
  })

  it("blocks everything for [] and never admits a blocked skill", () => {
    expect(admitted([])).toEqual([])
    expect(channelSkillRefusal(read, [])).toBe("channel_blocks_all_builtin_skills")
    expect(channelSkillRefusal(blocked, ["desktop.*"])).toBe("skill_blocked_in_im")
  })
})

describe("intersectChannelSkillAllowances — a queued turn may lose skills, never gain", () => {
  it("does not offer an opt-in skill the current inherit setting no longer admits (B05)", () => {
    const queued = intersectChannelSkillAllowances([destroy.id, read.id], undefined, skills)
    expect(admitted(queued)).toEqual([read.id])
  })

  it('keeps only the always skills a list names when the other side is "all"', () => {
    const queued = intersectChannelSkillAllowances("all", ["lark.*"], skills)
    expect(admitted(queued)).toEqual([read.id, write.id])
  })

  it("admits exactly the skills both sides admit, for every pair of shapes", () => {
    const shapes = [undefined, "all", [], [destroy.id], ["lark.*"], [read.id]] as const
    for (const accepted of shapes) {
      for (const current of shapes) {
        const a = accepted as Parameters<typeof channelSkillRefusal>[1]
        const c = current as Parameters<typeof channelSkillRefusal>[1]
        const both = admitted(a).filter((id) => admitted(c).includes(id))
        expect(admitted(intersectChannelSkillAllowances(a, c, skills))).toEqual(both)
      }
    }
  })

  it("leaves two non-lists as the current setting", () => {
    expect(intersectChannelSkillAllowances(undefined, "all", skills)).toBe("all")
    expect(intersectChannelSkillAllowances("all", undefined, skills)).toBeUndefined()
  })
})

describe("intersectSkillSelectors", () => {
  it("keeps the narrower selector of each overlapping pair", () => {
    expect(intersectSkillSelectors(["lark.*"], ["lark.calendar.list", "drive.*"])).toEqual([
      "lark.calendar.list",
    ])
    expect(intersectSkillSelectors(["a.x"], ["b.y"])).toEqual([])
  })
})
