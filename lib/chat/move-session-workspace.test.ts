import type { ChatSession } from "@cognia/agent-config-types"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import { planSessionMove } from "./move-session-workspace"

const target = {
  id: "project-b",
  roots: [{ id: "rb", path: "/repos/b", isPrimary: true }],
  defaultExecutionLocation: "local" as const,
} as unknown as Project

const session = {
  id: "s1",
  projectId: "project-a",
  executionContext: {
    location: "managedWorktree",
    projectId: "project-a",
    projectRoot: "/repos/a",
    workspaceBinding: { kind: "project", projectId: "project-a" },
    taskWorkspace: { taskId: "t1", workspaceKey: "w1" },
  },
} as unknown as ChatSession

const base = { session, target, running: false, now: 1000 }

describe("planSessionMove", () => {
  it("rebuilds the execution context against the destination", () => {
    const plan = planSessionMove(base)
    expect(plan).toMatchObject({ ok: true, projectId: "project-b", previousProjectId: "project-a" })
    if (!plan.ok) throw new Error("expected a plan")
    // Attribution alone would leave the conversation belonging to one project
    // while still running in another's directory.
    expect(plan.executionContext.projectRoot).toBe("/repos/b")
    expect(plan.executionContext.workspaceBinding).toEqual({
      kind: "project",
      projectId: "project-b",
    })
    expect(plan.executionContext.location).toBe("local")
  })

  it("re-files a lightweight SSH workspace conversation and keeps its binding", () => {
    const executionContext = {
      location: "local" as const,
      workspaceBinding: { kind: "ssh" as const, profileId: "ssh-1", remoteRoot: "/srv/app" },
      projectId: "",
      projectRoot: "",
      taskWorkspace: { taskId: "t1", workspaceKey: "ssh:1" },
    }
    const plan = planSessionMove({
      ...base,
      session: { ...session, executionContext } as unknown as ChatSession,
      folder: { projectId: "project-a" },
    })
    expect(plan).toEqual({
      ok: true,
      projectId: "project-b",
      previousProjectId: "project-a",
      executionContext: { ...executionContext, projectId: "project-b" },
      clearFolder: true,
    })
  })

  it("runs in the destination's checkout when it states no default", () => {
    const { defaultExecutionLocation: _none, ...silent } = target
    const plan = planSessionMove({ ...base, target: silent as Project })
    if (!plan.ok) throw new Error("expected a plan")
    expect(plan.executionContext.location).toBe("local")
  })

  it("refuses a shared conversation, whose room's workspace the server decides (W08)", () => {
    const collaboration = {
      orgId: "org",
      workspaceId: "project-a",
      sessionId: "room",
      policyRevision: 1,
      syncCursor: 0,
    }
    expect(planSessionMove({ ...base, session: { ...session, collaboration } })).toEqual({
      ok: false,
      reason: "session-shared",
    })
  })

  it("refuses while a turn is in flight", () => {
    // The running turn holds a bundle turn lease against the old workspace;
    // re-pointing underneath it settles its patches into a directory nobody is
    // watching.
    expect(planSessionMove({ ...base, running: true })).toEqual({
      ok: false,
      reason: "session-running",
    })
  })

  it("refuses a handed-off session", () => {
    expect(
      planSessionMove({
        ...base,
        session: {
          ...session,
          handoffLock: { ticketId: "t", state: "held" },
        } as unknown as ChatSession,
      })
    ).toEqual({ ok: false, reason: "session-locked" })
  })

  it("refuses a move that goes nowhere", () => {
    expect(planSessionMove({ ...base, target: null })).toEqual({
      ok: false,
      reason: "unknown-workspace",
    })
    expect(planSessionMove({ ...base, target: { ...target, id: "project-a" } as Project })).toEqual(
      { ok: false, reason: "same-workspace" }
    )
  })

  it("takes the managed contract when the destination has no directory", () => {
    // A rootless workspace has nothing for "local" to mean, whatever its
    // stated default says.
    const plan = planSessionMove({
      ...base,
      target: { ...target, roots: [] } as unknown as Project,
    })
    if (!plan.ok) throw new Error("expected a plan")
    expect(plan.executionContext.location).toBe("managedWorktree")
  })

  it("refuses an archived conversation, which stays frozen in place", () => {
    expect(
      planSessionMove({
        ...base,
        session: { ...session, archivedAt: 500 } as unknown as ChatSession,
      })
    ).toEqual({ ok: false, reason: "session-archived" })
    // Archived wins over running: the row is frozen either way.
    expect(
      planSessionMove({
        ...base,
        running: true,
        session: { ...session, archivedAt: 0 } as unknown as ChatSession,
      })
    ).toEqual({ ok: false, reason: "session-archived" })
  })

  it("moves a conversation whose archivedAt is null", () => {
    const plan = planSessionMove({
      ...base,
      session: { ...session, archivedAt: null } as unknown as ChatSession,
    })
    expect(plan.ok).toBe(true)
  })

  describe("clearFolder", () => {
    const clearFolderOf = (folder: Parameters<typeof planSessionMove>[0]["folder"]) => {
      const plan = planSessionMove({ ...base, folder })
      if (!plan.ok) throw new Error("expected a plan")
      return plan.clearFolder
    }

    it("unfiles a folder scoped to another workspace", () => {
      expect(clearFolderOf({ projectId: "project-a" })).toBe(true)
    })

    it("keeps a folder already scoped to the destination", () => {
      expect(clearFolderOf({ projectId: "project-b" })).toBe(false)
    })

    it("keeps an unscoped folder, which takes any conversation", () => {
      expect(clearFolderOf({ projectId: undefined })).toBe(false)
      expect(clearFolderOf({} as { projectId?: string })).toBe(false)
    })

    it("has nothing to clear without a folder", () => {
      expect(clearFolderOf(undefined)).toBe(false)
      expect(clearFolderOf(null)).toBe(false)
    })
  })
})
