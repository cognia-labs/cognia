import { lookupSnapshotModel } from "./models-dev-snapshot-lookup"

it("keeps legacy native DeepSeek aliases separate from gateway models", () => {
  expect(lookupSnapshotModel("deepseek", "deepseek-reasoner")).toEqual({ r: true, i: ["text"] })
  expect(lookupSnapshotModel("deepseek", "deepseek-chat")).toEqual({ r: false, i: ["text"] })
  expect(lookupSnapshotModel("nano-gpt", "deepseek-reasoner")?.r).toBe(false)
  expect(lookupSnapshotModel("nano-gpt", "deepseek-chat")?.i).toContain("pdf")
})
