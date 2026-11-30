import { CODING_TEMPLATE, isDeliveryStage, stageDef, stageIndex } from "./template"

it("covers the plan's main chain P02–P08 in order", () => {
  expect(CODING_TEMPLATE.stages.map((stage) => [stage.id, stage.step])).toEqual([
    ["readiness", "P02"],
    ["plan", "P03"],
    ["dispatch", "P04"],
    ["execute", "P05"],
    ["verify", "P06"],
    ["publish", "P07"],
    ["accept", "P08"],
    ["complete", "P08"],
  ])
})

it("links each stage to the next and sends rework back to the engine", () => {
  for (const [index, stage] of CODING_TEMPLATE.stages.entries()) {
    expect(stage.next).toBe(CODING_TEMPLATE.stages[index + 1]?.id ?? null)
  }
  expect(stageDef("verify").rework).toBe("execute")
  expect(stageDef("accept").rework).toBe("execute")
  expect(stageDef("accept").decisions).toEqual(["acceptance"])
})

it("numbers the stages a person sees on the marker", () => {
  expect(stageIndex("readiness")).toEqual({ index: 1, total: 7 })
  expect(stageIndex("accept")).toEqual({ index: 7, total: 7 })
  expect(stageIndex("complete")).toEqual({ index: 7, total: 7 })
})

it("recognises only its own stages", () => {
  expect(isDeliveryStage("verify")).toBe(true)
  expect(isDeliveryStage("released")).toBe(false)
  expect(() => stageDef("released" as never)).toThrow(/Unknown delivery stage/)
})
