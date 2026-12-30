import { skillSourceFields } from "./source-fields"

describe("skillSourceFields", () => {
  it("carries what the source says and names what it dropped", () => {
    const fields = skillSourceFields({
      content: "Body",
      context: "fork",
      agent: "reviewer",
      tags: ["a"],
    })

    expect(fields).toMatchObject({
      content: "Body",
      context: "fork",
      agent: "reviewer",
      tags: ["a"],
    })
    // Present and undefined, so writing the draft over a row clears the key.
    expect(Object.keys(fields)).toEqual(expect.arrayContaining(["description", "allowedTools"]))
    expect(fields.description).toBeUndefined()
  })

  it("leaves out what the app itself owns", () => {
    const draft = { id: "s1", name: "Name", status: "disabled", content: "Body" }
    expect(skillSourceFields(draft)).not.toHaveProperty("id")
    expect(skillSourceFields(draft)).not.toHaveProperty("name")
    expect(skillSourceFields(draft)).not.toHaveProperty("status")
  })
})
