/** @jest-environment jsdom */
import type { ExecutionRunInterrupt } from "@cognia/plugin-contract/types/execution/run"

import { renewalOf, standingAcceptance } from "./acceptance-scope"

/** The verdict's own rules; the opinions that move a scope are pinned beside their writer. */
function acceptance(
  id: string,
  createdAt: number,
  over: Partial<ExecutionRunInterrupt> = {},
  decision: Partial<NonNullable<ExecutionRunInterrupt["deliveryDecision"]>> = {}
): ExecutionRunInterrupt {
  return {
    id,
    runId: "root-1",
    type: "delivery_decision",
    status: "approved",
    title: "Accept",
    expiresAt: 100,
    createdAt,
    deliveryDecision: {
      kind: "acceptance",
      subject: { kind: "changeset", id: "cs-1" },
      subjectRevision: "head-1",
      outcome: { outcome: "approve", at: createdAt + 1 },
      ...decision,
    },
    ...over,
  }
}

const QUERY = { subjectKinds: ["changeset"], subjectId: "cs-1", subjectRevision: "head-1" }
const unscoped = async () => undefined

describe("standingAcceptance", () => {
  it("takes the newest question about the subject, whatever order the rows come in", async () => {
    const older = acceptance("dd-1", 1)
    const newer = acceptance("dd-2", 2)
    expect((await standingAcceptance([older, newer], QUERY, unscoped))?.id).toBe("dd-2")
    // An older approval is not brought back by a newer answer that is not one.
    for (const over of [{ status: "pending" as const }, { status: "denied" as const }]) {
      expect(
        await standingAcceptance([older, acceptance("dd-2", 2, over)], QUERY, unscoped)
      ).toBeUndefined()
    }
    // A question withdrawn before anyone answered it decides nothing.
    const withdrawn = acceptance("dd-2", 2, { status: "expired" })
    expect((await standingAcceptance([older, withdrawn], QUERY, unscoped))?.id).toBe("dd-1")
  })

  it("keeps subjects apart and prefers the kinds in the order asked", async () => {
    const publish = acceptance(
      "dd-p",
      1,
      {},
      { subject: { kind: "changeset-publish", id: "cs-1" } }
    )
    const other = acceptance("dd-o", 3, {}, { subject: { kind: "changeset", id: "cs-2" } })
    const rows = [publish, other]
    expect(await standingAcceptance(rows, QUERY, unscoped)).toBeUndefined()
    expect(
      (
        await standingAcceptance(
          rows,
          { ...QUERY, subjectKinds: ["changeset-publish", "changeset"] },
          unscoped
        )
      )?.id
    ).toBe("dd-p")
  })

  it("never completes a delivery on the permission to publish it", async () => {
    const publish = acceptance(
      "dd-p",
      1,
      {},
      { subject: { kind: "changeset-publish", id: "cs-1" } }
    )
    expect(await standingAcceptance([publish], { decisionId: "dd-p" }, unscoped)).toBeUndefined()
    const final = acceptance("dd-f", 2)
    const rows = [publish, final]
    expect(await standingAcceptance(rows, { decisionId: "dd-p" }, unscoped)).toBeUndefined()
    expect((await standingAcceptance(rows, { decisionId: "dd-f" }, unscoped))?.id).toBe("dd-f")
  })

  it("needs the named revision and the current scope", async () => {
    const row = acceptance("dd-1", 1, {}, { scope: { issueId: "i1", revision: 2 } })
    expect(
      await standingAcceptance([row], { ...QUERY, subjectRevision: "head-2" }, unscoped)
    ).toBeUndefined()
    expect(await standingAcceptance([row], QUERY, async () => 3)).toBeUndefined()
    expect((await standingAcceptance([row], QUERY, async () => 2))?.id).toBe("dd-1")
  })

  it("answers a named decision by itself or by what renews it, never by a stranger", async () => {
    const first = acceptance("dd-1", 1)
    const renewed = acceptance("dd-1:scope-1", 2, {}, { scope: { revision: 1, renews: "dd-1" } })
    const again = acceptance(
      "dd-1:scope-2",
      3,
      {},
      { scope: { revision: 2, renews: "dd-1:scope-1" } }
    )
    const named = (rows: ExecutionRunInterrupt[], decisionId: string) =>
      standingAcceptance(rows, { decisionId }, unscoped)
    expect((await named([first], "dd-1"))?.id).toBe("dd-1")
    expect((await named([first, renewed, again], "dd-1"))?.id).toBe("dd-1:scope-2")
    expect(await named([first, acceptance("dd-9", 9)], "dd-1")).toBeUndefined()
    expect(await named([first], "dd-missing")).toBeUndefined()
    // Asked again and withdrawn: the approval it renews stays void.
    const withdrawn = { ...renewed, status: "expired" as const }
    expect(await named([first, withdrawn], "dd-1")).toBeUndefined()
  })
})

describe("renewalOf", () => {
  it("finds the newest question in the line, whatever became of it", () => {
    const first = acceptance("dd-1", 1)
    const second = acceptance("s-1", 2, {}, { scope: { revision: 1, renews: "dd-1" } })
    const third = acceptance(
      "s-2",
      3,
      { status: "expired" },
      { scope: { revision: 2, renews: "s-1" } }
    )
    expect(renewalOf(first, [first, acceptance("dd-9", 9)])).toBeUndefined()
    expect(renewalOf(first, [first, second, third])?.id).toBe("s-2")
    expect(renewalOf(second, [first, second, third])?.id).toBe("s-2")
    expect(renewalOf(third, [first, second, third])).toBeUndefined()
  })
})
