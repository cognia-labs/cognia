import {
  isRetryableTerminalReason,
  type TaskExecution,
  type TaskExecutionTerminalReason,
} from "./index"

describe("isRetryableTerminalReason", () => {
  it("refuses a retry for a run that stopped for want of an approver", () => {
    expect(isRetryableTerminalReason("needs-approval")).toBe(false)
  })

  it("refuses a retry for an agent turn that stopped at a ceiling", () => {
    expect(isRetryableTerminalReason("turn-incomplete")).toBe(false)
  })

  it("refuses a retry when downstream turn delivery is uncertain", () => {
    expect(isRetryableTerminalReason("delivery-uncertain")).toBe(false)
  })

  it("keeps the generic failure paths retryable", () => {
    const retryable: (TaskExecutionTerminalReason | undefined)[] = [
      undefined,
      "executor-failure",
      "execution-error",
    ]
    for (const reason of retryable) expect(isRetryableTerminalReason(reason)).toBe(true)
  })

  it("treats a reason it does not know as retryable", () => {
    // Persisted rows type the field as `TaskExecutionTerminalReason | string`.
    expect(isRetryableTerminalReason("some-future-reason")).toBe(true)
  })
})

it("keeps run revisions optional for historical execution records", () => {
  const revision = ({ runRevision }: Pick<TaskExecution, "runRevision">) => runRevision
  expect(revision({})).toBeUndefined()
  expect(revision({ runRevision: "attempt" })).toBe("attempt")
  const retry = { originRunRevision: "first" } satisfies Partial<TaskExecution>
  expect(retry.originRunRevision).toBe("first")
})
