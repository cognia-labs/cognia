import {
  applyVariableMapping,
  decideVariable,
  deriveInputVariables,
  inputsForSkillBody,
  slugifyVariableName,
  type InputVariable,
} from "./input-variables"
import { applyStepEdits, EMPTY_STEP_EDITS, excludeStep, restoreStep } from "./step-model"
import type { RecordedStep, TextCapture } from "./types"

function typed(seq: number, text: TextCapture, label = `Field ${seq}`): RecordedStep {
  return { seq, tsMs: seq, kind: "type", element: { name: label }, text }
}

function views(steps: RecordedStep[]) {
  return applyStepEdits(steps)
}

describe("slugifyVariableName", () => {
  it("turns a label into a placeholder name", () => {
    expect(slugifyVariableName("Search term", 0)).toBe("search_term")
    expect(slugifyVariableName("  Invoice #  ", 0)).toBe("invoice")
  })

  it("falls back to a positional name when nothing survives", () => {
    expect(slugifyVariableName("!!!", 2)).toBe("input_3")
    expect(slugifyVariableName("", 0)).toBe("input_1")
  })
})

describe("deriveInputVariables", () => {
  it("names the input after the field, not after what was typed", () => {
    // The label is stable across runs; the value is exactly what varies.
    const derived = deriveInputVariables(
      views([typed(1, { kind: "text", value: "March invoices" }, "Search")])
    )
    expect(derived).toHaveLength(1)
    expect(derived[0].name).toBe("search")
    expect(derived[0].sample).toBe("March invoices")
  })

  it("starts every suggestion unconfirmed", () => {
    const derived = deriveInputVariables(views([typed(1, { kind: "text", value: "x" })]))
    expect(derived[0].confirmed).toBe(false)
  })

  it("marks a secret run sensitive and carries no sample", () => {
    const derived = deriveInputVariables(views([typed(1, { kind: "sensitive" })]))
    expect(derived[0].kind).toBe("sensitive")
    expect(derived[0].sample).toBeUndefined()
  })

  it("ignores a shortcut — a chord is not an input", () => {
    expect(deriveInputVariables(views([typed(1, { kind: "keys", chord: "ctrl+c" })]))).toEqual([])
  })

  it("disambiguates two fields with the same label", () => {
    const derived = deriveInputVariables(
      views([
        typed(1, { kind: "text", value: "a" }, "Date"),
        typed(2, { kind: "text", value: "b" }, "Date"),
      ])
    )
    expect(derived.map((v) => v.name)).toEqual(["date", "date_2"])
  })

  it("skips excluded steps", () => {
    const list = views([typed(1, { kind: "text", value: "a" })])
    list[0].excluded = true
    expect(deriveInputVariables(list)).toEqual([])
  })

  it("truncates a very long sample", () => {
    const derived = deriveInputVariables(
      views([typed(1, { kind: "text", value: "x".repeat(500) })])
    )
    expect(derived[0].sample!.length).toBeLessThanOrEqual(120)
  })
})

describe("decideVariable", () => {
  const captured = [
    typed(1, { kind: "text", value: "March invoices" }, "Search"),
    typed(2, { kind: "text", value: "x" }, "Search"),
  ]
  const derive = (edits: Parameters<typeof decideVariable>[0]) =>
    deriveInputVariables(applyStepEdits(captured, edits))
  const [first] = derive(EMPTY_STEP_EDITS)

  it("confirms, renames and changes the kind, and leaves the others undecided", () => {
    const edits = decideVariable(EMPTY_STEP_EDITS, first, { name: "month", kind: "literal" })
    expect(derive(edits)).toEqual([
      { name: "month", kind: "literal", seq: 1, sample: "March invoices", confirmed: true },
      { name: "search", kind: "variable", seq: 2, sample: "x", confirmed: false },
    ])
  })

  it("is gone with an excluded step and back with a restored one", () => {
    const decided = decideVariable(EMPTY_STEP_EDITS, first, { name: "month" })
    const excluded = excludeStep(decided, 1)
    expect(derive(excluded).map((v) => v.seq)).toEqual([2])
    expect(derive(restoreStep(excluded, 1))[0]).toMatchObject({ name: "month", confirmed: true })
  })

  it("shows no sample once the user says it is a secret", () => {
    const [variable] = derive(decideVariable(EMPTY_STEP_EDITS, first, { kind: "sensitive" }))
    expect(variable.kind).toBe("sensitive")
    expect(variable.sample).toBeUndefined()
  })

  it("does not accept a placeholder without a name", () => {
    const [variable] = derive(decideVariable(EMPTY_STEP_EDITS, first, { name: "  " }))
    expect(variable.confirmed).toBe(false)
    // A fixed value has no placeholder, so it needs no name.
    const [literal] = derive(decideVariable(EMPTY_STEP_EDITS, first, { name: "", kind: "literal" }))
    expect(literal.confirmed).toBe(true)
  })

  it("never suggests a name the user already gave away", () => {
    const [, second] = derive(EMPTY_STEP_EDITS)
    const edits = decideVariable(EMPTY_STEP_EDITS, second, { name: "search" })
    expect(derive(edits).map((v) => v.name)).toEqual(["search_2", "search"])
  })
})

describe("applyVariableMapping", () => {
  const variable = (patch: Partial<InputVariable>): InputVariable[] => [
    { name: "term", kind: "variable", seq: 1, sample: "March", confirmed: true, ...patch },
  ]

  it("replaces everything that was typed, not only the part the sample shows", () => {
    // The sample is cut to 120 characters; the rest must not stay behind it.
    const text = "x".repeat(500)
    expect(applyVariableMapping(text, variable({ sample: text.slice(0, 120) }), 1)).toBe("{{term}}")
  })

  it("leaves a literal untouched", () => {
    expect(applyVariableMapping("File", variable({ kind: "literal" }), 1)).toBe("File")
  })

  it("emits only a placeholder for a secret", () => {
    expect(
      applyVariableMapping("anything", variable({ name: "password", kind: "sensitive" }), 1)
    ).toBe("{{password}}")
  })

  it("ignores an unconfirmed variable, and one typed elsewhere", () => {
    expect(applyVariableMapping("March", variable({ confirmed: false }), 1)).toBe("March")
    expect(applyVariableMapping("March", variable({ seq: 2 }), 1)).toBe("March")
  })
})

describe("inputsForSkillBody", () => {
  it("lists variables and secrets, never literals, and never a sample", () => {
    const variables: InputVariable[] = [
      { name: "term", kind: "variable", seq: 1, sample: "March", confirmed: true },
      { name: "menu", kind: "literal", seq: 2, sample: "File", confirmed: true },
      { name: "password", kind: "sensitive", seq: 3, confirmed: true },
      { name: "pending", kind: "variable", seq: 4, confirmed: false },
    ]
    expect(inputsForSkillBody(variables)).toEqual([
      { name: "term", sensitive: false },
      { name: "password", sensitive: true },
    ])
  })

  it("lists fields that share a name once, as a secret if any of them is", () => {
    const shared = (seq: number, kind: InputVariable["kind"]): InputVariable => ({
      name: "account",
      kind,
      seq,
      confirmed: true,
    })
    expect(inputsForSkillBody([shared(1, "variable"), shared(2, "sensitive")])).toEqual([
      { name: "account", sensitive: true },
    ])
  })
})
