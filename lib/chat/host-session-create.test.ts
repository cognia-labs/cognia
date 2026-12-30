import type { ChatSession } from "@cognia/agent-config-types"
import { HOST_STATE_SESSION_EXECUTION_SEED_OPERATION } from "@cognia/agent-config-types/host-state"
import {
  __resetRuntimeSnapshotForTesting,
  setRuntimeSnapshot,
} from "@/lib/runtime/runtime-snapshot-store"

import {
  createSessionOnPairedHost,
  HOST_SESSION_CREATE_WAIT_MS,
  HostSessionRefusedError,
  hostSessionSeed,
  type HostSessionCreateDeps,
} from "./host-session-create"

const session = (overrides: Partial<ChatSession> = {}): ChatSession =>
  ({
    id: "session-new",
    title: "New conversation",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }) as ChatSession

function deps(
  settlement: Awaited<ReturnType<NonNullable<HostSessionCreateDeps["awaitSettlement"]>>>,
  row: { id: string } | null = { id: "row-1" }
) {
  const enqueue = jest.fn().mockResolvedValue(row)
  const awaitSettlement = jest.fn().mockResolvedValue(settlement)
  return {
    enqueue,
    awaitSettlement,
    deps: { enqueue, awaitSettlement } as unknown as HostSessionCreateDeps,
  }
}

describe("hostSessionSeed", () => {
  it("carries the session's own choices as ids only", () => {
    expect(
      hostSessionSeed(
        session({
          projectId: "p1",
          characterId: "agent-1",
          model: "gpt-test",
          providerOverride: "openai",
          systemPrompt: "never on the wire",
          workingDir: "/Users/me/never-on-the-wire",
        })
      )
    ).toEqual({ projectId: "p1", characterId: "agent-1", model: "gpt-test", provider: "openai" })
  })

  it("p6g carries an org member's chosen agent", () => {
    expect(
      hostSessionSeed(
        session({ agentRuntimeId: "claude-agent-acp", model: "m", providerOverride: "deepseek" })
      )
    ).toEqual({ agentRuntimeId: "claude-agent-acp", model: "m", provider: "deepseek" })
  })

  it("carries execution placement choices (location, rootId, environment, worktreeName, base) without host paths (F2)", () => {
    expect(
      hostSessionSeed(
        session({
          projectId: "p1",
          executionContext: {
            location: "managedWorktree",
            projectId: "p1",
            projectRoot: "/mobile-or-host/never-on-the-wire",
            rootId: "root-2",
            environment: { kind: "environment", environmentId: "env-node" },
            requestedWorktreeName: "feat/mobile-fix",
            taskWorkspace: { taskId: "task-workspace:s", workspaceKey: "s" },
            execution: {
              mode: "managed",
              base: { kind: "gitRef", gitRef: "origin/main" },
              roots: [{ logicalRootId: "root-2", role: "primary", aliasPath: "/never" }],
            },
          },
        })
      )
    ).toEqual({
      projectId: "p1",
      execution: {
        location: "managedWorktree",
        mode: "managed",
        rootId: "root-2",
        environment: { kind: "environment", environmentId: "env-node" },
        worktreeName: "feat/mobile-fix",
        base: { kind: "gitRef", gitRef: "origin/main" },
      },
    })
  })

  it("does not treat an automatic portable scratch workspace as a required Host root", () => {
    const scratch = session({
      projectId: "local-only",
      executionContext: {
        location: "managedWorktree",
        projectId: "local-only",
        projectRoot: "",
        workspaceBinding: { kind: "managed", workspaceId: "scratch" },
        taskWorkspace: { taskId: "t", workspaceKey: "k" },
      },
    })
    expect(hostSessionSeed(scratch)).toEqual({ projectId: "local-only" })
  })

  it("is omitted when the session has no choices to seed", () => {
    expect(hostSessionSeed(session())).toBeUndefined()
  })
})

