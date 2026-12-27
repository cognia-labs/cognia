import type { Transport } from "@/lib/tauri/transport-types"
import type { WorkspaceBundle, WorkspaceBundleTurnLease } from "@/lib/task-workspace/types"
import { withReadOnlyWorkspaces } from "./squad-tokens-workspace"

const inner = () => ({
  call: jest.fn(async (name: string) => `real ${name}`),
  subscribe: jest.fn(() => () => {}),
})

const acquire = (transport: Transport) =>
  transport.call<WorkspaceBundle>("task_workspace_bundle_acquire", {
    input: {
      ownerType: "team",
      ownerRef: "run-1",
      environmentKind: "managed",
      base: { kind: "workingState" },
      roots: [{ logicalRootId: "primary", role: "primary", sourceRoot: "/work/task" }],
    },
  })

describe("read-only workspaces", () => {
  it("gives a dispatch the task's own directory, from begin to settle", async () => {
    const real = inner()
    const transport = withReadOnlyWorkspaces(real as unknown as Transport)
    const bundle = await acquire(transport)
    expect(bundle.leases).toEqual([
      expect.objectContaining({ logicalRootId: "primary", aliasPath: "/work/task" }),
    ])

    const turn = await transport.call<WorkspaceBundleTurnLease>(
      "task_workspace_bundle_turn_begin",
      {
        bundleId: bundle.bundleId,
        request: {
          primaryLogicalRootId: "primary",
          run: {
            taskId: "t",
            sessionId: "s",
            runId: "r",
            agentId: "ada",
            agentKind: "agent-team",
            workspaceRoot: "/work/task",
          },
        },
      }
    )
    expect(turn.primaryAlias).toBe("/work/task")
    expect(turn.runs[0].run).toMatchObject({
      runId: "r",
      executionRoot: "/work/task",
      state: "running",
    })

    const settled = await transport.call("task_workspace_bundle_turn_settle", {
      bundleTurnId: turn.bundleTurnId,
      finalState: "ready",
    })
    expect(settled).toMatchObject({ state: "ready", resources: [], runs: [{ runId: "r" }] })
    expect(real.call).not.toHaveBeenCalled()
  })

  it("hands every other command to the real transport", async () => {
    const real = inner()
    const transport = withReadOnlyWorkspaces(real as unknown as Transport)
    await expect(transport.call("sidecar_status", { a: 1 })).resolves.toBe("real sidecar_status")
    expect(real.call).toHaveBeenCalledWith("sidecar_status", { a: 1 })
  })

  it("answers that no port is held, and refuses what it does not know", async () => {
    const transport = withReadOnlyWorkspaces(inner() as unknown as Transport)
    await expect(
      transport.call("task_workspace_port_lease_resolve_ensure", { cwd: "/work/task" })
    ).resolves.toBeNull()
    await expect(transport.call("task_workspace_bundle_apply")).rejects.toThrow(
      "task_workspace_bundle_apply"
    )
    await expect(
      transport.call("task_workspace_bundle_turn_begin", { bundleId: "gone", request: {} })
    ).rejects.toThrow("gone")
  })
})
