import { workflowPushTapHref, workflowPushTopic } from "./workflow-push-tap"

const run = { runId: "run 1", workflowId: "wf&1" }

describe("workflowPushTapHref", () => {
  it("opens the workflow page on the request that is waiting", () => {
    expect(workflowPushTapHref({ ...run, approvalId: "apr/1" })).toBe("/workflows?approval=apr%2F1")
    expect(workflowPushTapHref({ ...run, requestId: "hir_1" })).toBe("/workflows?form=hir_1")
  })

  it("opens the run for one that ended, and for a step a device runs", () => {
    const href = "/workflows/run?id=wf%261&runId=run%201"
    expect(workflowPushTapHref({ ...run, status: "failed" })).toBe(href)
    expect(workflowPushTapHref({ ...run, requestId: "s1", targetDeviceId: "dev-1" })).toBe(href)
  })

  it("leaves every other push alone, and never follows a link it carries", () => {
    expect(workflowPushTapHref(undefined)).toBeNull()
    expect(workflowPushTapHref({ sessionId: "s", requestId: "r" })).toBeNull()
    expect(workflowPushTapHref({ runId: "r", interruptId: "i", href: "/bots" })).toBeNull()
    expect(workflowPushTapHref({ ...run, href: "/settings" })).toBeNull()
    expect(workflowPushTapHref({ ...run, approvalId: 7 })).toBeNull()
    expect(workflowPushTapHref({ workflowId: "wf", approvalId: "a" })).toBeNull()
    expect(workflowPushTapHref({ ...run, approvalId: "a", href: "/evil" })).toBe(
      "/workflows?approval=a"
    )
  })
})

it("workflowPushTopic files a workflow push, and no other", () => {
  expect(workflowPushTopic({ ...run, requestId: "hir_1" })).toEqual({
    source: "workflow",
    href: "/workflows?form=hir_1",
  })
  expect(workflowPushTopic({ sessionId: "s" })).toBeNull()
})
