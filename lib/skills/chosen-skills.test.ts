import { ChosenSkillError, ChosenSkills } from "./chosen-skills"

function refusalOf(chosen: ChosenSkills): ChosenSkillError | undefined {
  try {
    chosen.assertDelivered()
  } catch (error) {
    if (error instanceof ChosenSkillError) return error
    throw error
  }
}

describe("ChosenSkills", () => {
  it("passes when every chosen skill was delivered", () => {
    const chosen = new ChosenSkills(["a", "b", "a"])
    expect(chosen.ids).toEqual(["a", "b"])
    chosen.deliver("a")
    chosen.deliver("b")
    expect(refusalOf(chosen)).toBeUndefined()
  })

  it("refuses a skill no path reported on", () => {
    const chosen = new ChosenSkills(["a", "b"])
    chosen.deliver("a")
    expect(chosen.unexplained).toEqual(["b"])
    const error = refusalOf(chosen)
    expect(error).toMatchObject({
      code: "chosen_skill_undeliverable",
      retryable: false,
      skills: [{ id: "b", reason: "not_found" }],
    })
    expect(error?.message).toContain('skill "b" cannot be used: it does not exist here')
  })

  it("names every refused skill with its reason", () => {
    const chosen = new ChosenSkills(["a", "b"])
    chosen.refuse("a", "managed", { name: "Hosted" })
    chosen.refuse("b", "unavailable", { detail: "no browser" })
    chosen.refuse("somebody else's", "disabled")
    expect(chosen.unexplained).toEqual([])
    const error = refusalOf(chosen)
    expect(error?.skills).toEqual([
      { id: "a", name: "Hosted", reason: "managed" },
      { id: "b", reason: "unavailable", detail: "no browser" },
    ])
    expect(error?.message).toMatch(/"Hosted" cannot be used: it is hosted by Anthropic.*no browser/)
  })

  it("lets a later refusal overrule a delivery", () => {
    const chosen = new ChosenSkills(["a"])
    chosen.deliver("a")
    chosen.refuseAll("prompt_replaced")
    expect(refusalOf(chosen)?.skills).toEqual([{ id: "a", reason: "prompt_replaced" }])
  })

  it("knows a built-in by any of its ids", () => {
    const chosen = new ChosenSkills(["builtin:hatch-pet", "skill_builtin_hatch_pet"])
    expect(chosen.ids).toEqual(["builtin:hatch-pet"])
    expect(chosen.has("hatch-pet")).toBe(true)
    chosen.deliver("skill_builtin_hatch_pet")
    expect(refusalOf(chosen)).toBeUndefined()
  })
})
