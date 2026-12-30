/** @jest-environment node */
import { composeInstructions, turnInstructions } from "./session-instructions"

const envelope = (fields: Record<string, string>) => ({
  hash: "h",
  developerInstructions: "",
  ...fields,
})

describe("composeInstructions", () => {
  it("sends a text named by two sources once", () => {
    expect(
      composeInstructions({
        systemPrompt: "Follow the project rules.",
        instructionEnvelope: envelope({ developerInstructions: "Follow the project rules." }),
      })
    ).toBe("Follow the project rules.")
  })

  it("keeps every distinct source, in order", () => {
    expect(
      composeInstructions({
        systemPrompt: "system",
        instructionEnvelope: envelope({
          developerInstructions: "developer",
          customInstructions: "custom",
          projectContextSummary: "project",
          skillsSummary: "skills",
        }),
        briefMode: true,
      })
    ).toBe("system\n\ndeveloper\n\ncustom\n\nproject\n\nskills\n\nAnswer concisely.")
  })

  it("is empty when nothing was named", () => {
    expect(composeInstructions({})).toBe("")
    expect(composeInstructions({ systemPrompt: "  ", instructionEnvelope: envelope({}) })).toBe("")
  })
})

describe("turnInstructions", () => {
  it("equals the bound text when the turn repeats what the session was created with", () => {
    const sources = {
      systemPrompt: "same",
      instructionEnvelope: envelope({ developerInstructions: "same", customInstructions: "more" }),
    }
    expect(turnInstructions(composeInstructions(sources), sources)).toBe(
      composeInstructions(sources)
    )
  })

  it("lets a turn replace, extend or keep the bound text", () => {
    expect(turnInstructions("bound", { systemPrompt: "changed" })).toBe("changed")
    expect(turnInstructions("bound", { briefMode: true })).toBe("bound\n\nAnswer concisely.")
    expect(turnInstructions("bound", {})).toBe("bound")
  })

  it("does not add what the session already holds", () => {
    const bound = composeInstructions({ systemPrompt: "bound", briefMode: true })
    expect(turnInstructions(bound, { briefMode: true })).toBe(bound)
  })
})
