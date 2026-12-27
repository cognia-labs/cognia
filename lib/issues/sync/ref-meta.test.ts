import {
  isObservedField,
  observedMeta,
  observedRemote,
  PENDING_INBOUND_META,
  pendingInboundOf,
  withPendingInbound,
  type PendingInbound,
} from "./ref-meta"

const held: PendingInbound = {
  field: "status",
  value: "done",
  reason: "acceptance-required",
  since: 5,
}

describe("observed remote values", () => {
  it("tells nobody apart from never seen", () => {
    const meta = observedMeta({ assignee: null, cycle: "o/r/milestone/1" })
    expect(observedRemote({ meta }, "assignee")).toBeNull()
    expect(observedRemote({ meta }, "cycle")).toBe("o/r/milestone/1")
    expect(observedRemote({ meta: observedMeta({ assignee: "bob" }) }, "cycle")).toBeUndefined()
    expect(observedRemote(undefined, "assignee")).toBeUndefined()
  })

  it("covers only the fields that can hold local-only values", () => {
    expect(isObservedField("assignee")).toBe(true)
    expect(isObservedField("title")).toBe(false)
  })
})

describe("pending remote changes", () => {
  it("round-trips beside other entries, and an empty list leaves no key", () => {
    const meta = withPendingInbound({ binding: "b" }, [held])
    expect(meta.binding).toBe("b")
    expect(pendingInboundOf({ meta })).toEqual([held])
    expect(withPendingInbound(meta, [])).toEqual({ binding: "b" })
  })

  it("reads damaged or foreign data as nothing held", () => {
    for (const raw of ["{", "{}", '[null,{"field":"colour","reason":"x","since":1}]', 3]) {
      expect(pendingInboundOf({ meta: { [PENDING_INBOUND_META]: raw } })).toEqual([])
    }
  })
})
