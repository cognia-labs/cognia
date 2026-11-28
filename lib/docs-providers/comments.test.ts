import {
  buildGoogleMutationReceipt,
  findAnchorMatchInSnapshot,
  normalizeGoogleCommentUpdateState,
} from "./comments"

describe("normalizeGoogleCommentUpdateState", () => {
  it("accepts documented Google CommentUpdateState enum values and drops unknown ones", () => {
    expect(normalizeGoogleCommentUpdateState("NO_UPDATES_REQUESTED")).toBe("NO_UPDATES_REQUESTED")
    expect(normalizeGoogleCommentUpdateState("ALL_SAVED")).toBe("ALL_SAVED")
    expect(normalizeGoogleCommentUpdateState("ALL_FAILED_UNKNOWN_REASON")).toBe(
      "ALL_FAILED_UNKNOWN_REASON"
    )
    expect(normalizeGoogleCommentUpdateState("UNKNOWN")).toBeUndefined()
    expect(normalizeGoogleCommentUpdateState(null)).toBeUndefined()
  })
})

describe("buildGoogleMutationReceipt", () => {
  it("reports separate body and comment outcomes on partial success", () => {
    const receipt = buildGoogleMutationReceipt({
      operation: "suggest-edit",
      bodyRequested: true,
      commentRequested: true,
      commentUpdateState: "ALL_FAILED_UNKNOWN_REASON",
      documentRevision: "rev-9",
    })
    expect(receipt).toMatchObject({
      operation: "suggest-edit",
      documentRevision: "rev-9",
      bodyStatus: "applied",
      commentStatus: "failed",
      commentUpdateState: "ALL_FAILED_UNKNOWN_REASON",
      partialSuccess: true,
    })
    expect(receipt.warning).toContain("ALL_FAILED_UNKNOWN_REASON")
  })

  it("reports comment failure without partialSuccess when no body edit was requested", () => {
    const receipt = buildGoogleMutationReceipt({
      operation: "reply",
      bodyRequested: false,
      commentRequested: true,
      commentId: "c1",
      commentUpdateState: "ALL_FAILED_UNKNOWN_REASON",
    })
    expect(receipt).toMatchObject({
      commentId: "c1",
      bodyStatus: "not-requested",
      commentStatus: "failed",
      partialSuccess: false,
    })
    expect(receipt.warning).toBeDefined()
  })

  it("marks both sides applied when Google confirms ALL_SAVED", () => {
    const receipt = buildGoogleMutationReceipt({
      operation: "suggest-edit",
      bodyRequested: true,
      commentRequested: true,
      commentUpdateState: "ALL_SAVED",
    })
    expect(receipt).toEqual({
      operation: "suggest-edit",
      bodyStatus: "applied",
      commentStatus: "applied",
      commentUpdateState: "ALL_SAVED",
      partialSuccess: false,
    })
  })
})

describe("findAnchorMatchInSnapshot", () => {
  it("locates a quoted excerpt case-insensitively with line number", () => {
    const body = "Line one\nThe quarterly budget needs revision before Friday.\nLine three"
    const match = findAnchorMatchInSnapshot(
      { kind: "text-range", precision: "exact", state: "active", quote: "QUARTERLY BUDGET" },
      body,
      "markdown"
    )
    expect(match).toMatchObject({
      found: true,
      strategy: "quote",
      matchText: "quarterly budget",
      lineNumber: 2,
    })
    expect(match.excerpt).toContain("quarterly budget")
  })

  it("locates a spreadsheet worksheet section when quote text is absent", () => {
    const csv = "## Summary\nA,B\n1,2\n\n## Q4 Plan\nItem,Cost\nCloud,100"
    const match = findAnchorMatchInSnapshot(
      {
        kind: "cell-range",
        precision: "exact",
        state: "active",
        sheetTitle: "Q4 Plan",
        a1Range: "B2",
      },
      csv,
      "csv"
    )
    expect(match).toMatchObject({
      found: true,
      strategy: "cell-sheet",
      matchText: "Q4 Plan!B2",
      lineNumber: 5,
    })
  })

  it("returns not found when snapshot is empty or anchor cannot be located", () => {
    expect(
      findAnchorMatchInSnapshot(
        { kind: "block", precision: "exact", state: "deleted", quote: "gone text" },
        "Different content",
        "text"
      )
    ).toEqual({ found: false, strategy: "none" })
  })
})
