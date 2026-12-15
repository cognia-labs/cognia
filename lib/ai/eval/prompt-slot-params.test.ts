import {
  PromptSlotVariableMissingError,
  readPromptSlotParameter,
  renderPromptSlotCase,
} from "./prompt-slot-params"

it("renders false and zero as supplied CLI inputs but rejects an absent required binding", () => {
  const slot = readPromptSlotParameter({
    promptSlot: {
      promptId: "threshold",
      versions: ["published"],
      template: "{{active}} at {{limit}}",
      templateDigest: "sha256:example",
      variables: ["active", "limit"].map((name) => ({ name, required: true, maxChars: 12 })),
    },
  })!
  expect(renderPromptSlotCase(slot, { inputVars: { active: false, limit: 0 } })).toBe("false at 0")
  expect(() => renderPromptSlotCase(slot, { inputVars: { active: false } })).toThrow(
    PromptSlotVariableMissingError
  )
})
