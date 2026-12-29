import type { WorkspaceBundle } from "@/lib/task-workspace/types"
import {
  bindExecutionRun,
  bindExecutionBundleTurn,
  bundleExecutionContext,
  usableBundlePrimary,
  canBypassEnvironmentSetup,
  contextWithEnvironment,
  createSessionExecutionContext,
  portableExecutionContext,
  repairManagedContextProjectId,
  transitionManagedWorktree,
} from "./session-execution-context"

describe("session execution context", () => {
  const input = {
    sessionId: "session-1",
    projectId: "project-1",
    projectRoot: "/repo",
    requestedLocation: "managedWorktree" as const,
    isGitRepository: true,
    baseRef: "main",
    now: 10,
  }

  it("creates one durable managed-worktree binding per chat", () => {
    const context = createSessionExecutionContext(input)
    expect(context).toEqual(
      expect.objectContaining({
        location: "managedWorktree",
        execution: {
          mode: "managed",
          base: { kind: "gitRef", gitRef: "main" },
          roots: [{ logicalRootId: "primary", role: "primary", aliasPath: "/repo" }],
        },
        workspaceBinding: { kind: "project", projectId: "project-1" },
        taskWorkspace: {
          taskId: "task-workspace:session-1",
          workspaceKey: "session-1",
        },
        lifecycle: expect.objectContaining({ state: "requested" }),
      })
    )

    const firstRun = bindExecutionRun(context, "run-1")
    const repeatedTurn = bindExecutionRun(firstRun, "run-2")
    expect(repeatedTurn.taskWorkspace).toEqual({
      taskId: "task-workspace:session-1",
      workspaceKey: "session-1",
      runId: "run-2",
    })
  })

  it("persists the grouped Bundle turn identity independently from its primary run", () => {
    const context = bindExecutionBundleTurn(
      createSessionExecutionContext(input),
      "bundle-turn-1",
      "run-primary"
    )

    expect(context.taskWorkspace).toEqual({
      taskId: "task-workspace:session-1",
      workspaceKey: "session-1",
      runId: "run-primary",
      bundleTurnId: "bundle-turn-1",
    })
  })

  it("creates a projectless managed workspace with a stable portable identity", () => {
    const context = createSessionExecutionContext({
      sessionId: "session-1",
      projectId: "",
      projectRoot: "",
      requestedLocation: "managedWorktree",
      isGitRepository: false,
      managedWorkspaceId: "managed-workspace:session-1",
      now: 10,
    })

    expect(context).toEqual(
      expect.objectContaining({
        location: "managedWorktree",
        workspaceBinding: {
          kind: "managed",
          workspaceId: "managed-workspace:session-1",
        },
        managedWorkspace: { availability: "missing-on-device" },
      })
    )
    expect(context.taskWorkspace.workspaceKey).toBe("managed-workspace:session-1")
    expect(context.execution).toEqual({
      mode: "managed",
      base: { kind: "workingState" },
      roots: [],
    })
  })

  it("keeps managed execution for non-Git projects so Task Workspace can use shadow isolation", () => {
    const context = createSessionExecutionContext({ ...input, isGitRepository: false })
    expect(context.location).toBe("managedWorktree")
    expect(context.baseRef).toBeUndefined()
    expect(context.lifecycle).toEqual(expect.objectContaining({ state: "requested" }))
  })

  it("tracks worktree lifecycle without changing durable workspace identity", () => {
    const context = createSessionExecutionContext(input)
    const ready = transitionManagedWorktree(context, "ready", 20)
    expect(ready.lifecycle?.state).toBe("ready")
    expect(ready.lifecycle?.updatedAt).toBe(20)
    expect(ready.taskWorkspace).toBe(context.taskWorkspace)
    expect(ready.worktreePath).toBeUndefined()
    expect(ready.branch).toBeUndefined()
  })

  it("rejects managed transitions for a local context", () => {
    const local = createSessionExecutionContext({ ...input, requestedLocation: "local" })
    expect(() => transitionManagedWorktree(local, "ready", 20)).toThrow(/requires/)
  })

  it("allows interactive setup bypass but never scheduled bypass", () => {
    expect(canBypassEnvironmentSetup("interactive")).toBe(true)
    expect(canBypassEnvironmentSetup("scheduled")).toBe(false)
  })
})

describe("repairManagedContextProjectId", () => {
  const managed = (projectId: string) =>
    createSessionExecutionContext({
      sessionId: "s1",
      projectId,
      projectRoot: "",
      requestedLocation: "managedWorktree",
      isGitRepository: false,
      managedWorkspaceId: "managed-workspace_s1",
      now: 1,
    })

  it("fills an empty projectId from the session row", () => {
    // The send path looks the project up by this id; `""` never matches, so the
    // turn was refused as managed_project_unavailable before it started.
    const repaired = repairManagedContextProjectId(managed(""), "project-default")
    expect(repaired?.projectId).toBe("project-default")
  })

  it("keeps the managed binding while repairing", () => {
    const repaired = repairManagedContextProjectId(managed(""), "project-default")
    expect(repaired?.workspaceBinding).toEqual({
      kind: "managed",
      workspaceId: "managed-workspace_s1",
    })
    expect(repaired?.location).toBe("managedWorktree")
  })

  it("leaves a context that already names a project alone", () => {
    const context = managed("project-real")
    expect(repairManagedContextProjectId(context, "project-default")).toBe(context)
  })

  it("returns the context unchanged when there is nothing to repair from", () => {
    const context = managed("")
    expect(repairManagedContextProjectId(context, undefined)).toBe(context)
    expect(repairManagedContextProjectId(context, "   ")).toBe(context)
  })

  it("passes an absent context straight through", () => {
    expect(repairManagedContextProjectId(undefined, "project-default")).toBeUndefined()
  })
})

