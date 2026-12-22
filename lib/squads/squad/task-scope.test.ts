import { addedByRunMetadata, isTaskInRunScope } from "./task-scope"

describe("isTaskInRunScope", () => {
  it("takes the whole board when the run froze no scope", () => {
    expect(isTaskInRunScope({ id: "t1" }, { runId: "r1" })).toBe(true)
  })

  it("takes the frozen tasks and the ones this run added, nothing another run left", () => {
    const run = { runId: "r2", taskScope: ["t2"] }
    expect(isTaskInRunScope({ id: "t2" }, run)).toBe(true)
    expect(isTaskInRunScope({ id: "t3", metadata: addedByRunMetadata("r2") }, run)).toBe(true)
    expect(isTaskInRunScope({ id: "t4", metadata: addedByRunMetadata("r1") }, run)).toBe(false)
    expect(isTaskInRunScope({ id: "t1", metadata: { issueId: "a" } }, run)).toBe(false)
    expect(isTaskInRunScope({ id: "t1" }, { runId: "r2", taskScope: [] })).toBe(false)
  })
})
