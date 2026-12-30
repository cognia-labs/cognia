import type { SessionExecutionContext } from "@cognia/plugin-contract/types/execution-context"

const getSession = jest.fn()
jest.mock("@/lib/db/sessions", () => ({
  getSession: (...args: unknown[]) => getSession(...args),
}))

import { SchedulerError } from "./errors"
import {
  assertResolvedScheduleTargetRunsUnattended,
  assertScheduleTargetRunsUnattended,
  SSH_WORKSPACE_SCHEDULE_REFUSAL,
  sshWorkspaceScheduleError,
  sshWorkspaceScheduleTarget,
} from "./ssh-workspace-schedule"

const sshContext: SessionExecutionContext = {
  location: "local",
  workspaceBinding: { kind: "ssh", profileId: "ssh-1", remoteRoot: "/srv/app" },
  projectId: "",
  projectRoot: "",
  taskWorkspace: { taskId: "task-workspace:1", workspaceKey: "ssh:ssh-1:/srv/app" },
}
const localContext: SessionExecutionContext = {
  location: "local",
  projectId: "ws-1",
  projectRoot: "/Users/me/repo",
  taskWorkspace: { taskId: "task-workspace:2", workspaceKey: "ws-1" },
}
const binding = { kind: "ssh", profileId: "ssh-1", remoteRoot: "/srv/app" }

beforeEach(() => {
  getSession.mockReset()
})

describe("sshWorkspaceScheduleTarget", () => {
  it("reads the payload's own execution context first, without a lookup", async () => {
    const lookup = jest.fn()
    await expect(
      sshWorkspaceScheduleTarget(
        { prompt: "hi", sessionId: "s1", executionContext: sshContext },
        { sessionContext: lookup }
      )
    ).resolves.toEqual({ binding, sessionId: "s1" })
    expect(lookup).not.toHaveBeenCalled()
  })

  it("reads the conversation a payload names", async () => {
    const lookup = jest.fn(async () => sshContext)
    await expect(
      sshWorkspaceScheduleTarget({ prompt: "hi", sessionId: "remote" }, { sessionContext: lookup })
    ).resolves.toEqual({ binding, sessionId: "remote" })
    expect(lookup).toHaveBeenCalledWith("remote")
  })

  it("answers null for a local conversation, a missing one and a payload naming none", async () => {
    const lookup = jest.fn(async (id: string) => (id === "local" ? localContext : null))
    for (const payload of [
      { prompt: "hi", sessionId: "local" },
      { prompt: "hi", sessionId: "gone" },
      { prompt: "hi", executionContext: localContext },
      { prompt: "hi", sessionId: "   " },
      { objective: "x" },
    ]) {
      await expect(
        sshWorkspaceScheduleTarget(payload, { sessionContext: lookup })
      ).resolves.toBeNull()
    }
    await expect(sshWorkspaceScheduleTarget(undefined)).resolves.toBeNull()
    // A blank id is no id: nothing is looked up for it.
    expect(lookup).not.toHaveBeenCalledWith("   ")
  })

  it("lets the write go ahead when the conversation cannot be read in time or at all", async () => {
    const slow = () => new Promise<SessionExecutionContext>(() => {})
    await expect(
      sshWorkspaceScheduleTarget({ sessionId: "s" }, { sessionContext: slow, timeoutMs: 5 })
    ).resolves.toBeNull()
    const broken = async () => {
      throw new Error("database closed")
    }
    await expect(
      sshWorkspaceScheduleTarget({ sessionId: "s" }, { sessionContext: broken })
    ).resolves.toBeNull()
  })

  it("reads the main database by default", async () => {
    getSession.mockResolvedValueOnce({ id: "remote", executionContext: sshContext })
    await expect(sshWorkspaceScheduleTarget({ sessionId: "remote" })).resolves.toEqual({
      binding,
      sessionId: "remote",
    })
    expect(getSession).toHaveBeenCalledWith("remote")
  })
})

describe("assertScheduleTargetRunsUnattended", () => {
  it("refuses an SSH workspace target with the Host guidance text and the binding", async () => {
    const error = await assertScheduleTargetRunsUnattended(
      { prompt: "hi", sessionId: "remote" },
      { sessionContext: async () => sshContext }
    ).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(SchedulerError)
    expect(error).toMatchObject({
      code: "SSH_WORKSPACE_UNSCHEDULABLE",
      message: SSH_WORKSPACE_SCHEDULE_REFUSAL,
      details: { profileId: "ssh-1", remoteRoot: "/srv/app", sessionId: "remote" },
    })
    expect(SSH_WORKSPACE_SCHEDULE_REFUSAL).toMatch(/Cognia Host/)
  })

  it("lets any other target through", async () => {
    await expect(
      assertScheduleTargetRunsUnattended(
        { prompt: "hi", sessionId: "local" },
        { sessionContext: async () => localContext }
      )
    ).resolves.toBeUndefined()
  })

  it("names no conversation when the payload carried the context itself", () => {
    expect(
      sshWorkspaceScheduleError({ binding: sshContext.workspaceBinding! } as never)
    ).toMatchObject({
      details: { profileId: "ssh-1", remoteRoot: "/srv/app" },
    })
  })
})

it("T001 checks a selected session inside the import transaction without a second lookup", () => {
  const task = { sessionId: "picked", executionContext: localContext }
  expect(() => assertResolvedScheduleTargetRunsUnattended(task, sshContext)).toThrow(
    SSH_WORKSPACE_SCHEDULE_REFUSAL
  )
  expect(() =>
    assertResolvedScheduleTargetRunsUnattended(
      { ...task, executionContext: sshContext },
      localContext
    )
  ).toThrow(SSH_WORKSPACE_SCHEDULE_REFUSAL)
  expect(() => assertResolvedScheduleTargetRunsUnattended(task, localContext)).not.toThrow()
  expect(getSession).not.toHaveBeenCalled()
})
