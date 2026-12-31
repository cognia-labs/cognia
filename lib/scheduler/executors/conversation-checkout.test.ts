/** @jest-environment node */
import type { ChatSession } from "@cognia/agent-config-types"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"

const ensureBundle = jest.fn()
jest.mock("@/lib/task-workspace/session-bundle", () => ({
  ensureSessionExecutionBundle: (...args: unknown[]) => ensureBundle(...args),
}))
const updateSession = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/db/sessions", () => ({
  updateSession: (...args: unknown[]) => updateSession(...args),
}))

import { lacksOwnCheckout, withOwnCheckout } from "./conversation-checkout"

const session = (executionContext?: object) => ({ id: "chat-2", executionContext }) as ChatSession

it("needs a checkout only when it was promised one and has none", () => {
  expect(lacksOwnCheckout(session())).toBe(false)
  expect(lacksOwnCheckout(session({ location: "local" }))).toBe(false)
  expect(lacksOwnCheckout(session({ location: "managedWorktree" }))).toBe(true)
  expect(
    lacksOwnCheckout(session({ location: "managedWorktree", execution: { bundleId: "b" } }))
  ).toBe(false)
  // Its folder is on another machine.
  expect(
    lacksOwnCheckout(session({ location: "managedWorktree", workspaceBinding: { kind: "ssh" } }))
  ).toBe(false)
})

it("makes the checkout and keeps it with the conversation", async () => {
  const context = { location: "managedWorktree" }
  const made = { ...context, execution: { bundleId: "bundle-1" } }
  ensureBundle.mockResolvedValue({ context: made })
  const project = { id: "project-1" } as Project
  const { signal } = new AbortController()

  await expect(
    withOwnCheckout(session(context), project, { id: "run-1", signal })
  ).resolves.toEqual(session(made))
  expect(ensureBundle).toHaveBeenCalledWith({
    sessionId: "chat-2",
    credentialContext: { sessionId: "chat-2", executionRunId: "run-1" },
    context,
    project,
    signal,
  })
  expect(updateSession).toHaveBeenCalledWith("chat-2", { executionContext: made })
})

it("leaves the conversation as it is when the checkout cannot be made", async () => {
  updateSession.mockClear()
  ensureBundle.mockRejectedValue(new Error("not a git repository"))
  await expect(
    withOwnCheckout(session({ location: "managedWorktree" }), {} as Project, {
      id: "run-1",
      signal: new AbortController().signal,
    })
  ).rejects.toThrow("not a git repository")
  expect(updateSession).not.toHaveBeenCalled()
})
