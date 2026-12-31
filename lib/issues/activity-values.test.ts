import { activityValues } from "./activity-values"

const t = (key: string) => `T:${key}`

describe("activityValues", () => {
  it.each(["external_departed", "external_returned"])(
    "renders %s with only its cached source label",
    (kind) => {
      expect(activityValues({ kind, provider: "github", label: "o/r#1" }, t)).toMatchObject({
        provider: "github",
        label: "o/r#1",
      })
    }
  )
  it("localizes a status transition through the status catalogue", () => {
    expect(activityValues({ kind: "status_changed", from: "todo", to: "done" }, t)).toEqual({
      from: "T:status.todo",
      to: "T:status.done",
    })
  })

  it("localizes a priority transition through the priority catalogue", () => {
    expect(activityValues({ kind: "priority_changed", from: "low", to: "high" }, t)).toEqual({
      from: "T:priority.low",
      to: "T:priority.high",
    })
  })

  it("passes other strings through verbatim", () => {
    expect(activityValues({ kind: "title_changed", from: "Old", to: "New" }, t)).toEqual({
      from: "Old",
      to: "New",
    })
  })

  it("prefers an actor's own label and falls back to its kind", () => {
    expect(
      activityValues(
        { kind: "reassigned", from: { kind: "agent" }, to: { kind: "human", label: "Ada" } },
        t
      )
    ).toEqual({ from: "T:actor.agent", to: "Ada" })
  })

  it("resolves an absent half to an empty string, never undefined", () => {
    // ICU prints the literal placeholder for a missing argument, so a
    // `created` event would otherwise render "{to}" to the user.
    expect(activityValues({ kind: "created" }, t)).toEqual({ from: "", to: "" })
  })

  it("names what a wakeup fire became", () => {
    expect(activityValues({ kind: "wakeup_fired", delivery: "joined" }, t)).toMatchObject({
      delivery: t("activityWakeupDelivery.joined"),
    })
  })

  it("says a wakeup fired because its deadline passed", () => {
    expect(
      activityValues({ kind: "wakeup_fired", delivery: "run", timedOut: true }, t)
    ).toMatchObject({
      delivery: `${t("activityWakeupDelivery.timedOut")} · ${t("activityWakeupDelivery.run")}`,
    })
  })

  it("always resolves both slots a completion override selects on", () => {
    expect(
      activityValues({ kind: "completion_overridden", reason: "  Shipped by hand " }, t)
    ).toMatchObject({ hasReason: "yes", reason: "Shipped by hand" })
    expect(activityValues({ kind: "completion_overridden" }, t)).toMatchObject({
      hasReason: "no",
      reason: "",
    })
    // Other kinds never grow the slots.
    expect(activityValues({ kind: "run_cancelled", reason: "x" }, t)).not.toHaveProperty("reason")
  })

  it("resolves the slots a verdict selects on, whatever the row holds", () => {
    expect(
      activityValues({ kind: "result_judged", outcome: "ended", reason: "Wrong totals" }, t)
    ).toMatchObject({ outcome: "ended", reason: "Wrong totals" })
    expect(
      activityValues({ kind: "result_judged", outcome: "rework", reason: "Add sources" }, t)
    ).toMatchObject({ outcome: "rework", reason: "Add sources" })
    expect(activityValues({ kind: "result_judged", outcome: "accepted" }, t)).toMatchObject({
      outcome: "accepted",
      reason: "",
    })
  })

  it("survives an event whose payload is missing entirely", () => {
    // These rows cross the companion wire now, so a host on an older shape
    // can hand a phone an event this code does not recognise. A timeline is
    // not worth taking the whole detail sheet down for.
    expect(activityValues(undefined, t)).toEqual({ from: "", to: "" })
    expect(activityValues(null, t)).toEqual({ from: "", to: "" })
  })
})
