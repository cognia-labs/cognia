import { SYSTEM_WAKEUP_ACTOR, wakeupTrailActor } from "./actor"

it("names the rule on the trail, never a person", () => {
  expect(wakeupTrailActor("wk1")).toEqual({ kind: "agent", id: "wk1", label: "issue-wakeup" })
  expect(SYSTEM_WAKEUP_ACTOR.kind).not.toBe("human")
})
