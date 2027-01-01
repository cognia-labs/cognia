jest.mock("@/lib/git/commands", () => ({
  gitStage: jest.fn(),
  gitUnstage: jest.fn(),
  gitDiscard: jest.fn(),
  gitDiscardPreview: jest.fn(),
  gitRecoveryRestore: jest.fn(),
  gitRecoveryDrop: jest.fn(),
  gitOperationCancel: jest.fn(),
  gitPushTarget: jest.fn(),
  gitCommit: jest.fn(),
  gitCheckoutBranch: jest.fn(),
  gitCreateBranch: jest.fn(),
  gitDeleteBranch: jest.fn(),
  gitRenameBranch: jest.fn(),
  gitFetch: jest.fn(),
  gitPull: jest.fn(),
  gitPush: jest.fn(),
  gitSync: jest.fn(),
  gitStashPush: jest.fn(),
  gitStashPop: jest.fn(),
  gitStashApply: jest.fn(),
  gitStashDrop: jest.fn(),
  gitResolveConflict: jest.fn(),
  gitIgnoreAdd: jest.fn(),
  gitMerge: jest.fn(),
  gitMergeAbort: jest.fn(),
  gitRestore: jest.fn(),
  gitCreateTag: jest.fn(),
  gitDeleteTag: jest.fn(),
  gitPushTag: jest.fn(),
  gitRemoteAdd: jest.fn(),
  gitRemoteRemove: jest.fn(),
  gitReset: jest.fn(),
  gitRebase: jest.fn(),
  gitCherryPick: jest.fn(),
  gitRevert: jest.fn(),
  gitSequencerContinue: jest.fn(),
  gitSequencerAbort: jest.fn(),
  gitInteractiveRebase: jest.fn(),
  gitInit: jest.fn(),
  gitSubmoduleUpdate: jest.fn(),
  gitLfsInstall: jest.fn(),
  gitLfsPull: jest.fn(),
  runGitUserAction: jest.fn((_command: string, operation: () => Promise<unknown>) => operation()),
  resolveGitOperationAvailability: jest.fn(() => ({ state: "available" })),
}))
jest.mock("sonner", () => ({
  toast: { error: jest.fn(), info: jest.fn(), success: jest.fn(), warning: jest.fn() },
}))

import { act, renderHook } from "@testing-library/react"
import { toast } from "sonner"
import * as commandsNs from "@/lib/git/commands"
import { useGitActions } from "./use-git-actions"
import { useGitStore } from "@/stores/git/git-store"

const commands = commandsNs as jest.Mocked<typeof commandsNs>
const toastErrorMock = toast.error as jest.Mock
const toastInfoMock = toast.info as jest.Mock
const toastSuccessMock = toast.success as jest.Mock
const refresh = jest.fn().mockResolvedValue(undefined)
/** The id a running network command can be asked about and stopped by. */
const operationId = expect.any(String) as unknown as string
const discarded = (paths: string[], recoveryId: string | null = null) => ({
  discarded: paths,
  failed: [],
  recoveryId,
})
const target = {
  remote: "fork",
  url: "https://example.com/fork.git",
  remoteId: "r1",
  branch: "main",
  sourceOid: "aaa",
  targetRef: "refs/heads/main",
  remoteOid: "bbb",
}

beforeEach(() => {
  Object.values(commands).forEach((m) => {
    if (typeof m === "function") (m as jest.Mock).mockReset().mockResolvedValue(undefined)
  })
  commands.runGitUserAction.mockImplementation((_command, operation) => operation())
  commands.resolveGitOperationAvailability.mockReturnValue({
    state: "available",
    reason: "local-host",
  })
  for (const shown of [toastErrorMock, toastInfoMock, toastSuccessMock]) shown.mockReset()
  commands.gitDiscard.mockResolvedValue(discarded([]))
  commands.gitSync.mockResolvedValue({ ahead: 0, behind: 0 })
  refresh.mockReset().mockResolvedValue(undefined)
  act(() => {
    useGitStore.setState({ rootDir: "/repo" })
    useGitStore.getState().setStatus({
      branch: "main",
      upstream: null,
      ahead: 0,
      behind: 0,
      staged: [],
      changes: [],
      merge: [],
      isRebasing: false,
      isMerging: false,
    })
  })
})

