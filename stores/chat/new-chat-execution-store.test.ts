import { newChatExecutionPickFor, useNewChatExecutionStore } from "./new-chat-execution-store"

const app = { id: "app", path: "/app", isPrimary: true }
const docs = { id: "docs", path: "/docs", isPrimary: false }
const value = {
  location: "local" as const,
  base: { kind: "workingState" as const },
  rootId: "docs",
  checkoutBranch: "docs-only",
}

beforeEach(() => useNewChatExecutionStore.getState().setPick(null))

it("counts for the workspace it was made in, and no other", () => {
  expect(newChatExecutionPickFor({ id: "p1", roots: [app, docs] })).toBeNull()
  useNewChatExecutionStore.getState().setPick({ projectId: "p1", value })
  expect(newChatExecutionPickFor({ id: "p1", roots: [app, docs] })).toBe(value)
  expect(newChatExecutionPickFor({ id: "p2", roots: [app, docs] })).toBeNull()
  expect(newChatExecutionPickFor(undefined)).toBeNull()
})

it("drops the folder and its branch once the folder left the workspace", () => {
  useNewChatExecutionStore.getState().setPick({ projectId: "p1", value })
  expect(newChatExecutionPickFor({ id: "p1", roots: [app] })).toEqual({
    location: "local",
    base: { kind: "workingState" },
  })
})