describe("bundleExecutionContext (ADR-0264 §5)", () => {
  const bundle = (over: Partial<WorkspaceBundle> = {}): WorkspaceBundle => ({
    bundleId: "b1",
    environmentKind: "managed",
    ownerType: "user",
    ownerRef: "execution:delegation:d1",
    state: "active",
    leases: [
      {
        bundleId: "b1",
        workspaceId: "ws-primary",
        logicalRootId: "primary",
        role: "primary",
        aliasPath: "/managed/b1/app",
      },
      {
        bundleId: "b1",
        workspaceId: "ws-sdk",
        logicalRootId: "sdk",
        role: "additional",
        aliasPath: "/managed/b1/sdk",
      },
    ],
    lastUsedAt: 1,
    pinned: false,
    createdAt: 1,
    layoutVersion: 2,
    flatLayout: null,
    ...over,
  })

  it("runs every turn in the bundle, under one task-workspace identity", () => {
    const context = bundleExecutionContext(bundle(), { projectId: "p1", now: 5 })
    expect(context).toMatchObject({
      location: "managedWorktree",
      projectId: "p1",
      projectRoot: "/managed/b1/app",
      rootId: "primary",
      execution: {
        mode: "managed",
        bundleId: "b1",
        roots: [
          {
            logicalRootId: "primary",
            role: "primary",
            aliasPath: "/managed/b1/app",
            workspaceId: "ws-primary",
          },
          {
            logicalRootId: "sdk",
            role: "additional",
            aliasPath: "/managed/b1/sdk",
            workspaceId: "ws-sdk",
          },
        ],
      },
      taskWorkspace: { taskId: "task-workspace:bundle:b1", workspaceKey: "bundle:b1" },
    })
    expect(bundleExecutionContext(bundle(), { projectId: "p1", now: 9 }).taskWorkspace).toEqual(
      context.taskWorkspace
    )
  })

  it("keeps a permanent environment permanent", () => {
    expect(
      bundleExecutionContext(bundle({ environmentKind: "permanent" }), { projectId: "p1", now: 5 })
        .execution?.mode
    ).toBe("permanent")
  })

  it.each([
    ["not active", { state: "archived" as const }, /archived, not active/],
    ["imported", { environmentKind: "imported" as const }, /imported/],
    ["without a primary root", { leases: [] }, /no primary root/],
  ])("refuses a bundle that is %s", (_label, over, message) => {
    expect(() => bundleExecutionContext(bundle(over), { projectId: "p1", now: 5 })).toThrow(message)
    expect(() => usableBundlePrimary(bundle(over))).toThrow(message)
  })

  it("names the primary root of a usable bundle", () => {
    expect(usableBundlePrimary(bundle())).toMatchObject({
      logicalRootId: "primary",
      aliasPath: "/managed/b1/app",
      workspaceId: "ws-primary",
    })
  })
})

describe("choosing another environment", () => {
  const project = {
    id: "project-1",
    roots: [
      { id: "docs", path: "/repo/docs", isPrimary: false },
      { id: "main", path: "/repo", isPrimary: true },
    ],
  } as never
  const chosen = { kind: "environment", environmentId: "env" } as const

  it("changes nothing else about where the conversation works", () => {
    const executionContext = createSessionExecutionContext({
      sessionId: "s",
      projectId: "project-1",
      projectRoot: "/repo",
      requestedLocation: "managedWorktree",
      isGitRepository: true,
      environment: { kind: "none" },
      now: 1,
    })
    const session = { id: "s", executionContext }
    expect(contextWithEnvironment(session, project, chosen, 2)).toEqual({
      ...executionContext,
      environment: chosen,
    })
    expect(contextWithEnvironment(session, project, { kind: "default" }, 2)).not.toHaveProperty(
      "environment"
    )
  })

  it("starts from the workspace's own folder in a conversation that recorded none", () => {
    expect(contextWithEnvironment({ id: "s" }, project, chosen, 2)).toMatchObject({
      location: "local",
      projectId: "project-1",
      projectRoot: "/repo",
      rootId: "main",
      environment: chosen,
    })
    expect(() => contextWithEnvironment({ id: "s" }, undefined, chosen, 2)).toThrow(
      "no workspace folder"
    )
  })
})

describe("portableExecutionContext", () => {
  it("keeps a managed binding and drops what only this device has", () => {
    const local = {
      ...createSessionExecutionContext({
        sessionId: "session-1",
        projectId: "project-1",
        projectRoot: "/data/session-1",
        requestedLocation: "managedWorktree",
        isGitRepository: false,
        managedWorkspaceId: "managed-workspace:session-1",
        managedWorkspaceRoot: "/data/session-1",
        environment: { kind: "none" },
        now: 1,
      }),
      worktreePath: "/data/session-1",
      branch: "chat/session-1",
    }
    const portable = portableExecutionContext(local)
    expect(JSON.stringify(portable)).not.toContain("/data/")
    expect(portable).toMatchObject({
      projectId: "project-1",
      projectRoot: "",
      workspaceBinding: local.workspaceBinding,
      managedWorkspace: { availability: "missing-on-device" },
    })
    for (const key of ["worktreePath", "branch", "environment"])
      expect(portable).not.toHaveProperty(key)
  })

  it("returns a context without a managed workspace as it is", () => {
    const context = createSessionExecutionContext({
      sessionId: "session-1",
      projectId: "project-1",
      projectRoot: "/repo",
      requestedLocation: "local",
      isGitRepository: true,
      now: 1,
    })
    expect(portableExecutionContext(context)).toBe(context)
  })
})
