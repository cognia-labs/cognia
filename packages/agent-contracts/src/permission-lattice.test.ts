import {
  PERMISSION_MODES,
  PERMISSION_MODE_RANK,
  clampPermissionModeTo,
  escalatesPermissionMode,
  exceedsPermissionMode,
  isPermissionMode,
  meetPermissionMode,
  type PermissionMode,
} from "./permission-lattice"

describe("permission lattice", () => {
  it("orders the modes by authority, least first", () => {
    expect(PERMISSION_MODES).toEqual([
      "plan",
      "dontAsk",
      "default",
      "acceptEdits",
      "auto",
      "bypassPermissions",
    ])
    expect(PERMISSION_MODES.map((mode) => PERMISSION_MODE_RANK[mode])).toEqual([0, 1, 2, 3, 4, 5])
    expect(Object.isFrozen(PERMISSION_MODE_RANK)).toBe(true)
  })

  it("recognises exactly the six modes", () => {
    for (const mode of PERMISSION_MODES) expect(isPermissionMode(mode)).toBe(true)
    for (const value of ["", "Default", "toString", "constructor", 3, null, undefined]) {
      expect(isPermissionMode(value)).toBe(false)
    }
  })

  // The full table: the meet is commutative, idempotent, never above either
  // side, and `undefined` (no limit) is its identity.
  it.each(PERMISSION_MODES.flatMap((a) => PERMISSION_MODES.map((b) => [a, b] as const)))(
    "meets %s and %s at the lower of the two",
    (a, b) => {
      const meet = meetPermissionMode<PermissionMode>(a, b)
      expect(meet).toBe(PERMISSION_MODE_RANK[a] <= PERMISSION_MODE_RANK[b] ? a : b)
      expect(meetPermissionMode<PermissionMode>(b, a)).toBe(meet)
      expect(PERMISSION_MODE_RANK[meet]).toBeLessThanOrEqual(
        Math.min(PERMISSION_MODE_RANK[a], PERMISSION_MODE_RANK[b])
      )
      expect(exceedsPermissionMode(a, b)).toBe(PERMISSION_MODE_RANK[b] > PERMISSION_MODE_RANK[a])
    }
  )

  it("keeps a dontAsk ceiling from reopening edits or asks", () => {
    expect(meetPermissionMode("dontAsk", "acceptEdits")).toBe("dontAsk")
    expect(meetPermissionMode("dontAsk", "default")).toBe("dontAsk")
    expect(meetPermissionMode("plan", "dontAsk")).toBe("plan")
    expect(meetPermissionMode(undefined, "auto")).toBe("auto")
    expect(meetPermissionMode("auto", undefined)).toBe("auto")
    expect(meetPermissionMode(undefined, undefined)).toBeUndefined()
  })

  it("treats only switches above default and above the current mode as escalations", () => {
    expect(escalatesPermissionMode(undefined, "acceptEdits")).toBe(true)
    expect(escalatesPermissionMode("default", "bypassPermissions")).toBe(true)
    expect(escalatesPermissionMode("acceptEdits", "auto")).toBe(true)
    expect(escalatesPermissionMode("plan", "dontAsk")).toBe(false)
    expect(escalatesPermissionMode("plan", "default")).toBe(false)
    expect(escalatesPermissionMode("default", "dontAsk")).toBe(false)
    expect(escalatesPermissionMode("bypassPermissions", "acceptEdits")).toBe(false)
    expect(escalatesPermissionMode("auto", "auto")).toBe(false)
  })

  it("clamps a request to the highest supported mode at or below it", () => {
    const codex = ["default", "acceptEdits", "bypassPermissions", "plan"] as const
    expect(clampPermissionModeTo("auto", codex)).toBe("acceptEdits")
    expect(clampPermissionModeTo("dontAsk", codex)).toBe("plan")
    expect(clampPermissionModeTo("bypassPermissions", codex)).toBe("bypassPermissions")
    expect(clampPermissionModeTo("plan", ["default"])).toBeUndefined()
  })
})
