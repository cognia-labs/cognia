import type { ChatSession } from "@cognia/agent-config-types"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import type { AttachedSessionDeps } from "@/lib/chat/attached-session"
import type { SpawnedTaskBrief } from "@/lib/tasks/spawn-task-core"
import {
  ThreadCreationError,
  createThreadSession,
  threadWorktreeName,
  type ThreadSessionDeps,
} from "./thread-session"

const brief: SpawnedTaskBrief = {
  title: "Fix flaky login test",
  tldr: "The login test times out on CI.",
  situation: "It waits on a real network call.",
  codeLocations: ["tests/login.test.ts:12"],
  solution: "Stub the call.",
  caveats: [],
  mode: "aside",
}

function setup(project: Partial<Project> = {}, coordinator: Partial<ChatSession> = {}) {
  const rows = new Map<string, ChatSession>([
    [
      "coord",
      {
        id: "coord",
        projectId: "p1",
        projectRole: "coordinator",
        title: "Coordinator",
        createdAt: 1,
        updatedAt: 1,
        ...coordinator,
      } as ChatSession,
    ],
  ])
  const updates: Array<{ id: string; patch: Partial<ChatSession> }> = []
  const attached: AttachedSessionDeps = {
    getSession: async (id) => rows.get(id),
    listChildren: async () => [],
    createChild: async () => {
      throw new Error("thread-session must override createChild")
    },
    listMessages: async () => [],
    updateSession: async (id, patch) => {
      updates.push({ id, patch })
      const row = rows.get(id)
      if (row) rows.set(id, { ...row, ...patch })
    },
    deleteChild: jest.fn(async () => undefined),
    gateInheritedContent: () => true,
    now: () => 50,
  }
  const startNewSession = jest.fn(
    async (input: Parameters<ThreadSessionDeps["startNewSession"]>[0]) => {
      const session = {
        id: "thread-1",
        projectId: input.projectId,
        title: input.title ?? "",
        workingDir: "/wt",
        executionContext: {
          location: input.executionLocation ?? "local",
          projectId: "p1",
          projectRoot: "/repo",
          taskWorkspace: { taskId: "t", workspaceKey: "k" },
        },
        createdAt: 50,
        updatedAt: 50,
      } as ChatSession
      rows.set(session.id, session)
      return session
    }
  )
  const deps: ThreadSessionDeps = {
    getProject: (id) =>
      id === "p1"
        ? ({
            id: "p1",
            roots: [
              { id: "main", path: "/repo", isPrimary: true },
              { id: "docs", path: "/docs", isPrimary: false },
            ],
            coordinator: { enabled: true },
            ...project,
          } as Project)
        : undefined,
    attached,
    startNewSession,
    isGitRepo: jest.fn(async () => true),
    gateBrief: jest.fn(() => true),
    now: () => 1_700_000_000_000,
  }
  return { deps, rows, updates, startNewSession }
}

describe("threadWorktreeName", () => {
  it("slugs the title and appends a short unique suffix", () => {
    expect(threadWorktreeName("Fix: Flaky LOGIN test!", "abc123xyz")).toBe(
      "thread/fix-flaky-login-test-123xyz"
    )
    expect(threadWorktreeName("修复", "zz")).toBe("thread/task-zz")
  })
})

