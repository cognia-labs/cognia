import {
  __resetHostApprovalForTests,
  answerHostApproval,
  askForHostApproval,
  canAskForHostApproval,
  subscribeHostApproval,
  type HostApprovalQuestion,
} from "./host-approval-prompt"

afterEach(() => __resetHostApprovalForTests())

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
