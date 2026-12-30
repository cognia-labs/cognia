const mockIssue = jest.fn()
jest.mock("@/lib/db/issues", () => ({ getIssue: () => mockIssue() }))
const mockDelete = jest.fn()
jest.mock("@/lib/issues/wakeups/service", () => ({
  getIssueWakeup: async () => ({
    id: "wk1",
    payload: { issueId: "i1", instruction: "x" },
    createdAt: new Date(0),
    updatedAt: new Date(1),
  }),
  deleteIssueWakeup: (...args: unknown[]) => mockDelete(...args),
}))

import type { BuiltInSkillContext } from "../types"
import { getSharedBuiltInSkillRegistry } from "../registry"
import "./wakeup-delete"

const skill = getSharedBuiltInSkillRegistry().get("issue.wakeup_delete")!
const CTX = { sessionId: "s1", projectId: "w1" } as BuiltInSkillContext

beforeEach(() => {
  jest.clearAllMocks()
  mockIssue.mockResolvedValue({ id: "i1", createdAt: 1, projectId: "w1", identifier: "MERC-1" })
})

it("deletes as the agent, and is destructive + opt-in like issue.delete", async () => {
  expect(skill).toMatchObject({ mutation: "destructive", imAccess: "opt-in" })
  await expect(skill.execute({ wakeupId: "wk1" }, CTX)).resolves.toEqual({
    status: "deleted",
    identifier: "MERC-1",
    wakeupId: "wk1",
  })
  expect(mockDelete).toHaveBeenCalledWith("wk1", {
    source: "agent",
    sessionId: "s1",
    expected: {
      expectedCreatedAt: new Date(0).toISOString(),
      expectedUpdatedAt: new Date(1).toISOString(),
      expectedDefinitionRevision: null,
    },
    scope: expect.objectContaining({ assertActive: expect.any(Function) }),
  })
})

it("preflight refuses a rule outside the workspace", async () => {
  mockIssue.mockResolvedValueOnce({ projectId: "other" })
  await expect(skill.preflight!({ wakeupId: "wk1" }, CTX)).rejects.toThrow(/another workspace/)
  expect(mockDelete).not.toHaveBeenCalled()
})
