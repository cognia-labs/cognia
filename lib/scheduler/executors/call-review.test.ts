const review = jest.fn()
jest.mock("@/lib/ai/agent/execution/permissions/session-review", () => ({
  reviewSessionTool: (...args: unknown[]) => review(...args),
}))

const askPerson = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/automation/ask-person", () => ({
  whilePersonAsked: async (id: string, answer: () => Promise<unknown>) => {
    await askPerson(id, true)
    return answer().finally(() => askPerson(id, false))
  },
}))
jest.mock("@/lib/policy/action-review/plan-tool-call", () => ({
  answerWithOutboundPolicy: (
    request: unknown,
    _policy: unknown,
    otherwise: (request: unknown) => unknown
  ) => otherwise(request),
}))

import type { PermissionRequestEvent } from "@cognia/agent-config-types"
import { enterLiveVoiceCall } from "@/lib/runtime/live-voice-call"
import { answerTaskRequest, reviewWhileOnCall } from "./call-review"

const request = {
  type: "permission_request",
  sessionId: "task-conversation",
  requestId: "r",
  toolUseID: "r",
  toolName: "Bash",
  input: { command: "npm test" },
} satisfies PermissionRequestEvent

const ask = (over: Partial<PermissionRequestEvent> = {}) =>
  reviewWhileOnCall({ ...request, ...over }, "chat", null)

let hangUp: () => void
beforeEach(() => {
  askPerson.mockClear()
  review.mockReset().mockResolvedValue({ decision: "allow", source: "rule", reason: "a test run" })
  hangUp = enterLiveVoiceCall("chat")
})
afterEach(() => hangUp())

it("answers as the chat does while the person is on the call", async () => {
  await expect(ask()).resolves.toEqual({
    decision: "allow",
    attribution: { authority: "policy-rule" },
  })
  review.mockResolvedValue({ decision: "deny", source: "rule", reason: "wipes the disk" })
  await expect(ask()).resolves.toEqual({
    decision: "deny",
    message: "auto-denied (rule): wipes the disk",
    attribution: { authority: "policy-deny" },
  })
})

it("leaves everything to a person after the call, and for other tasks", async () => {
  hangUp()
  await expect(ask()).resolves.toBeNull()
  await expect(reviewWhileOnCall(request, undefined, null)).resolves.toBeNull()
  expect(review).not.toHaveBeenCalled()
})

it("leaves it to a person when they hung up while it was looked at", async () => {
  review.mockImplementation(async () => {
    hangUp()
    return { decision: "allow", source: "rule", reason: "a test run" }
  })
  await expect(ask()).resolves.toBeNull()
})

it("never decides what only a person may", async () => {
  await expect(ask({ requiresHumanApproval: true })).resolves.toBeNull()
  await expect(ask({ permissionClass: "secrets" })).resolves.toBeNull()
  expect(review).not.toHaveBeenCalled()
  await expect(ask({ requiresPerCallApproval: true })).resolves.toBeNull()
})

it.each([
  ["is unsure", () => Promise.resolve({ decision: "ask" })],
  ["does not apply", () => Promise.resolve(null)],
  ["breaks", () => Promise.reject(new Error("offline"))],
])("asks a person when the review %s", async (_name, outcome) => {
  review.mockImplementation(outcome)
  await expect(ask()).resolves.toBeNull()
})

describe("answerTaskRequest", () => {
  const onPermissionRequest = jest.fn()
  const answer = (callChatId?: string) =>
    answerTaskRequest(request, {
      outboundPolicy: {} as never,
      callChatId,
      settings: null,
      responder: { onPermissionRequest },
    })
  beforeEach(() => {
    onPermissionRequest.mockReset().mockResolvedValue({ decision: "deny" })
  })

  it("asks a person only for what the call does not settle", async () => {
    await expect(answer("chat")).resolves.toMatchObject({ decision: "allow" })
    expect(onPermissionRequest).not.toHaveBeenCalled()
    await expect(answer()).resolves.toEqual({ decision: "deny" })
  })

  it("tells the desktop that the person is asked, for as long as they are", async () => {
    onPermissionRequest.mockImplementation(async () => {
      expect(askPerson.mock.calls).toEqual([["task-conversation", true]])
      return { decision: "deny" }
    })
    await answer()
    expect(askPerson).toHaveBeenLastCalledWith("task-conversation", false)
  })
})
