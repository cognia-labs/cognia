import {
  forgetAllRunningWindows,
  forgetRunningWindow,
  isRunning,
  leasedPublications,
  recordRunningWindow,
} from "./leases"

beforeEach(() => forgetAllRunningWindows())

describe("running windows", () => {
  it("names the publications each artifact's open windows run", () => {
    recordRunningWindow("i1", "a1", "p1")
    recordRunningWindow("i2", "a2", "p9")
    expect(leasedPublications("a1")).toEqual(new Set(["p1"]))
    expect(isRunning("i1")).toBe(true)
    // A relaunch on a newer publication replaces the lease.
    recordRunningWindow("i1", "a1", "p2")
    expect(leasedPublications("a1")).toEqual(new Set(["p2"]))
    forgetRunningWindow("i1")
    expect(leasedPublications("a1")).toEqual(new Set())
    expect(isRunning("i1")).toBe(false)
    expect(isRunning("i2")).toBe(true)
  })
})
