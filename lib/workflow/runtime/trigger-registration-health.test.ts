import {
  fileWatchStatusOf,
  getWorkflowTriggerHealth,
  offerTriggerListenerRetry,
  recordTriggerListener,
  retryTriggerListener,
  triggerRegistrationOf,
  recordFileWatchStatus,
  recordTriggerRegistration,
  recordMirrorPersistFailure,
  subscribeWorkflowTriggerHealth,
  resetWorkflowTriggerHealthForTest,
  REPORTED_MIRROR_RUNS_CAP,
} from "./trigger-registration-health"

beforeEach(resetWorkflowTriggerHealthForTest)

it("retains the latest outcome per workflow-scoped trigger and notifies subscribers", () => {
  const listener = jest.fn()
  const stop = subscribeWorkflowTriggerHealth(listener)
  recordTriggerRegistration({ workflowId: "a", triggerId: "t", status: "failed", error: "offline" })
  recordTriggerRegistration({ workflowId: "b", triggerId: "t", status: "registered" })
  recordTriggerRegistration({ workflowId: "a", triggerId: "t", status: "registered" })
  expect(getWorkflowTriggerHealth().registrations).toEqual([
    expect.objectContaining({ workflowId: "a", status: "registered" }),
    expect.objectContaining({ workflowId: "b", status: "registered" }),
  ])
  expect(getWorkflowTriggerHealth().registrations[0].error).toBeUndefined()
  expect(listener).toHaveBeenCalledTimes(3)
  stop()
  recordMirrorPersistFailure("run", "a", new Error("disk full"))
  expect(listener).toHaveBeenCalledTimes(3)
  expect(getWorkflowTriggerHealth().lastMirrorPersistFailure).toMatchObject({
    runId: "run",
    workflowId: "a",
    error: "disk full",
  })
})

it("keeps one trigger's outcome the same object until the next attempt", () => {
  expect(triggerRegistrationOf("a", "t")).toBeUndefined()
  recordTriggerRegistration({ workflowId: "a", triggerId: "t", status: "registered" })
  const registered = triggerRegistrationOf("a", "t")
  recordTriggerRegistration({ workflowId: "b", triggerId: "t", status: "failed", error: "no" })
  expect(triggerRegistrationOf("a", "t")).toBe(registered)
  recordTriggerRegistration({ workflowId: "a", triggerId: "t", status: "registered" })
  expect(triggerRegistrationOf("a", "t")).not.toBe(registered)
  expect(triggerRegistrationOf("b", "t")).toMatchObject({ status: "failed", error: "no" })
})

it("records every mirror failure while leaving registration outcomes intact", () => {
  recordTriggerRegistration({ workflowId: "a", triggerId: "t", status: "failed", error: "offline" })
  recordMirrorPersistFailure("one", "a", "first")
  recordMirrorPersistFailure("two", "b", new Error("second"))
  expect(getWorkflowTriggerHealth().lastMirrorPersistFailure).toMatchObject({
    runId: "two",
    error: "second",
  })
  expect(getWorkflowTriggerHealth().registrations).toHaveLength(1)
})

it("does not let a broken observer turn a registration outcome into a runtime failure", () => {
  subscribeWorkflowTriggerHealth(() => {
    throw new Error("observer failed")
  })
  const listener = jest.fn()
  subscribeWorkflowTriggerHealth(listener)
  expect(() => recordMirrorPersistFailure("run", "wf", "disk full")).not.toThrow()
  expect(listener).toHaveBeenCalledTimes(1)
})

it("identifies only the first mirror failure for a run, across resumed invocations", () => {
  expect(recordMirrorPersistFailure("r", "wf", "first")).toBe(true)
  expect(recordMirrorPersistFailure("other", "wf", "first")).toBe(true)
  expect(recordMirrorPersistFailure("r", "wf", "again")).toBe(false)
  expect(getWorkflowTriggerHealth().lastMirrorPersistFailure?.error).toBe("again")
})

it("keeps a bounded set of reported runs, so a host whose mirror stays down does not grow", () => {
  expect(recordMirrorPersistFailure("first", "wf", "down")).toBe(true)
  for (let index = 0; index < REPORTED_MIRROR_RUNS_CAP; index += 1) {
    recordMirrorPersistFailure(`run-${index}`, "wf", "down")
  }
  // The oldest id was evicted and reports again; a recent one does not.
  expect(recordMirrorPersistFailure("first", "wf", "down")).toBe(true)
  expect(recordMirrorPersistFailure(`run-${REPORTED_MIRROR_RUNS_CAP - 1}`, "wf", "down")).toBe(
    false
  )
})

it("subscribes again once per failed install, however many registrations ask (T08)", async () => {
  await retryTriggerListener()
  recordTriggerListener({ error: new Error("refused") })
  const install = jest
    .fn()
    .mockRejectedValueOnce(new Error("still refused"))
    .mockImplementation(async () => recordTriggerListener("listening"))
  offerTriggerListenerRetry(install)
  await retryTriggerListener()
  expect(getWorkflowTriggerHealth().listener).toMatchObject({ status: "failed", error: "refused" })
  await Promise.all([retryTriggerListener(), retryTriggerListener()])
  await retryTriggerListener()
  expect(install).toHaveBeenCalledTimes(2)
  expect(getWorkflowTriggerHealth().listener).toMatchObject({ status: "listening" })
})

it("does not subscribe for an owner that withdrew", async () => {
  const install = jest.fn()
  offerTriggerListenerRetry(install)()
  await retryTriggerListener()
  expect(install).not.toHaveBeenCalled()
})

it("keeps the word of an armed file watch until it is disarmed", () => {
  const status = { workflowId: "wf", triggerId: "t", root: "/r" }
  const observer = jest.fn()
  const off = subscribeWorkflowTriggerHealth(observer)
  // The watch speaks before the call that armed it returns.
  recordFileWatchStatus(status)
  recordTriggerRegistration({ workflowId: "wf", triggerId: "t", status: "registered" })
  expect(observer).toHaveBeenCalledTimes(2)
  expect(fileWatchStatusOf("wf", "t")).toBe(status)
  expect(fileWatchStatusOf("copy", "t")).toBeUndefined()
  recordTriggerRegistration({ workflowId: "wf", triggerId: "t", status: "failed", error: "no" })
  expect(fileWatchStatusOf("wf", "t")).toBeUndefined()
  off()
})