describe("createSessionOnPairedHost", () => {
  it("queues a seeded create and reports the Host's acceptance", async () => {
    const { enqueue, awaitSettlement, deps: d } = deps({ outcome: "applied" })
    await expect(
      createSessionOnPairedHost(session({ projectId: "p1", model: "m" }), { title: " Plan " }, d)
    ).resolves.toBe("host")
    expect(enqueue).toHaveBeenCalledWith({
      sessionId: "session-new",
      action: { kind: "session.create", title: "Plan", seed: { projectId: "p1", model: "m" } },
    })
    expect(awaitSettlement).toHaveBeenCalledWith("row-1", {
      timeoutMs: HOST_SESSION_CREATE_WAIT_MS,
    })
  })

  it("stays local when no paired Host negotiated HostState", async () => {
    const { awaitSettlement, deps: d } = deps({ outcome: "applied" }, null)
    await expect(createSessionOnPairedHost(session(), {}, d)).resolves.toBe("local")
    expect(awaitSettlement).not.toHaveBeenCalled()
  })

  it("adr-0253 o06 throws a submit the Host could not read, never creating locally", async () => {
    const { deps: d } = deps({ outcome: "rejected", code: "host_state_invalid_submit_request" })
    await expect(createSessionOnPairedHost(session(), {}, d)).rejects.toMatchObject({
      code: "host_state_invalid_submit_request",
    })
  })

  it("treats a redelivered create the Host already applied as created", async () => {
    const { deps: d } = deps({ outcome: "rejected", code: "host_state_session_exists" })
    await expect(createSessionOnPairedHost(session(), {}, d)).resolves.toBe("host")
  })

  it("leaves a create the Host has not answered yet queued", async () => {
    const { deps: d } = deps({ outcome: "pending" })
    await expect(createSessionOnPairedHost(session(), {}, d)).resolves.toBe("pending")
  })

  it("throws the Host's refusal so the conversation is never activated", async () => {
    const { deps: d } = deps({ outcome: "rejected", code: "host_state_project_not_found" })
    const attempt = createSessionOnPairedHost(session({ projectId: "local-only" }), {}, d)
    await expect(attempt).rejects.toBeInstanceOf(HostSessionRefusedError)
    await expect(attempt).rejects.toMatchObject({ code: "host_state_project_not_found" })
  })

  it("does not retry an explicit placement as an unplaced chat on an older Host", async () => {
    const enqueue = jest
      .fn()
      .mockResolvedValueOnce({ id: "row-1" })
      .mockResolvedValueOnce({ id: "row-2" })
    const awaitSettlement = jest
      .fn()
      .mockResolvedValueOnce({ outcome: "rejected", code: "host_state_invalid_action" })
      .mockResolvedValueOnce({ outcome: "applied" })
    const result = createSessionOnPairedHost(
      session({
        projectId: "p1",
        executionContext: {
          location: "managedWorktree",
          projectId: "p1",
          projectRoot: "/repo",
          taskWorkspace: { taskId: "t", workspaceKey: "k" },
          execution: { mode: "managed", base: { kind: "gitRef", gitRef: "main" }, roots: [] },
        },
      }),
      { title: "Legacy Host chat" },
      { enqueue, awaitSettlement } as unknown as HostSessionCreateDeps
    )
    await expect(result).rejects.toMatchObject({ code: "host_state_invalid_action" })
    expect(enqueue).toHaveBeenCalledTimes(1)
    expect(enqueue.mock.calls[0][0].action.seed).toHaveProperty("execution")
  })

  it("refuses unsupported placement before queueing even when the Host is offline", async () => {
    const { enqueue, deps: d } = deps({ outcome: "pending" })
    const result = createSessionOnPairedHost(
      session({
        projectId: "p1",
        executionContext: {
          location: "managedWorktree",
          projectId: "p1",
          projectRoot: "/repo",
          taskWorkspace: { taskId: "t", workspaceKey: "k" },
          execution: { mode: "managed", base: { kind: "gitRef", gitRef: "main" }, roots: [] },
        },
      }),
      { title: "Offline old Host" },
      { ...d, supportsExecutionSeed: () => false }
    )
    await expect(result).rejects.toMatchObject({ code: "host_state_execution_unsupported" })
    expect(enqueue).not.toHaveBeenCalled()
  })

  it("keeps a standalone checkout when no paired Host receives the create", async () => {
    try {
      setRuntimeSnapshot({
        target: { kind: "standalone", id: "local", platform: "web" },
        vaultState: "unavailable",
        connectionState: "offline",
        host: { compatible: true, operations: [] },
      })
      const local = deps({ outcome: "pending" })
      local.enqueue.mockResolvedValue(null)
      await expect(
        createSessionOnPairedHost(
          session({
            executionContext: {
              location: "local",
              projectId: "workspace",
              projectRoot: "/repo",
              rootId: "primary",
              taskWorkspace: { taskId: "task", workspaceKey: "key" },
            },
          }),
          {},
          local.deps
        )
      ).resolves.toBe("local")
    } finally {
      __resetRuntimeSnapshotForTesting()
    }
  })

  it("reads negotiated host operations from getRuntimeSnapshot() on mobile and offline desktops (F2)", async () => {
    const withExec = session({
      projectId: "p1",
      executionContext: {
        location: "managedWorktree",
        projectId: "p1",
        projectRoot: "/repo",
        taskWorkspace: { taskId: "t", workspaceKey: "k" },
        execution: { mode: "managed", base: { kind: "gitRef", gitRef: "main" }, roots: [] },
      },
    })
    try {
      // An older Host cannot honor an explicit checkout selection.
      setRuntimeSnapshot({
        target: null,
        vaultState: "unavailable",
        connectionState: "offline",
        host: { compatible: true, operations: ["host_state_submit"] },
      })
      const oldDeps = deps({ outcome: "pending" })
      await expect(createSessionOnPairedHost(withExec, {}, oldDeps.deps)).rejects.toMatchObject({
        code: "host_state_execution_unsupported",
      })
      expect(oldDeps.enqueue).not.toHaveBeenCalled()

      // Offline upgraded Host advertising the marker -> keeps `execution`.
      setRuntimeSnapshot({
        target: null,
        vaultState: "unavailable",
        connectionState: "offline",
        host: {
          compatible: true,
          operations: ["host_state_submit", HOST_STATE_SESSION_EXECUTION_SEED_OPERATION],
        },
      })
      const newDeps = deps({ outcome: "pending" })
      await createSessionOnPairedHost(withExec, {}, newDeps.deps)
      expect(newDeps.enqueue.mock.calls[0][0].action.seed).toHaveProperty("execution")
    } finally {
      __resetRuntimeSnapshotForTesting()
    }
  })
})

it("reports outbox capacity only before enqueue, never for the same failure during settlement", async () => {
  const { enqueue, awaitSettlement, deps: dependencies } = deps({ outcome: "applied" })
  const options = { onOutboxFull: jest.fn() }
  const full = new Error("host_state_outbox_full")
  enqueue.mockRejectedValueOnce(full)
  await expect(createSessionOnPairedHost(session(), options, dependencies)).rejects.toBe(full)
  expect(awaitSettlement).not.toHaveBeenCalled()
  expect(options.onOutboxFull).toHaveBeenCalledTimes(1)
  awaitSettlement.mockRejectedValueOnce(full)
  await expect(createSessionOnPairedHost(session(), options, dependencies)).rejects.toBe(full)
  expect(awaitSettlement).toHaveBeenCalledTimes(1)
  const unknown = new Error("unknown")
  enqueue.mockRejectedValueOnce(unknown)
  await expect(createSessionOnPairedHost(session(), options, dependencies)).rejects.toBe(unknown)
  expect(options.onOutboxFull).toHaveBeenCalledTimes(1)
})
