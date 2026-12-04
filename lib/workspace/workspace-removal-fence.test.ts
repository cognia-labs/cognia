import {
  assertWorkspaceNotBeingRemoved,
  fenceWorkspaceForRemoval,
  isWorkspaceBeingRemoved,
  WorkspaceRemovalInProgressError,
} from "./workspace-removal-fence"

describe("workspace removal fence", () => {
  it("holds a workspace until released, once", () => {
    const release = fenceWorkspaceForRemoval("p1")
    expect(isWorkspaceBeingRemoved("p1")).toBe(true)
    expect(isWorkspaceBeingRemoved("p2")).toBe(false)
    expect(() => assertWorkspaceNotBeingRemoved("p1")).toThrow(WorkspaceRemovalInProgressError)
    expect(() => assertWorkspaceNotBeingRemoved("p2")).not.toThrow()
    release()
    expect(isWorkspaceBeingRemoved("p1")).toBe(false)
    expect(() => assertWorkspaceNotBeingRemoved("p1")).not.toThrow()
  })

  it("refuses a second removal of the same workspace while the first runs", () => {
    const release = fenceWorkspaceForRemoval("p1")
    try {
      expect(() => fenceWorkspaceForRemoval("p1")).toThrow(WorkspaceRemovalInProgressError)
    } finally {
      release()
    }
    // A stale release from the first holder does not drop a later fence.
    const again = fenceWorkspaceForRemoval("p1")
    release()
    expect(isWorkspaceBeingRemoved("p1")).toBe(true)
    again()
  })

  it("ignores a missing workspace id", () => {
    expect(isWorkspaceBeingRemoved(undefined)).toBe(false)
    expect(() => assertWorkspaceNotBeingRemoved(null)).not.toThrow()
  })
})
