import {
  __resetHostApprovalForTests,
  answerHostApproval,
  authorizeWithHostPrompt,
  askForHostApproval,
  canAskForHostApproval,
  subscribeHostApproval,
  type HostApprovalQuestion,
} from "./host-approval-prompt"

afterEach(() => __resetHostApprovalForTests())

it("cancels visible and queued approvals when their last dialog goes away", async () => {
  const firstStop = subscribeHostApproval(jest.fn())
  const remaining = jest.fn()
  const lastStop = subscribeHostApproval(remaining)
  const first = askForHostApproval({ code: "ABCD" })
  const second = askForHostApproval({ code: "EFGH" })
  firstStop()
  expect(remaining).toHaveBeenLastCalledWith({ code: "ABCD" })
  lastStop()
  const reopened = jest.fn()
  subscribeHostApproval(reopened)
  expect(reopened).toHaveBeenCalledWith(null)
  await expect(Promise.all([first, second])).resolves.toEqual(["cancel", "cancel"])
})

it("shows one question at a time and hands each its own answer", async () => {
  const shown: Array<HostApprovalQuestion | null> = []
  expect(canAskForHostApproval()).toBe(false)
  const stop = subscribeHostApproval((question) => shown.push(question))
  expect(canAskForHostApproval()).toBe(true)

  const first = askForHostApproval({ code: "AAAA" })
  const second = askForHostApproval({ code: "BBBB" })
  answerHostApproval("retry")
  await expect(first).resolves.toBe("retry")
  answerHostApproval("cancel")
  await expect(second).resolves.toBe("cancel")
  expect(shown.map((question) => question?.code ?? null)).toEqual([
    null,
    "AAAA",
    "AAAA",
    "BBBB",
    null,
  ])
  stop()
  expect(canAskForHostApproval()).toBe(false)
})

it("keeps a waiting question for a dialog that mounts later", async () => {
  const answer = askForHostApproval({ code: "CCCC" })
  const listener = jest.fn()
  subscribeHostApproval(listener)
  expect(listener).toHaveBeenCalledWith({ code: "CCCC" })
  answerHostApproval("retry")
  await expect(answer).resolves.toBe("retry")
})

it("withdraws a question whose change was cancelled", async () => {
  const controller = new AbortController()
  const listener = jest.fn()
  subscribeHostApproval(listener)
  const answer = askForHostApproval({ code: null }, controller.signal)
  controller.abort()
  await expect(answer).resolves.toBe("cancel")
  expect(listener).toHaveBeenLastCalledWith(null)
  await expect(askForHostApproval({ code: null }, controller.signal)).resolves.toBe("cancel")
})

it("rechecks the same target before retrying authorization after a code is approved", async () => {
  const { HostConsentRequiredError } = await import("@/lib/tauri/admin-lease")
  const authorize = jest.fn().mockRejectedValueOnce(new HostConsentRequiredError("wait", "CODE"))
  let selected = true
  const check = () => {
    if (!selected) throw new Error("target changed")
  }
  subscribeHostApproval((question) => {
    if (question?.code !== "CODE") return
    selected = false
    answerHostApproval("retry", question)
  })
  await expect(authorizeWithHostPrompt({ authorize }, check)).rejects.toThrow("target changed")
  expect(authorize).toHaveBeenCalledTimes(1)
})

it("returns the original host refusal when there is no approval dialog", async () => {
  const { HostConsentRequiredError } = await import("@/lib/tauri/admin-lease")
  const refusal = new HostConsentRequiredError("wait", "CODE")
  const authorize = jest.fn().mockRejectedValue(refusal)
  await expect(authorizeWithHostPrompt({ authorize }, () => {})).rejects.toBe(refusal)
  expect(authorize).toHaveBeenCalledTimes(1)
})