describe("useGitActions", () => {
  it("stage sets the op flag, calls backend, then refreshes", async () => {
    commands.gitStage.mockImplementation(async () => {
      expect(useGitStore.getState().ops.stage).toBe(true)
    })
    const { result } = renderHook(() => useGitActions(refresh))
    await act(async () => {
      await result.current.stage(["a.ts"])
    })
    expect(commands.gitStage).toHaveBeenCalledWith("/repo", ["a.ts"], undefined)
    expect(refresh).toHaveBeenCalled()
    expect(useGitStore.getState().ops.stage).toBe(false)
  })

  it("unstage sets its own op flag, not 'stage'", async () => {
    commands.gitUnstage.mockImplementation(async () => {
      expect(useGitStore.getState().ops.unstage).toBe(true)
      expect(useGitStore.getState().ops.stage).toBe(false)
    })
    const { result } = renderHook(() => useGitActions(refresh))
    await act(async () => {
      await result.current.unstage(["a.ts"])
    })
    expect(commands.gitUnstage).toHaveBeenCalledWith("/repo", ["a.ts"], undefined)
    expect(useGitStore.getState().ops.unstage).toBe(false)
  })

  it("restore sets its own op flag, not 'discard'", async () => {
    commands.gitRestore.mockImplementation(async () => {
      expect(useGitStore.getState().ops.restore).toBe(true)
      expect(useGitStore.getState().ops.discard).toBe(false)
    })
    const { result } = renderHook(() => useGitActions(refresh))
    await act(async () => {
      await result.current.restore(["a.ts"], { worktree: true, source: "HEAD~1" })
    })
    expect(commands.gitRestore).toHaveBeenCalledWith("/repo", ["a.ts"], {
      worktree: true,
      source: "HEAD~1",
    })
    expect(useGitStore.getState().ops.restore).toBe(false)
  })

  it("commit forwards flags and what it was confirmed against, and answers the commit", async () => {
    commands.gitCommit.mockResolvedValue("new-oid")
    const expected = { branch: "main", head: "aaa" }
    const { result } = renderHook(() => useGitActions(refresh))
    let outcome: unknown
    await act(async () => {
      outcome = await result.current.commit("msg", { amend: true, signoff: true, expected })
    })
    expect(commands.gitCommit).toHaveBeenCalledWith("/repo", "msg", true, true, expected, undefined)
    expect(outcome).toEqual({ error: null, value: "new-oid" })
  })

  it("keeps a chain in the repository it started in", async () => {
    let release!: () => void
    commands.gitStage.mockImplementation(() => new Promise<void>((resolve) => (release = resolve)))
    commands.gitCommit.mockResolvedValue("new-oid")
    const { result } = renderHook(() => useGitActions(refresh))
    const started = result.current
    await act(async () => {
      const chain = (async () => {
        await started.stage(["new"])
        await started.commit("A only")
        await started.push()
      })()
      await Promise.resolve()
      useGitStore.getState().setRootDir("/other")
      release()
      await chain
    })
    expect(commands.gitStage).toHaveBeenCalledWith("/repo", ["new"], undefined)
    expect(commands.gitCommit.mock.calls.map(([root]) => root)).toEqual(["/repo"])
    expect(commands.gitPush.mock.calls.map(([root]) => root)).toEqual(["/repo"])
  })

  it("says which repository failed once another one is on screen", async () => {
    commands.gitPush.mockRejectedValue({ kind: "authRequired", detail: "no creds" })
    const { result } = renderHook(() => useGitActions(refresh))
    const started = result.current
    await act(async () => {
      useGitStore.getState().setRootDir("/work/other")
      await started.push()
    })
    expect(toastErrorMock).toHaveBeenCalledWith(expect.stringContaining("no creds"), {
      description: expect.stringContaining("repo"),
    })
    // The other repository has nothing to do with it.
    expect(useGitStore.getState().lastError).toBeNull()
  })

  it("leaves a second run of the same kind busy when the first one ends", async () => {
    const releases: Array<() => void> = []
    commands.gitStage.mockImplementation(
      () => new Promise<void>((resolve) => releases.push(() => resolve()))
    )
    const { result } = renderHook(() => useGitActions(refresh))
    await act(async () => {
      const first = result.current.stage(["a"])
      const second = result.current.stage(["b"])
      await Promise.resolve()
      releases[0]()
      await first
      expect(useGitStore.getState().ops.stage).toBe(true)
      releases[1]()
      await second
    })
    expect(useGitStore.getState().ops.stage).toBe(false)
  })

  it.each([
    ["identityRequired", "Author identity unknown"],
    ["signingFailed", "gpg: no secret key"],
  ])("leaves %s to the commit UI, without a generic failure toast", async (kind, detail) => {
    commands.gitCommit.mockRejectedValue({ kind, detail })
    const { result } = renderHook(() => useGitActions(refresh))

    let failure: Awaited<ReturnType<typeof result.current.commit>> | undefined
    await act(async () => {
      failure = await result.current.commit("feat: identity")
    })

    expect(failure?.error).toEqual({ kind, detail })
    expect(toastErrorMock).not.toHaveBeenCalled()
  })

  it("push sends the branch, the flags and the confirmed target as given", async () => {
    commands.gitPush.mockResolvedValue({ target, upToDate: false })
    const { result } = renderHook(() => useGitActions(refresh))
    let outcome: unknown
    await act(async () => {
      outcome = await result.current.push({ branch: "main", setUpstream: true })
      await result.current.push({ forceWithLease: true, target })
    })
    expect(outcome).toEqual({ error: null, value: { target, upToDate: false } })
    expect(commands.gitPush.mock.calls).toEqual([
      ["/repo", expect.objectContaining({ branch: "main", setUpstream: true, operationId })],
      ["/repo", expect.objectContaining({ forceWithLease: true, target, operationId })],
    ])
    expect(commands.gitPushTarget).not.toHaveBeenCalled()
  })

  it("pushes a commit only while the branch is still at it", async () => {
    commands.gitPushTarget.mockResolvedValue(target)
    const { result } = renderHook(() => useGitActions(refresh))
    await act(async () => {
      await result.current.push({ branch: "main", source: "aaa" })
    })
    expect(commands.gitPush).toHaveBeenCalledWith("/repo", expect.objectContaining({ target }))

    commands.gitPush.mockClear()
    commands.gitPushTarget.mockResolvedValue({ ...target, sourceOid: "someone-elses" })
    let outcome: Awaited<ReturnType<typeof result.current.push>> | undefined
    await act(async () => {
      outcome = await result.current.push({ branch: "main", source: "aaa" })
    })
    expect(commands.gitPush).not.toHaveBeenCalled()
    expect(outcome?.error?.kind).toBe("targetChanged")
    expect(toastErrorMock).toHaveBeenCalled()
  })

  it("pull threads the rebase option", async () => {
    const { result } = renderHook(() => useGitActions(refresh))
    await act(async () => {
      await result.current.pull({ rebase: true })
    })
    expect(commands.gitPull).toHaveBeenCalledWith("/repo", { rebase: true, operationId })
  })

  it("fetch threads the prune option", async () => {
    const { result } = renderHook(() => useGitActions(refresh))
    await act(async () => {
      await result.current.fetch({ prune: true })
    })
    expect(commands.gitFetch).toHaveBeenCalledWith("/repo", undefined, true, undefined, {
      operationId,
    })
  })

  it("stops a running operation by the id it was started with", async () => {
    let fail!: (error: unknown) => void
    commands.gitFetch.mockImplementation(
      () => new Promise<void>((_resolve, reject) => (fail = reject))
    )
    commands.gitOperationCancel.mockResolvedValue(true)
    const { result } = renderHook(() => useGitActions(refresh))
    await act(async () => {
      const fetching = result.current.fetch()
      await Promise.resolve()
      const [running] = useGitStore.getState().running
      expect(running).toMatchObject({ op: "fetch", rootDir: "/repo" })
      await result.current.stopOperation(running.id)
      expect(commands.gitOperationCancel).toHaveBeenCalledWith("/repo", running.id)
      expect(commands.gitFetch.mock.calls[0][4]).toEqual({ operationId: running.id })
      // Stopping was asked for, so it is told as news and not as a failure.
      fail({ kind: "cancelled" })
      expect(await fetching).toEqual({ kind: "cancelled" })
    })
    expect(toastInfoMock).toHaveBeenCalled()
    expect(toastErrorMock).not.toHaveBeenCalled()
    expect(useGitStore.getState().ops.fetch).toBe(false)
  })

  it("records error + toasts on failure, still resets the op flag", async () => {
    commands.gitPush.mockRejectedValue({ kind: "authRequired", detail: "no creds" })
    const { result } = renderHook(() => useGitActions(refresh))
    let failure: Awaited<ReturnType<typeof result.current.push>> | undefined
    await act(async () => {
      failure = await result.current.push()
    })
    expect(failure?.error).toEqual({ kind: "authRequired", detail: "no creds" })
    // What failed may have got part of the way, so the panel reads again.
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(useGitStore.getState().lastError).toEqual({ op: "push", message: "no creds" })
    expect(toastErrorMock).toHaveBeenCalled()
    expect(useGitStore.getState().ops.push).toBe(false)
  })

  it("reports refresh failure separately after a successful mutation", async () => {
    refresh.mockRejectedValue(new Error("refresh offline"))
    const { result } = renderHook(() => useGitActions(refresh))

    let failure: Awaited<ReturnType<typeof result.current.stage>> | undefined
    await act(async () => {
      failure = await result.current.stage(["a.ts"])
    })

    expect(commands.gitStage).toHaveBeenCalled()
    expect(failure).toBeNull()
    expect(useGitStore.getState().lastError).toBeNull()
    expect(toastErrorMock).toHaveBeenCalledWith(
      "Repository changed, but its status could not refresh"
    )
  })

  it("toasts instead of silently no-opping when no repo is bound", async () => {
    act(() => useGitStore.setState({ rootDir: null }))
    const { result } = renderHook(() => useGitActions(refresh))
    await act(async () => {
      await result.current.fetch()
    })
    expect(commands.gitFetch).not.toHaveBeenCalled()
    expect(toastErrorMock).toHaveBeenCalled()
  })

  it("merge runs under the sequence op and forwards the branch", async () => {
    commands.gitMerge.mockImplementation(async () => {
      expect(useGitStore.getState().ops.sequence).toBe(true)
    })
    const { result } = renderHook(() => useGitActions(refresh))
    await act(async () => {
      await result.current.merge("feature")
    })
    expect(commands.gitMerge).toHaveBeenCalledWith("/repo", "feature")
    expect(refresh).toHaveBeenCalled()
    expect(useGitStore.getState().ops.sequence).toBe(false)
  })

  it("init runs under its own op, refreshes onto the new repository, and toasts a failure", async () => {
    commands.gitInit.mockImplementation(async () => {
      expect(useGitStore.getState().ops.init).toBe(true)
    })
    const { result } = renderHook(() => useGitActions(refresh))
    await act(async () => {
      await result.current.init()
    })
    expect(commands.runGitUserAction).toHaveBeenCalledWith("git_init", expect.any(Function))
    expect(commands.gitInit).toHaveBeenCalledWith("/repo")
    expect(refresh).toHaveBeenCalled()
    expect(useGitStore.getState().ops.init).toBe(false)

    commands.gitInit.mockRejectedValueOnce({ kind: "commandFailed", detail: "permission denied" })
    let failure: unknown
    await act(async () => {
      failure = await result.current.init()
    })
    expect(failure).toEqual({ kind: "commandFailed", detail: "permission denied" })
    expect(toastErrorMock).toHaveBeenCalledWith(expect.stringContaining("permission denied"), {})
  })

  it("ignorePath runs under the ignore op and names a path, not a pattern", async () => {
    commands.gitIgnoreAdd.mockImplementation(async () => {
      expect(useGitStore.getState().ops.ignore).toBe(true)
    })
    const { result } = renderHook(() => useGitActions(refresh))
    await act(async () => {
      await result.current.ignorePath("a[1].txt")
    })
    expect(commands.gitIgnoreAdd).toHaveBeenCalledWith("/repo", "a[1].txt", { isPath: true })
    expect(useGitStore.getState().ops.ignore).toBe(false)
  })

  it("resolveConflict forwards resolution", async () => {
    const { result } = renderHook(() => useGitActions(refresh))
    await act(async () => {
      await result.current.resolveConflict("a", { side: "ours" })
    })
    expect(commands.gitResolveConflict).toHaveBeenCalledWith("/repo", "a", { side: "ours" })
  })

  it("forwards the remaining thin wrappers to their commands", async () => {
    const expected = { branch: "main", head: "aaa" }
    const { result } = renderHook(() => useGitActions(refresh))
    await act(async () => {
      await result.current.checkout("dev")
      await result.current.checkout("abc", { detach: true })
      await result.current.createBranch("b", true, "abc")
      await result.current.deleteBranch("b", true, { expectedOid: "tip" })
      await result.current.renameBranch("b2", "b")
      await result.current.sync()
      await result.current.stashPush({ message: "wip" })
      await result.current.stashPop(0, "oid-0")
      await result.current.stashApply(1, "oid-1")
      await result.current.stashDrop(2, "oid-2")
      await result.current.mergeAbort()
      await result.current.remoteAdd("origin", "https://e.com/r.git")
      await result.current.remoteRemove("origin")
      await result.current.createTag("v1", "msg", "abc")
      await result.current.deleteTag("v1")
      await result.current.pushTag("v1", "upstream")
      await result.current.reset("soft", "HEAD~1", { expected })
      await result.current.rebase("main")
      await result.current.cherryPick("abc")
      await result.current.revert("abc")
      await result.current.sequencerContinue()
      await result.current.sequencerAbort()
      await result.current.interactiveRebase("base", [], { expected, expectedBase: "base-oid" })
      await result.current.dropRecovery("1")
      await result.current.updateSubmodules(["lib"], "latest", { syncUrl: true })
      await result.current.lfsInstall()
      await result.current.lfsPull()
      await result.current.lfsPull(["a.psd"])
    })
    expect(commands.gitCheckoutBranch.mock.calls).toEqual([
      ["/repo", "dev", { detach: undefined }],
      ["/repo", "abc", { detach: true }],
    ])
    expect(commands.gitCreateBranch).toHaveBeenCalledWith("/repo", "b", true, "abc")
    expect(commands.gitDeleteBranch).toHaveBeenCalledWith("/repo", "b", true, "tip")
    expect(commands.gitRenameBranch).toHaveBeenCalledWith("/repo", "b2", "b")
    expect(commands.gitSync).toHaveBeenCalledWith("/repo", { operationId })
    expect(commands.gitStashPush).toHaveBeenCalledWith("/repo", { message: "wip" })
    expect(commands.gitStashPop).toHaveBeenCalledWith("/repo", 0, "oid-0")
    expect(commands.gitStashApply).toHaveBeenCalledWith("/repo", 1, "oid-1")
    expect(commands.gitStashDrop).toHaveBeenCalledWith("/repo", 2, "oid-2")
    expect(commands.gitMergeAbort).toHaveBeenCalledWith("/repo")
    expect(commands.gitRemoteAdd).toHaveBeenCalledWith("/repo", "origin", "https://e.com/r.git")
    expect(commands.gitRemoteRemove).toHaveBeenCalledWith("/repo", "origin")
    expect(commands.gitCreateTag).toHaveBeenCalledWith("/repo", "v1", "msg", "abc")
    expect(commands.gitDeleteTag).toHaveBeenCalledWith("/repo", "v1")
    expect(commands.gitPushTag).toHaveBeenCalledWith("/repo", "v1", "upstream")
    expect(commands.gitReset).toHaveBeenCalledWith("/repo", "soft", "HEAD~1", { expected })
    expect(commands.gitRebase).toHaveBeenCalledWith("/repo", "main")
    expect(commands.gitCherryPick).toHaveBeenCalledWith("/repo", "abc")
    expect(commands.gitRevert).toHaveBeenCalledWith("/repo", "abc")
    expect(commands.gitSequencerContinue).toHaveBeenCalledWith("/repo")
    expect(commands.gitSequencerAbort).toHaveBeenCalledWith("/repo")
    expect(commands.gitInteractiveRebase).toHaveBeenCalledWith("/repo", "base", [], {
      expected,
      expectedBase: "base-oid",
    })
    expect(commands.gitRecoveryDrop).toHaveBeenCalledWith("/repo", "1")
    expect(commands.gitSubmoduleUpdate).toHaveBeenCalledWith("/repo", ["lib"], "latest", {
      syncUrl: true,
      operationId,
    })
    expect(commands.gitLfsInstall).toHaveBeenCalledWith("/repo")
    expect(commands.gitLfsPull.mock.calls).toEqual([
      ["/repo", { operationId }],
      ["/repo", { paths: ["a.psd"], operationId }],
    ])
  })

  it("discards what was shown and offers to put it back", async () => {
    const preview = {
      expected: { branch: "main", head: "aaa" },
      targets: [{ path: "a.ts", tracked: true, stamp: "1" }],
    }
    commands.gitDiscardPreview.mockResolvedValue(preview)
    commands.gitDiscard.mockResolvedValue(discarded(["a.ts"], "42"))
    commands.gitRecoveryRestore.mockResolvedValue({ restored: ["a.ts"], skipped: [] })
    const { result } = renderHook(() => useGitActions(refresh))
    await act(async () => {
      const shown = await result.current.previewDiscard(["a.ts"])
      expect(shown.value).toEqual(preview)
      await result.current.discard(["a.ts"], { confirmed: preview })
    })
    expect(commands.gitDiscard).toHaveBeenCalledWith("/repo", ["a.ts"], {
      hunkPatch: undefined,
      confirmed: preview,
    })
    const [, { action }] = toastSuccessMock.mock.calls[0]
    await act(async () => action.onClick())
    expect(commands.gitRecoveryRestore).toHaveBeenCalledWith("/repo", "42", undefined)
  })

  it("names the files a discard could not take", async () => {
    commands.gitDiscard.mockResolvedValue({
      discarded: ["a.ts"],
      failed: [{ path: "b.ts", error: "busy" }],
      recoveryId: "42",
    })
    const { result } = renderHook(() => useGitActions(refresh))
    let failure: unknown
    await act(async () => {
      failure = await result.current.discard(["a.ts", "b.ts"])
    })
    expect(failure).toEqual({ kind: "commandFailed", detail: "b.ts: busy" })
    expect(toastErrorMock).toHaveBeenCalledWith(expect.any(String), {
      description: "b.ts: busy",
      action: expect.anything(),
    })
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it("refreshes and surfaces staged error when sync pulls but fails to push", async () => {
    commands.gitSync.mockResolvedValue({
      ahead: 1,
      behind: 0,
      pulled: true,
      pushed: false,
      pushError: "remote rejected",
    })
    const { result } = renderHook(() => useGitActions(refresh))
    let failure: Awaited<ReturnType<typeof result.current.sync>> | undefined
    await act(async () => {
      failure = await result.current.sync()
    })
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(failure).toEqual({ kind: "commandFailed", detail: "remote rejected" })
    expect(useGitStore.getState().lastError).toEqual({ op: "sync", message: "remote rejected" })
    expect(toastErrorMock).toHaveBeenCalled()
  })

  it("refuses a confirmed mutation when the active repository changed", async () => {
    const { result } = renderHook(() => useGitActions(refresh))
    let failure: Awaited<ReturnType<typeof result.current.discard>> | undefined
    act(() => useGitStore.setState({ rootDir: "/other-repo" }))
    await act(async () => {
      failure = await result.current.discard(["a.ts"], { expectedRootDir: "/repo" })
    })
    expect(commands.gitDiscard).not.toHaveBeenCalled()
    expect(failure?.kind).toBe("commandFailed")
    expect(toastErrorMock).toHaveBeenCalled()
  })

  it("says that what was confirmed has changed", async () => {
    commands.gitReset.mockRejectedValue({ kind: "targetChanged", detail: "HEAD moved" })
    const { result } = renderHook(() => useGitActions(refresh))
    await act(async () => {
      await result.current.reset("hard", "abc", { expected: { branch: "main", head: "aaa" } })
    })
    expect(toastErrorMock).toHaveBeenCalledWith(
      "This changed after you looked at it, so nothing was done. Check it and try again.",
      {}
    )
  })

  it("refreshes status when a sequencer operation fails with mergeConflict", async () => {
    commands.gitInteractiveRebase.mockRejectedValueOnce({
      kind: "mergeConflict",
      detail: "conflict in a.ts",
    })
    const { result } = renderHook(() => useGitActions(refresh))
    let failure: Awaited<ReturnType<typeof result.current.interactiveRebase>> | undefined
    await act(async () => {
      failure = await result.current.interactiveRebase("base", [])
    })
    expect(failure).toEqual({ kind: "mergeConflict", detail: "conflict in a.ts" })
    expect(refresh).toHaveBeenCalledTimes(1)
  })
})