describe("createThreadSession", () => {
  it("creates a visible, staged thread in its own worktree without touching workspace defaults", async () => {
    const { deps, rows, startNewSession } = setup()
    const thread = await createThreadSession(
      { projectId: "p1", coordinatorSessionId: "coord", brief, proposedBy: "coordinator" },
      deps
    )
    expect(startNewSession).toHaveBeenCalledWith(
      expect.objectContaining({
        programmaticCreator: "project-thread",
        projectId: "p1",
        title: brief.title,
        activate: false,
        rememberChoice: false,
        executionLocation: "managedWorktree",
        executionBase: { kind: "localHead" },
        worktreeName: expect.stringMatching(/^thread\/fix-flaky-login-test-/),
        rootId: "main",
      })
    )
    const row = rows.get(thread.id)!
    expect(row.kind).toBeUndefined()
    expect(row.visibility).toBeUndefined()
    expect(row).toMatchObject({
      parentSessionId: "coord",
      projectRole: "thread",
      titleAuto: false,
      workingDir: "/wt",
      attachedChild: {
        status: "staged",
        workspace: "independent",
        lifecycleOwnerSessionId: "coord",
      },
      projectThread: { coordinatorSessionId: "coord", proposedBy: "coordinator" },
    })
    expect(row.spawnedTask?.pendingPrompt).toContain("# Fix flaky login test")
    expect(row.executionContext?.location).toBe("managedWorktree")
  })

  it("targets a named root and applies the thread model choice", async () => {
    const { deps, rows, startNewSession } = setup({
      coordinator: {
        enabled: true,
        threadExecution: "local",
        model: {
          threads: {
            modelId: "claude-haiku-4-5-20251001",
            providerId: "anthropic",
            effort: "medium",
          },
        },
      },
    })
    const thread = await createThreadSession(
      { projectId: "p1", coordinatorSessionId: "coord", brief, rootId: "docs", proposedBy: "user" },
      deps
    )
    expect(startNewSession).toHaveBeenCalledWith(
      expect.objectContaining({
        programmaticCreator: "project-thread",
        executionLocation: "local",
        rootId: "docs",
        model: "claude-haiku-4-5-20251001",
      })
    )
    expect(startNewSession.mock.calls[0][0]).not.toHaveProperty("worktreeName")
    expect(rows.get(thread.id)).toMatchObject({
      effort: "medium",
      providerOverride: "anthropic",
      projectThread: { rootId: "docs", proposedBy: "user" },
    })
  })

  it.each(["auto", "managedWorktree", "local"] as const)(
    "creates nothing when the named root is gone (%s)",
    async (threadExecution) => {
      const { deps, startNewSession } = setup({ coordinator: { enabled: true, threadExecution } })
      await expect(
        createThreadSession(
          {
            projectId: "p1",
            coordinatorSessionId: "coord",
            brief,
            rootId: "gone",
            proposedBy: "coordinator",
          },
          deps
        )
      ).rejects.toMatchObject({
        reason: "root-missing",
        // The coordinator reads this, and can pick again.
        message: expect.stringContaining("main, docs"),
      })
      expect(startNewSession).not.toHaveBeenCalled()
    }
  )

  it("creates nothing when it cannot tell whether the root is a repository", async () => {
    const { deps, startNewSession } = setup()
    ;(deps.isGitRepo as jest.Mock).mockRejectedValue(new Error("host unreachable"))
    await expect(
      createThreadSession(
        { projectId: "p1", coordinatorSessionId: "coord", brief, proposedBy: "coordinator" },
        deps
      )
    ).rejects.toMatchObject({
      reason: "root-unreachable",
      message: expect.stringContaining("host unreachable"),
    })
    expect(startNewSession).not.toHaveBeenCalled()
  })

  it("refuses a brief the PII gate blocks, before creating anything", async () => {
    const { deps, startNewSession } = setup()
    ;(deps.gateBrief as jest.Mock).mockReturnValue(false)
    await expect(
      createThreadSession(
        { projectId: "p1", coordinatorSessionId: "coord", brief, proposedBy: "coordinator" },
        deps
      )
    ).rejects.toMatchObject({ reason: "pii" })
    expect(startNewSession).not.toHaveBeenCalled()
  })

  it("refuses when the parent is not this workspace's coordinator", async () => {
    const { deps } = setup({}, { projectRole: undefined })
    await expect(
      createThreadSession(
        { projectId: "p1", coordinatorSessionId: "coord", brief, proposedBy: "coordinator" },
        deps
      )
    ).rejects.toBeInstanceOf(ThreadCreationError)
    await expect(
      createThreadSession(
        { projectId: "nope", coordinatorSessionId: "coord", brief, proposedBy: "coordinator" },
        deps
      )
    ).rejects.toMatchObject({ reason: "workspace-missing" })
  })
})

it("persists the Host-captured coordinator parent on the child conversation", async () => {
  const { deps } = setup()
  const thread = await createThreadSession(
    {
      projectId: "p1",
      coordinatorSessionId: "coord",
      brief,
      proposedBy: "coordinator",
      parentExecutionRunId: "host-coordinator-run",
    },
    deps
  )
  expect(thread.projectThread?.parentExecutionRunId).toBe("host-coordinator-run")
})

it("passes an explicit per-thread external runtimeRef without leaking builtin providerOverride", async () => {
  const { deps, rows, startNewSession } = setup({
    coordinator: {
      enabled: true,
      model: {
        threads: {
          modelId: "claude-sonnet-4-6",
          providerId: "anthropic",
          effort: "high",
        },
      },
    },
  })
  deps.listExternalRuntimes = () => [{ agentId: "codex", name: "Codex CLI" }]
  const thread = await createThreadSession(
    {
      projectId: "p1",
      coordinatorSessionId: "coord",
      brief,
      runtimeRef: { kind: "external", agentId: "codex" },
      proposedBy: "coordinator",
    },
    deps
  )
  expect(startNewSession).toHaveBeenCalledWith(
    expect.objectContaining({
      runtimeRef: { kind: "external", agentId: "codex" },
    })
  )
  expect(startNewSession.mock.calls[0][0].model).toBeUndefined()
  expect(rows.get(thread.id)?.providerOverride).toBeUndefined()
  expect(rows.get(thread.id)?.effort).toBe("high")
})

it("rejects disabled external runtimes and unsupported host runtimeRefs", async () => {
  const { deps, startNewSession } = setup()
  deps.listExternalRuntimes = () => []
  await expect(
    createThreadSession(
      {
        projectId: "p1",
        coordinatorSessionId: "coord",
        brief,
        runtimeRef: { kind: "external", agentId: "codex" },
        proposedBy: "user",
      },
      deps
    )
  ).rejects.toMatchObject({ reason: "runtime-unavailable" })
  await expect(
    createThreadSession(
      {
        projectId: "p1",
        coordinatorSessionId: "coord",
        brief,
        runtimeRef: {
          kind: "host",
          configId: "remote-1",
          revision: "rev-1",
          lifecycleGeneration: 1,
        },
        proposedBy: "user",
      },
      deps
    )
  ).rejects.toMatchObject({ reason: "runtime-unavailable" })
  expect(startNewSession).not.toHaveBeenCalled()
})
