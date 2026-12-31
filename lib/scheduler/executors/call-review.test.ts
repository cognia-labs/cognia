const review = jest.fn()
jest.mock("@/lib/ai/agent/execution/permissions/session-review", () => ({
  reviewSessionTool: (...args: unknown[]) => review(...args),
}))

import type { PermissionRequestEvent } from "@cognia/agent-config-types"
import { enterLiveVoiceCall } from "@/lib/runtime/live-voice-call"
import { reviewWhileOnCall } from "./call-review"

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
