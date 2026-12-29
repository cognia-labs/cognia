import type { WorkflowNode, WorkflowRunOrigin } from "@cognia/plugin-contract/types/workflow/visual"

const mockAsk = jest.fn()
jest.mock("./run-question", () => ({ askDuringRun: (question: unknown) => mockAsk(question) }))
const mockGranted = jest.fn()
const mockRecord = jest.fn()
jest.mock("./target-grants", () => ({
  isTargetGranted: (key: unknown) => mockGranted(key),
  recordTarget: (row: unknown) => mockRecord(row),
}))

import { approvalId } from "./approval-registry"
import {
  authorizeTarget,
  checkedTarget,
  targetApprovalId,
  TargetNotAuthorizedError,
} from "./target-authorization"

const node = {
  id: "install",
  type: "p.action.install",
  data: { label: "Install" },
} as unknown as WorkflowNode
const target = { id: "phone", label: "Pixel 8" }

const authorize = (origin?: Partial<WorkflowRunOrigin>) =>
  authorizeTarget({
    workflow: { id: "wf", name: "Check\nup" },
    node,
    runId: "r",
    pluginId: "p",
    target,
    origin: origin && { attended: true, ...origin },
  })

beforeEach(() => {
  mockAsk.mockReset().mockResolvedValue({ outcome: "approved", respondedBy: "desktop" })
  mockGranted.mockReset().mockResolvedValue(false)
  mockRecord.mockReset().mockResolvedValue(undefined)
})

describe("authorizeTarget", () => {
  it("asks the person who is there about this target of this run", async () => {
    await authorize({})
    expect(mockAsk).toHaveBeenCalledWith(
      expect.objectContaining({
        approvalId: targetApprovalId("r", "p", "phone"),
        stepId: "install",
        title: 'Let "Check up" use Pixel 8?',
        message: "The plugin p asks for it at step Install. The answer holds for this run.",
      })
    )
    // A draft has no version to remember it for.
    expect(mockRecord).not.toHaveBeenCalled()
    expect(mockGranted).not.toHaveBeenCalled()
  })

  it("does not ask for what the published version may always use", async () => {
    mockGranted.mockResolvedValue(true)
    await authorize({ versionId: "v1" })
    await authorize({ versionId: "v1", attended: false })
    expect(mockGranted).toHaveBeenCalledWith({ versionId: "v1", pluginId: "p", targetId: "phone" })
    expect(mockAsk).not.toHaveBeenCalled()
    expect(mockRecord).toHaveBeenCalledWith(
      expect.not.objectContaining({ refusedRunId: expect.anything() })
    )
  })

  it.each([
    ["a schedule of a published version", { versionId: "v1", attended: false }, /publish settings/],
    ["a draft nobody watches", { attended: false }, /Publish the workflow and allow/],
    ["a run whose start is unknown", undefined, /Publish the workflow and allow/],
  ])("refuses %s without asking", async (_name, origin, message) => {
    const refusal = authorize(origin)
    await expect(refusal).rejects.toThrow(message)
    await expect(refusal).rejects.toMatchObject({
      code: "target-not-allowed-unattended",
      retryable: false,
    })
    expect(mockAsk).not.toHaveBeenCalled()
  })

  it("leaves the refusal where the person can answer it", async () => {
    await expect(authorize({ versionId: "v1", attended: false })).rejects.toThrow()
    expect(mockRecord).toHaveBeenCalledWith({
      workflowId: "wf",
      versionId: "v1",
      pluginId: "p",
      target,
      refusedRunId: "r",
    })
  })

  it("does not turn a list that cannot be written into another answer", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    mockRecord.mockRejectedValue(new Error("quota"))
    await expect(authorize({ versionId: "v1" })).resolves.toBeUndefined()
    await expect(authorize({ versionId: "v1", attended: false })).rejects.toBeInstanceOf(
      TargetNotAuthorizedError
    )
    warn.mockRestore()
  })

  it.each([
    ["rejected", "target-rejected"],
    ["timed_out", "target-unanswered"],
    ["cancelled", "target-unanswered"],
    ["invalid", "target-unanswered"],
  ])("treats %s as a no", async (outcome, code) => {
    mockAsk.mockResolvedValue({ outcome, respondedBy: "desktop" })
    await expect(authorize({})).rejects.toMatchObject({ code, retryable: false })
  })
})

it("never shares an id with an approval step, whatever that step is called", () => {
  const question = targetApprovalId("r", "p", "phone")
  for (const stepId of [question, '["p","phone"]', "target"])
    expect(approvalId("r", stepId)).not.toBe(question)
})

describe("checkedTarget", () => {
  it("accepts a target, and none", () => {
    expect(checkedTarget({ ...target, action: " Install\n it ", other: 1 }, node)).toEqual({
      ...target,
      action: "Install it",
    })
    expect(checkedTarget(null, node)).toBeNull()
    expect(checkedTarget(undefined, node)).toBeNull()
  })

  it("shows a label of one bounded line", () => {
    expect(checkedTarget({ id: "x", label: `a\n${"b".repeat(500)}` }, node)?.label).toHaveLength(
      200
    )
  })

  it.each([
    [{ label: "x" }],
    [{ id: " ", label: "x" }],
    [{ id: 7, label: "x" }],
    [{ id: "i".repeat(201), label: "x" }],
    [{ id: "x" }],
    [{ id: "x", label: " \n" }],
    ["phone"],
  ])("refuses %j", (value) => {
    expect(() => checkedTarget(value, node)).toThrow(
      expect.objectContaining({ code: "target-invalid" })
    )
  })
})
