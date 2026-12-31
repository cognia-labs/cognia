import { endedWithSidecar } from "./sidecar-exit"

describe("endedWithSidecar", () => {
  it("ends every turn that does not wait for the next process", () => {
    expect(endedWithSidecar({ type: "sidecar_exited" }, "a")).toBe(true)
    const exit = { type: "sidecar_exited", waitingSessionIds: ["a"] }
    expect(endedWithSidecar(exit, "a")).toBe(false)
    expect(endedWithSidecar(exit, "b")).toBe(true)
    expect(endedWithSidecar({ type: "ready" }, "b")).toBe(false)
  })
})
