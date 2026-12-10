import { retiredNodeKind, retiredNodeKinds } from "./retired-kinds"

describe("retiredNodeKind", () => {
  it("reports a retired kind with the version that removed it", () => {
    expect(retiredNodeKind("action.github.runIssueLoop")).toEqual({
      removedIn: "0.2.0",
      hasCompatPlugin: true,
    })
  })

  it("returns undefined for a kind that still ships", () => {
    expect(retiredNodeKind("action.http.request")).toBeUndefined()
  })

  it("returns undefined for an unrecognised kind rather than throwing", () => {
    expect(retiredNodeKind("action.someones.plugin.node")).toBeUndefined()
  })

  it("does not resolve inherited Object properties as retired kinds", () => {
    // `RETIRED` is a plain object literal, so a bare `RETIRED[kind]` lookup
    // would answer truthy for "constructor" / "toString" and mark an
    // arbitrary node retired.
    expect(retiredNodeKind("constructor")).toBeUndefined()
    expect(retiredNodeKind("toString")).toBeUndefined()
    expect(retiredNodeKind("__proto__")).toBeUndefined()
  })

  it("lists every retired kind including github-delivery, retrieval, and council/ensemble", () => {
    const kinds = retiredNodeKinds()
    expect(kinds).toHaveLength(19)
    expect(kinds.filter((k) => k.startsWith("action.github."))).toHaveLength(13)
    expect(kinds).toContain("trigger.github.webhook")
  })

  it("points the three retired retrieval nodes at retrieval.search", () => {
    for (const kind of ["knowledge.retrieve", "action.twin.rag", "action.memory.recall"])
      expect(retiredNodeKind(kind)).toEqual({ removedIn: "1.0.0", replacedBy: "retrieval.search" })
  })

  it("retires ai.council with ai.prompt replacement and ai.ensemble without a compatibility plugin", () => {
    expect(retiredNodeKind("ai.council")).toEqual({
      removedIn: "1.0.0",
      replacedBy: "ai.prompt",
    })
    expect(retiredNodeKind("ai.ensemble")).toEqual({
      removedIn: "1.0.0",
    })
  })

  it("exposes a frozen record so a caller cannot register a retirement at runtime", () => {
    const before = retiredNodeKinds().length
    expect(() => {
      ;(retiredNodeKind("action.github.openPr") as { removedIn: string }).removedIn = "9.9.9"
    }).toThrow()
    expect(retiredNodeKinds()).toHaveLength(before)
    expect(retiredNodeKind("action.github.openPr")?.removedIn).toBe("0.2.0")
  })
})
