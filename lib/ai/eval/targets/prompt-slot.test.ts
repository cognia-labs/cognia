import type { EvalCase } from "@cognia/plugin-contract/types/eval/eval"
import type { PromptSlotTargetSpec } from "@cognia/eval-core/domain/run-config"
import {
  createPromptSlotTarget,
  promptSlotTargetDeps,
  missingPromptVariables,
  promptVariableText,
  PromptSlotVariableMissingError,
  readPromptSlotParameter,
  renderPromptSlotCase,
} from "./prompt-slot"

const SPEC: PromptSlotTargetSpec = {
  kind: "prompt-slot",
  label: "Plan mode · Editor text",
  promptId: "agent.plan-mode",
  versions: ["draft"],
  template: "Plan for {{goal}}. Budget: {{budget}}. {{note}}",
  templateDigest: "sha256:abc",
  variables: [
    { name: "goal", required: true, maxChars: 8 },
    { name: "budget", required: true, maxChars: 100 },
    { name: "note", required: false, maxChars: 100 },
  ],
  providerId: "openai",
  model: "fixture",
}

const baseCase: EvalCase = {
  id: "case-1",
  datasetId: "dataset-1",
  input: "Make the plan",
  capability: "planning",
  source: "handwritten",
  createdAt: 1,
  updatedAt: 1,
}

describe("prompt slot variables", () => {
  it("prints strings as written, scalars as text, structures as JSON, and null as no value", () => {
    expect(promptVariableText("as is")).toBe("as is")
    expect(promptVariableText("")).toBe("")
    expect(promptVariableText(3)).toBe("3")
    expect(promptVariableText(false)).toBe("false")
    expect(promptVariableText({ a: [1] })).toBe('{"a":[1]}')
    expect(promptVariableText(null)).toBeUndefined()
    expect(promptVariableText(undefined)).toBeUndefined()
  })

  it("names the required variables a case has no value for, in declaration order", () => {
    expect(missingPromptVariables(SPEC.variables, { inputVars: { note: "x" } })).toEqual([
      "goal",
      "budget",
    ])
    expect(missingPromptVariables(SPEC.variables, { inputVars: { goal: "a", budget: 0 } })).toEqual(
      []
    )
  })

  it("renders through the kernel template: clipped to maxChars, optional ones empty", () => {
    expect(
      renderPromptSlotCase(SPEC, { inputVars: { goal: "launch the rocket", budget: 12 } })
    ).toBe("Plan for launch t. Budget: 12. ")
  })

  it("refuses a case missing a required variable instead of rendering it empty", () => {
    expect(() => renderPromptSlotCase(SPEC, { inputVars: { goal: "x" } })).toThrow(
      PromptSlotVariableMissingError
    )
    try {
      renderPromptSlotCase(SPEC, {})
    } catch (error) {
      expect((error as PromptSlotVariableMissingError).names).toEqual(["goal", "budget"])
    }
  })
})

describe("the variant parameter an Eval Lab project carries", () => {
  const slot = {
    promptId: SPEC.promptId,
    versions: SPEC.versions,
    template: SPEC.template,
    templateDigest: SPEC.templateDigest,
    variables: SPEC.variables,
  }

  it("is absent when the variant carries no slot version", () => {
    expect(readPromptSlotParameter(undefined)).toBeUndefined()
    expect(readPromptSlotParameter({ temperature: 0 })).toBeUndefined()
  })

  it("reads a well-formed version and drops unknown fields", () => {
    expect(
      readPromptSlotParameter({
        promptSlot: {
          ...slot,
          variables: [{ name: "goal", required: true, maxChars: 8, extra: 1 }],
        },
      })
    ).toEqual({ ...slot, variables: [{ name: "goal", required: true, maxChars: 8 }] })
  })

  it.each([
    ["not an object", "x"],
    ["no template", { ...slot, template: undefined }],
    ["no digest", { ...slot, templateDigest: "" }],
    ["an unknown version", { ...slot, versions: ["latest"] }],
    ["no version", { ...slot, versions: [] }],
    ["a malformed variable", { ...slot, variables: [{ name: "goal", required: "yes" }] }],
  ])("throws on %s rather than running the variant without its template", (_label, value) => {
    expect(() => readPromptSlotParameter({ promptSlot: value })).toThrow(/malformed prompt slot/)
  })
})

describe("prompt slot target", () => {
  it("connects browser prompt slots to the protected attachment resolver", () => {
    expect(promptSlotTargetDeps(null).model?.resolveAsset).toEqual(expect.any(Function))
  })
  function target(generateText: jest.Mock, isLocal = false) {
    return createPromptSlotTarget(SPEC, {
      settings: { defaultProvider: "openai", providerSettings: {}, customProviders: [] },
      isLocal: () => isLocal,
      model: {
        createSnapshot: (() => ({})) as never,
        resolveProvider: (() => ({
          kind: "resolved",
          providerId: "openai",
          protocol: "openai",
          model: "fixture",
        })) as never,
        createModel: (() => ({})) as never,
        generateText: generateText as never,
        now: () => 1,
      },
    })
  }

  it("sends each case's rendered template as the system prompt and the case input as the user turn", async () => {
    const generateText = jest.fn(async (_request: unknown) => ({
      text: "plan",
      finishReason: "stop",
      usage: { inputTokens: 5, outputTokens: 1 },
    }))
    const sample = await target(generateText).run({
      ...baseCase,
      inputVars: { goal: "ship", budget: "5" },
    })
    expect(sample.output).toBe("plan")
    const request = generateText.mock.calls[0][0] as {
      system: string
      messages: Array<{ role: string; content: unknown }>
    }
    expect(request.system).toBe("Plan for ship. Budget: 5. ")
    expect(request.messages).toEqual([{ role: "user", content: "Make the plan" }])
  })

  it("fails a case missing a required variable before any model call", async () => {
    const generateText = jest.fn()
    await expect(target(generateText).run({ ...baseCase, inputVars: {} })).rejects.toThrow(
      PromptSlotVariableMissingError
    )
    expect(generateText).not.toHaveBeenCalled()
  })
})
