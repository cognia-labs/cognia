import type { Delivery, DeliveryEvent } from "../records"
import {
  endReasonText,
  eventText,
  isMarkedOnCard,
  latestDelivery,
  mergeableChangesetOf,
  pendingDecisionOf,
  stageText,
  statusVariant,
  textOf,
  timeline,
  waitText,
  type Translate,
} from "./model"

/** Marks a translated key `<key>` with its params; `missing.*` and `*unknown*` keys have none. */
const t: Translate = (key, params) =>
  key.startsWith("missing") || key.includes("unknown")
    ? key
    : `<${key}>${params ? JSON.stringify(params) : ""}`

function delivery(over: Partial<Delivery> = {}): Delivery {
  return {
    id: "d:issue-1:1",
    issueId: "issue-1",
    issueIdentifier: "MERC-12",
    issueTitle: "Add retries",
    projectId: "ws-1",
    cycle: 1,
    template: "coding",
    templateRevision: 1,
    profile: "pr-reviewed",
    installationId: "install-1",
    rootId: "root-1",
    branch: "cognia/delivery/merc-12-1",
    stage: "plan",
    status: "active",
    attempt: 0,
    reworks: 0,
    captures: 0,
    asked: {},
    notes: [],
    createdAt: 1,
    updatedAt: 1,
    ...over,
  }
}

function event(over: Partial<DeliveryEvent>): DeliveryEvent {
  return { id: "e", deliveryId: "d", at: 1, stage: "plan", kind: "started", ...over }
}

describe("delivery display model", () => {
  it("takes the first translated key, else the fallback", () => {
    expect(textOf(t, ["missing.a", "found.b"], "x")).toBe("<found.b>")
    expect(textOf(t, ["missing.a"], "fallback")).toBe("fallback")
  })

  it("picks an issue's newest cycle", () => {
    expect(latestDelivery(undefined)).toBeUndefined()
    expect(latestDelivery([delivery({ cycle: 2, id: "b" }), delivery({ cycle: 1 })])?.id).toBe("b")
  })

  it("names the decision and the merge a person owes, only while the delivery goes on", () => {
    const waiting = delivery({
      status: "waiting",
      wait: { kind: "decision", decisionKind: "plan", requestKey: "d:plan:1", since: 1 },
    })
    expect(pendingDecisionOf(waiting)).toEqual({ requestKey: "d:plan:1", kind: "plan" })
    expect(pendingDecisionOf({ ...waiting, status: "stopped" })).toBeNull()
    const merge = delivery({
      status: "waiting",
      wait: { kind: "merge", changesetId: "cs-1", since: 1 },
    })
    expect(mergeableChangesetOf(merge)).toBe("cs-1")
    expect(mergeableChangesetOf(waiting)).toBeNull()
  })

  it("marks running and failed deliveries on cards, not finished ones", () => {
    expect(isMarkedOnCard(delivery())).toBe(true)
    expect(isMarkedOnCard(delivery({ status: "failed" }))).toBe(true)
    expect(isMarkedOnCard(delivery({ status: "completed" }))).toBe(false)
  })

  it("shows a delivery waiting on a person as loudly as a running one", () => {
    expect(statusVariant(delivery())).toBe("default")
    expect(
      statusVariant(
        delivery({
          status: "waiting",
          wait: { kind: "decision", decisionKind: "plan", requestKey: "k", since: 1 },
        })
      )
    ).toBe("default")
    expect(
      statusVariant(
        delivery({ status: "waiting", wait: { kind: "run", issueRunId: "r", since: 1 } })
      )
    ).toBe("secondary")
    expect(statusVariant(delivery({ status: "failed" }))).toBe("destructive")
    expect(statusVariant(delivery({ status: "completed" }))).toBe("outline")
  })

  it("counts the stages a person sees from one", () => {
    expect(stageText(t, delivery({ stage: "plan" }))).toBe(
      '<ui.stageOf>{"stage":"<stage.plan>","index":2,"total":7}'
    )
  })

  it("says what a delivery waits on", () => {
    expect(waitText(t, undefined)).toBeNull()
    expect(
      waitText(t, { kind: "decision", decisionKind: "acceptance", requestKey: "k", since: 1 })
    ).toBe('<ui.wait.decision>{"decision":"<ui.decision.acceptance>"}')
    expect(waitText(t, { kind: "control", reason: "paused", since: 1 })).toBe(
      "<ui.wait.control.paused>"
    )
    expect(waitText(t, { kind: "publish-retry", reason: "held", since: 1 })).toBe(
      "<ui.wait.publish.held>"
    )
    expect(waitText(t, { kind: "merge", changesetId: "c", since: 1 })).toBe("<ui.wait.merge>")
  })

  it("words an end reason from the plugin's own codes, else shows the code", () => {
    expect(endReasonText(t, "plan-rejected")).toBe("<ui.end.plan-rejected>")
    const problemsOnly: Translate = (key) => (key.startsWith("problem.") ? `<${key}>` : key)
    expect(endReasonText(problemsOnly, "no-changes")).toBe("<problem.no-changes>")
    expect(endReasonText(t, "unknown-code")).toBe("unknown-code")
  })

  it("words timeline facts, and never drops one it does not know", () => {
    expect(
      eventText(t, event({ kind: "decided", detail: { kind: "plan", outcome: "revise" } }))
    ).toBe('<ui.event.decided>{"decision":"<ui.decision.plan>","outcome":"<ui.outcome.revise>"}')
    expect(eventText(t, event({ kind: "problem", detail: { code: "no-changes" } }))).toBe(
      '<ui.event.problem>{"reason":"<problem.no-changes>"}'
    )
    expect(eventText(t, event({ kind: "published", detail: { number: 12 } }))).toBe(
      '<ui.event.published>{"number":"12"}'
    )
    expect(eventText(t, event({ kind: "planned" }))).toBe("<ui.event.planned>")
    expect(eventText(t, event({ kind: "unknown-fact" }))).toBe("unknown-fact")
  })

  it("puts the newest fact first", () => {
    expect(
      timeline([
        event({ id: "a", at: 1 }),
        event({ id: "b", at: 3 }),
        event({ id: "c", at: 2 }),
      ]).map((entry) => entry.id)
    ).toEqual(["b", "c", "a"])
  })
})
