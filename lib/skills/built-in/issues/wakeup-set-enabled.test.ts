const mockIssue = jest.fn()
jest.mock("@/lib/db/issues", () => ({ getIssue: () => mockIssue() }))
const mockSetEnabled = jest.fn()
jest.mock("@/lib/issues/wakeups/service", () => ({
  getIssueWakeup: async () => task,
  setIssueWakeupEnabled: (...args: unknown[]) => mockSetEnabled(...args),
}))

import type { BuiltInSkillContext } from "../types"
import { getSharedBuiltInSkillRegistry } from "../registry"
import "./wakeup-set-enabled"

const skill = getSharedBuiltInSkillRegistry().get("issue.wakeup_set_enabled")!
const CTX = { sessionId: "s1", projectId: "w1", humanConfirmed: true } as BuiltInSkillContext
const task = {
  id: "wk1",
  createdAt: new Date(0),
  updatedAt: new Date(1),
  status: "active",
  trigger: { type: "event" },
  payload: { issueId: "i1", instruction: "x" },
  config: {},
  runCount: 0,
}

beforeEach(() => {
  jest.clearAllMocks()
  mockIssue.mockResolvedValue({ id: "i1", createdAt: 1, projectId: "w1", identifier: "MERC-1" })
  mockSetEnabled.mockResolvedValue({ ...task, status: "paused" })
})

it("pauses as the agent, through the scheduler policy", async () => {
  const out = await skill.execute({ wakeupId: "wk1", enabled: false }, CTX)
  expect(mockSetEnabled).toHaveBeenCalledWith("wk1", false, {
    source: "agent",
    sessionId: "s1",
    humanConfirmed: true,
    expected: {
      expectedCreatedAt: new Date(0).toISOString(),
      expectedUpdatedAt: new Date(1).toISOString(),
      expectedDefinitionRevision: null,
    },
    scope: expect.objectContaining({ assertActive: expect.any(Function) }),
  })
  expect(out).toMatchObject({
    status: "paused",
    identifier: "MERC-1",
    wakeup: { status: "paused" },
  })
})

it("resumes, and preflight checks the rule is in this workspace", async () => {
  expect(await skill.execute({ wakeupId: "wk1", enabled: true }, CTX)).toMatchObject({
    status: "resumed",
  })
  mockIssue.mockResolvedValueOnce({ projectId: "other" })
  await expect(skill.preflight!({ wakeupId: "wk1", enabled: true }, CTX)).rejects.toThrow(
    /another workspace/
  )
})

it("confirms the direction on its card", () => {
  expect(JSON.stringify(skill.hitlSurface!({ wakeupId: "wk1", enabled: false }))).toContain(
    "Pause issue wakeup"
  )
  expect(JSON.stringify(skill.hitlSurface!({ wakeupId: "wk1", enabled: true }))).toContain(
    "Resume issue wakeup"
  )
})
