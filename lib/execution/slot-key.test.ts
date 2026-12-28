import { slotKeyForPath, slotKeyForSshFolder, slotKeyForTurn } from "./slot-key"
import { resolveSessionWorkspaceRoot } from "@/lib/task-workspace/session-execution-context"
import type { SessionExecutionContext } from "@cognia/plugin-contract/types/execution-context"

const ctx = (over: Record<string, unknown>) => over as unknown as SessionExecutionContext

/**
 * The binding half of the chain, spelled the way a caller composes it now that
 * `slotKeyForExecutionContext` is gone: the execution context supplies the
 * remote case, `resolveSessionWorkspaceRoot` the directory it resolves to.
 */
const slotKeyForBinding = (context: SessionExecutionContext | null | undefined) =>
  context
    ? slotKeyForTurn({
        executionContext: context,
        effectiveCwd: resolveSessionWorkspaceRoot(context),
      })
    : undefined

describe("slotKeyForTurn — the binding half of the chain", () => {
  it("keys a local conversation by the directory it works in", () => {
    expect(
      slotKeyForBinding(ctx({ projectRoot: "/repos/app", workspaceBinding: { kind: "project" } }))
    ).toBe("dir:/repos/app")
  })

  it("gives each managed worktree its own slot", () => {
    // Holding one worktree must not block the others — that is the whole point
    // of cutting one.
    const worktree = (n: number) =>
      slotKeyForBinding(
        ctx({
          projectRoot: "/repos/app",
          workspaceBinding: { kind: "managed" },
          execution: { roots: [{ role: "primary", aliasPath: `/repos/app/.cognia/wt/${n}` }] },
        })
      )
    expect(worktree(1)).not.toBe(worktree(2))
    expect(worktree(1)).toBe("dir:/repos/app/.cognia/wt/1")
  })

  it("tells worktrees apart whatever environment they share", () => {
    const worktree = (n: number, environmentId: string) =>
      slotKeyForBinding(
        ctx({
          location: "managedWorktree",
          environmentId,
          projectRoot: "/repos/app",
          workspaceBinding: { kind: "managed" },
          execution: { roots: [{ role: "primary", aliasPath: `/wt/${n}/app` }] },
        })
      )
    for (const environmentId of ["env-7", "__none__"]) {
      expect(worktree(1, environmentId)).toBe("dir:/wt/1/app")
      expect(worktree(2, environmentId)).toBe("dir:/wt/2/app")
    }
    // One directory is one slot, whichever environment each conversation picked.
    expect(worktree(1, "env-7")).toBe(worktree(1, "__none__"))
  })

  it("keys a folder worked in over SSH by its machine and path", () => {
    const ssh = (profileId: string, remoteRoot: string) =>
      ctx({
        location: "local",
        projectRoot: "",
        workspaceBinding: { kind: "ssh", profileId, remoteRoot },
      })
    expect(slotKeyForBinding(ssh("box", "/srv/app"))).toBe("ssh:box:/srv/app")
    expect(slotKeyForBinding(ssh("box", "/srv/app/"))).toBe("ssh:box:/srv/app")
    expect(slotKeyForBinding(ssh("other", "/srv/app"))).toBe("ssh:other:/srv/app")
    // The folder is not on this machine, whatever a local default resolves to.
    expect(
      slotKeyForTurn({ executionContext: ssh("box", "/srv/app"), effectiveCwd: "/home/me" })
    ).toBe(slotKeyForSshFolder({ profileId: "box", remoteRoot: "/srv/app" }))
  })

  it("gives no slot to a conversation that mutates nothing shared", () => {
    // Inventing one would queue work that never conflicts.
    expect(slotKeyForBinding(null)).toBeUndefined()
    expect(slotKeyForBinding(undefined)).toBeUndefined()
    expect(slotKeyForBinding(ctx({ workspaceBinding: { kind: "project" } }))).toBeUndefined()
  })

  it("gives no slot when a managed workspace is unavailable", () => {
    expect(
      slotKeyForBinding(
        ctx({
          workspaceBinding: { kind: "managed" },
          managedWorkspace: { availability: "missing" },
        })
      )
    ).toBeUndefined()
  })

  it("treats a path and its trailing-slash spelling as one slot", () => {
    // Two spellings would be two slots that fail to exclude each other.
    expect(slotKeyForPath("/repos/app/")).toBe(slotKeyForPath("/repos/app"))
  })

  it("matches Windows paths whatever their case and separators", () => {
    expect(slotKeyForPath("C:\\Repos\\App")).toBe(slotKeyForPath("c:\\repos\\app"))
    expect(slotKeyForPath("C:\\Repos\\App")).toBe(slotKeyForPath("c:/repos/app/"))
  })

  it("keeps POSIX paths case-sensitive", () => {
    expect(slotKeyForPath("/Repos/App")).not.toBe(slotKeyForPath("/repos/app"))
  })

  it("has no slot for a blank path", () => {
    expect(slotKeyForPath("")).toBeUndefined()
    expect(slotKeyForPath("   ")).toBeUndefined()
    expect(slotKeyForPath(null)).toBeUndefined()
  })
})

describe("slotKeyForTurn", () => {
  it("serializes two plain conversations that share a workspace root", () => {
    // The headline case, and the one the binding-only key missed entirely:
    // neither conversation has an execution binding, yet both run in the
    // workspace's primary root.
    const a = slotKeyForTurn({ effectiveCwd: "/repos/app" })
    const b = slotKeyForTurn({ effectiveCwd: "/repos/app" })
    expect(a).toBe("dir:/repos/app")
    expect(b).toBe(a)
  })

  it("follows a per-session working dir over the binding it sits above", () => {
    // `workingDir` outranks the binding in `resolveEffectiveCwd`, so the slot
    // has to name it too — otherwise the turn guards a tree it never touches
    // and leaves the one it does touch unprotected.
    expect(
      slotKeyForTurn({
        executionContext: ctx({ projectRoot: "/repos/b", workspaceBinding: { kind: "project" } }),
        effectiveCwd: "/repos/a",
      })
    ).toBe("dir:/repos/a")
  })

  it("has no slot when nothing resolves a directory", () => {
    expect(slotKeyForTurn({ effectiveCwd: null })).toBeUndefined()
    expect(slotKeyForTurn({})).toBeUndefined()
  })
})
