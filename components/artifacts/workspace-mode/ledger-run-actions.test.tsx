/** @jest-environment jsdom */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}))

jest.mock("sonner", () => ({
  toast: {
    success: jest.fn(),
    error: jest.fn(),
  },
}))

jest.mock("@/lib/task-workspace/client", () => ({
  applyTaskWorkspace: jest.fn(),
  exportTaskResourceManifest: jest.fn(),
  getTaskWorkspace: jest.fn(),
  pinTaskWorkspace: jest.fn(),
  resolveTaskWorkspaceConflict: jest.fn(),
  undoTaskWorkspace: jest.fn(),
  uploadTaskResource: jest.fn(),
}))

import { toast } from "sonner"

import {
  applyTaskWorkspace,
  exportTaskResourceManifest,
  getTaskWorkspace,
  pinTaskWorkspace,
  resolveTaskWorkspaceConflict,
  undoTaskWorkspace,
  uploadTaskResource,
} from "@/lib/task-workspace/client"
import { undoUnavailableKey } from "@/lib/task-workspace/irreversible-reason"
import type { ApplyOutcome, PatchSet, TaskWorkspace } from "@/lib/task-workspace/types"

import {
  applyLedgerSelection,
  isCapacityRefusal,
  LEDGER_CAPACITY_REFUSAL,
  LedgerRunActions,
  ledgerRunOperations,
  type LedgerRunRef,
} from "./ledger-run-actions"

const applyMock = jest.mocked(applyTaskWorkspace)
const undoMock = jest.mocked(undoTaskWorkspace)
const resolveMock = jest.mocked(resolveTaskWorkspaceConflict)
const getWorkspaceMock = jest.mocked(getTaskWorkspace)
const pinWorkspaceMock = jest.mocked(pinTaskWorkspace)
const exportManifestMock = jest.mocked(exportTaskResourceManifest)
const uploadMock = jest.mocked(uploadTaskResource)
const toastSuccessMock = jest.mocked(toast.success)
const toastErrorMock = jest.mocked(toast.error)

function makePatch(over: Partial<PatchSet> = {}): PatchSet {
  return {
    patchId: "patch-1",
    taskId: "task-1",
    runId: "run-1",
    state: "ready",
    baseRevision: 1,
    appliedRevision: null,
    reversible: true,
    files: [
      {
        path: "src/a.ts",
        origin: "agent",
        oldPath: null,
        kind: "modified",
        resourceKind: "file",
        beforeHash: "a0",
        afterHash: "a1",
        beforeMode: 0o644,
        afterMode: 0o644,
        binary: false,
        hunks: [],
      },
    ],
    createdAt: 100,
    ...over,
  }
}

function makeWorkspace(over: Partial<TaskWorkspace> = {}): TaskWorkspace {
  return {
    taskId: "task-1",
    sessionId: "s1",
    workspaceRoot: "/repo",
    state: "applied",
    revision: 1,
    createdAt: 100,
    expiresAt: 1000,
    pinned: false,
    ...over,
  }
}

const okOutcome: ApplyOutcome = { state: "applied", revision: 2, conflicts: [] }
const runRef: LedgerRunRef = {
  runId: "run-1",
  taskId: "task-1",
  workspaceRoot: "/repo/app",
  origin: { kind: "remote", hostId: "host-a" },
}

describe("ledgerRunOperations, undoUnavailableKey, and applyLedgerSelection", () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it("maps patch state to available whole-run operations", () => {
    expect(ledgerRunOperations(null)).toEqual({
      undo: false,
      apply: false,
      reapply: false,
      applyRemaining: false,
      resolve: false,
      conflictOperation: "apply",
    })
    expect(ledgerRunOperations(makePatch({ state: "applied" }))).toEqual({
      undo: true,
      apply: false,
      reapply: false,
      applyRemaining: false,
      resolve: false,
      conflictOperation: "apply",
    })
    expect(ledgerRunOperations(makePatch({ state: "ready" }))).toEqual({
      undo: false,
      apply: true,
      reapply: false,
      applyRemaining: false,
      resolve: false,
      conflictOperation: "apply",
    })
    expect(
      ledgerRunOperations(makePatch({ state: "conflict", conflictOperation: "undo" }))
    ).toEqual({
      undo: false,
      apply: false,
      reapply: false,
      applyRemaining: false,
      resolve: true,
      conflictOperation: "undo",
    })
    expect(ledgerRunOperations(makePatch({ state: "reverted" }))).toEqual({
      undo: false,
      apply: true,
      reapply: true,
      applyRemaining: false,
      resolve: false,
      conflictOperation: "apply",
    })
  })

  it("resolves undoUnavailableKey for reversible patches and every irreversible reason", () => {
    expect(undoUnavailableKey(null)).toBeNull()
    expect(undoUnavailableKey(undefined)).toBeNull()
    expect(undoUnavailableKey({ reversible: true })).toBeNull()
    expect(undoUnavailableKey({ reversible: false, irreversibleReason: "capacity" })).toBe(
      "undoUnavailableIrreversible"
    )
    expect(undoUnavailableKey({ reversible: false, irreversibleReason: "stopUnproven" })).toBe(
      "undoUnavailableStopUnproven"
    )
    expect(undoUnavailableKey({ reversible: false, irreversibleReason: "overlap" })).toBe(
      "undoUnavailableOverlap"
    )
    expect(undoUnavailableKey({ reversible: false, irreversibleReason: "pathUnsupported" })).toBe(
      "undoUnavailablePathUnsupported"
    )
    expect(undoUnavailableKey({ reversible: false, irreversibleReason: "fidelityUnknown" })).toBe(
      "undoUnavailableFidelityUnknown"
    )
    expect(undoUnavailableKey({ reversible: false, irreversibleReason: null })).toBe(
      "undoUnavailableUnknownReason"
    )
    expect(undoUnavailableKey({ reversible: false })).toBe("undoUnavailableUnknownReason")
  })

  it("detects capacity refusals and prompts once before retrying irreversible apply", async () => {
    expect(isCapacityRefusal(new Error(`${LEDGER_CAPACITY_REFUSAL} 120MB`))).toBe(true)
    expect(isCapacityRefusal("other error")).toBe(false)

    // Happy path: applies reversibly without prompting.
    const confirm = jest.fn<Promise<boolean>, []>()
    applyMock.mockResolvedValueOnce(okOutcome)
    await expect(
      applyLedgerSelection(runRef, [{ path: "src/a.ts", hunkIds: [] }], confirm)
    ).resolves.toEqual(okOutcome)
    expect(applyMock).toHaveBeenCalledWith(
      "run-1",
      [{ path: "src/a.ts", hunkIds: [] }],
      false,
      runRef.origin
    )
    expect(confirm).not.toHaveBeenCalled()

    // Non-capacity failure rethrows immediately without prompting.
    applyMock.mockRejectedValueOnce(new Error("permission denied"))
    await expect(applyLedgerSelection(runRef, [], confirm)).rejects.toThrow("permission denied")
    expect(confirm).not.toHaveBeenCalled()

    // Capacity refusal + declined confirmation returns null without retry.
    applyMock.mockRejectedValueOnce(new Error(`${LEDGER_CAPACITY_REFUSAL} full`))
    confirm.mockResolvedValueOnce(false)
    await expect(applyLedgerSelection(runRef, [], confirm)).resolves.toBeNull()
    expect(confirm).toHaveBeenCalledTimes(1)

    // Capacity refusal + accepted confirmation retries with allowIrreversible=true.
    applyMock
      .mockRejectedValueOnce(new Error(`${LEDGER_CAPACITY_REFUSAL} full`))
      .mockResolvedValueOnce(okOutcome)
    confirm.mockResolvedValueOnce(true)
    await expect(applyLedgerSelection(runRef, [], confirm)).resolves.toEqual(okOutcome)
    expect(applyMock).toHaveBeenLastCalledWith("run-1", [], true, runRef.origin)
  })
})

describe("LedgerRunActions", () => {
  let createObjectURLMock: jest.Mock
  let revokeObjectURLMock: jest.Mock
  let anchorClickSpy: jest.SpyInstance

  beforeEach(() => {
    jest.clearAllMocks()
    createObjectURLMock = jest.fn(() => "blob:manifest")
    revokeObjectURLMock = jest.fn()
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: createObjectURLMock,
    })
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: revokeObjectURLMock,
    })
    anchorClickSpy = jest.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
    getWorkspaceMock.mockResolvedValue(makeWorkspace({ pinned: false }))
    pinWorkspaceMock.mockImplementation(async (taskId, pinned) => makeWorkspace({ taskId, pinned }))
    applyMock.mockResolvedValue(okOutcome)
    undoMock.mockResolvedValue({ state: "reverted", revision: 3, conflicts: [] })
    resolveMock.mockResolvedValue(okOutcome)
    exportManifestMock.mockResolvedValue({
      schemaVersion: 1,
      exportedAt: 100,
      task: makeWorkspace(),
      runs: [],
      resources: [],
      events: [],
      summaries: [],
    })
    uploadMock.mockResolvedValue("sha256")
  })

  afterEach(() => {
    anchorClickSpy.mockRestore()
  })

  it("applies a ready run, supports irreversible confirmation dialog, and reports conflicts", async () => {
    const user = userEvent.setup()
    const onChanged = jest.fn()
    const patch = makePatch({ state: "ready" })

    render(<LedgerRunActions run={runRef} patch={patch} showRoot={true} onChanged={onChanged} />)

    expect(screen.getByText("/repo/app")).toBeInTheDocument()
    expect(screen.getByText("state.ready")).toBeInTheDocument()

    // Capacity refusal opens confirmation dialog; confirming retries with allowIrreversible=true.
    applyMock
      .mockRejectedValueOnce(new Error(`${LEDGER_CAPACITY_REFUSAL} quota`))
      .mockResolvedValueOnce({
        state: "conflict",
        revision: 2,
        conflicts: [{ path: "src/a.ts", reason: "diverged" }],
      })

    await user.click(screen.getByRole("button", { name: "applyAll" }))
    const dialog = await screen.findByRole("alertdialog")
    expect(dialog).toHaveTextContent("irreversibleApplyConfirmTitle")
    await user.click(within(dialog).getByRole("button", { name: "irreversibleApplyConfirmAction" }))

    await waitFor(() =>
      expect(applyMock).toHaveBeenLastCalledWith("run-1", [], true, runRef.origin)
    )
    expect(toastErrorMock).toHaveBeenCalledWith('conflicted:{"count":1}', {
      description: "src/a.ts",
    })
    expect(onChanged).toHaveBeenCalledTimes(1)
  })

  it("prompts with user and unattributed file counts before undoing an applied run", async () => {
    const user = userEvent.setup()
    const onChanged = jest.fn()
    const patch = makePatch({
      state: "applied",
      appliedSelection: [
        { path: "src/agent.ts", hunkIds: [] },
        { path: "notes/user.md", hunkIds: [] },
        { path: "mystery.txt", hunkIds: [] },
      ],
      files: [
        {
          path: "src/agent.ts",
          origin: "agent",
          oldPath: null,
          kind: "modified",
          resourceKind: "file",
          beforeHash: "1",
          afterHash: "2",
          beforeMode: null,
          afterMode: null,
          binary: false,
          hunks: [],
        },
        {
          path: "notes/user.md",
          origin: "user",
          oldPath: null,
          kind: "modified",
          resourceKind: "file",
          beforeHash: "1",
          afterHash: "2",
          beforeMode: null,
          afterMode: null,
          binary: false,
          hunks: [],
        },
        {
          path: "mystery.txt",
          origin: undefined,
          oldPath: null,
          kind: "created",
          resourceKind: "file",
          beforeHash: null,
          afterHash: "3",
          beforeMode: null,
          afterMode: null,
          binary: false,
          hunks: [],
        },
        {
          path: "not-applied.ts",
          origin: "user",
          oldPath: null,
          kind: "modified",
          resourceKind: "file",
          beforeHash: "1",
          afterHash: "2",
          beforeMode: null,
          afterMode: null,
          binary: false,
          hunks: [],
        },
      ],
    })

    render(<LedgerRunActions run={runRef} patch={patch} onChanged={onChanged} />)

    // Cancel first -> undo is NOT called.
    await user.click(screen.getByRole("button", { name: "undoRun" }))
    const firstDialog = await screen.findByRole("alertdialog")
    expect(firstDialog).toHaveTextContent('undoConfirmDescription:{"count":3}')
    expect(firstDialog).toHaveTextContent('undoUserFiles:{"count":1}')
    expect(firstDialog).toHaveTextContent('undoUnattributedFiles:{"count":1}')
    expect(firstDialog).toHaveTextContent("src/agent.ts")
    expect(firstDialog).toHaveTextContent("notes/user.md")
    expect(firstDialog).toHaveTextContent("mystery.txt")
    expect(firstDialog).not.toHaveTextContent("not-applied.ts")
    await user.click(within(firstDialog).getByRole("button", { name: "cancel" }))
    expect(undoMock).not.toHaveBeenCalled()
    expect(onChanged).not.toHaveBeenCalled()

    // Confirm second time -> defaults to attributed agent file only (A03), excluding user/unknown.
    await user.click(screen.getByRole("button", { name: "undoRun" }))
    const secondDialog = await screen.findByRole("alertdialog")
    expect(within(secondDialog).getByTestId("ledger-undo-file-src/agent.ts")).toHaveAttribute(
      "data-state",
      "checked"
    )
    expect(within(secondDialog).getByTestId("ledger-undo-file-notes/user.md")).toHaveAttribute(
      "data-state",
      "unchecked"
    )
    expect(within(secondDialog).getByTestId("ledger-undo-file-mystery.txt")).toHaveAttribute(
      "data-state",
      "unchecked"
    )
    await user.click(within(secondDialog).getByRole("button", { name: "undoConfirmAction" }))

    await waitFor(() =>
      expect(undoMock).toHaveBeenCalledWith("run-1", runRef.origin, [
        { path: "src/agent.ts", hunkIds: [] },
      ])
    )
    expect(toastSuccessMock).toHaveBeenCalledWith('undone:{"count":1}')
    expect(onChanged).toHaveBeenCalledTimes(1)

    // User can explicitly opt into an unattributed file via its checkbox.
    undoMock.mockClear()
    await user.click(screen.getByRole("button", { name: "undoRun" }))
    const thirdDialog = await screen.findByRole("alertdialog")
    await user.click(within(thirdDialog).getByTestId("ledger-undo-file-mystery.txt"))
    await user.click(within(thirdDialog).getByRole("button", { name: "undoConfirmAction" }))
    await waitFor(() =>
      expect(undoMock).toHaveBeenCalledWith("run-1", runRef.origin, [
        { path: "src/agent.ts", hunkIds: [] },
        { path: "mystery.txt", hunkIds: [] },
      ])
    )
  })

  it("preserves conflict selection (A02) and shows forceRevert for undo conflicts (A01)", async () => {
    const user = userEvent.setup()
    const onChanged = jest.fn()
    const conflictSelection = [{ path: "src/a.ts", hunkIds: [] }]
    render(
      <LedgerRunActions
        run={runRef}
        patch={makePatch({
          state: "conflict",
          conflictOperation: "undo",
          conflictSelection,
        })}
        onChanged={onChanged}
      />
    )

    const forceRevertBtn = screen.getByRole("button", { name: "forceRevert" })
    await user.click(forceRevertBtn)
    await waitFor(() =>
      expect(resolveMock).toHaveBeenCalledWith(
        "run-1",
        "applyTask",
        conflictSelection,
        false,
        runRef.origin,
        "undo"
      )
    )
  })

  it("offers reapplyAll on a reverted patch (A06)", async () => {
    const user = userEvent.setup()
    const onChanged = jest.fn()
    render(
      <LedgerRunActions
        run={runRef}
        patch={makePatch({ state: "reverted", appliedFiles: [] })}
        onChanged={onChanged}
      />
    )

    await user.click(screen.getByRole("button", { name: "reapplyAll" }))
    await waitFor(() => expect(applyMock).toHaveBeenCalledWith("run-1", [], false, runRef.origin))
  })

  it("disables Undo and shows the reason when an applied run is not reversible", async () => {
    const patch = makePatch({
      state: "applied",
      reversible: false,
      irreversibleReason: "overlap",
    })
    render(<LedgerRunActions run={runRef} patch={patch} onChanged={jest.fn()} />)
    await waitFor(() => expect(getWorkspaceMock).toHaveBeenCalledWith("task-1", runRef.origin))

    const undoBtn = screen.getByRole("button", { name: "undoRun" })
    expect(undoBtn).toBeDisabled()
    expect(undoBtn).toHaveAttribute("title", "undoUnavailableOverlap")
    expect(screen.getByText("undoUnavailableOverlap")).toBeInTheDocument()
  })

  it.each([
    ["retryMerge", "retryMerge"],
    ["conflictApplyTask", "applyTask"],
    ["conflictKeepCurrent", "keepCurrent"],
  ] as const)("resolves a conflict with %s (%s)", async (buttonLabel, resolution) => {
    const user = userEvent.setup()
    const onChanged = jest.fn()
    render(
      <LedgerRunActions
        run={runRef}
        patch={makePatch({ state: "conflict" })}
        onChanged={onChanged}
      />
    )

    await user.click(screen.getByRole("button", { name: buttonLabel }))

    await waitFor(() =>
      expect(resolveMock).toHaveBeenCalledWith("run-1", resolution, [], false, runRef.origin)
    )
    expect(toastSuccessMock).toHaveBeenCalledWith("resolved")
    expect(onChanged).toHaveBeenCalledTimes(1)
  })

  it("toggles pin, exports manifest, and uploads files from the more-actions menu", async () => {
    const user = userEvent.setup()
    const onChanged = jest.fn()
    const taskRun: LedgerRunRef = {
      runId: "run-1",
      taskId: "task/1:a",
      workspaceRoot: "/repo",
    }
    getWorkspaceMock.mockResolvedValue(makeWorkspace({ taskId: "task/1:a", pinned: false }))

    render(
      <LedgerRunActions run={taskRun} patch={makePatch({ state: "ready" })} onChanged={onChanged} />
    )
    await waitFor(() => expect(getWorkspaceMock).toHaveBeenCalledWith("task/1:a", undefined))

    // Toggle pin false -> true.
    await user.click(screen.getByRole("button", { name: "moreActions" }))
    await user.click(await screen.findByRole("menuitem", { name: "pin" }))
    await waitFor(() => expect(pinWorkspaceMock).toHaveBeenCalledWith("task/1:a", true, undefined))

    // Re-open menu: now shows unpin and allows manifest export.
    await user.click(screen.getByRole("button", { name: "moreActions" }))
    expect(await screen.findByRole("menuitem", { name: "unpin" })).toBeInTheDocument()
    await user.click(screen.getByRole("menuitem", { name: "exportManifest" }))

    await waitFor(() =>
      expect(exportManifestMock).toHaveBeenCalledWith("task/1:a", "run-1", undefined)
    )
    expect(createObjectURLMock).toHaveBeenCalled()
    expect(anchorClickSpy).toHaveBeenCalledTimes(1)
    expect(revokeObjectURLMock).toHaveBeenCalledWith("blob:manifest")
    expect(onChanged).toHaveBeenCalledTimes(1)

    // Upload file via hidden input.
    const file = new File(["hello"], "notes.txt", { type: "text/plain" })
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [file] } })

    await waitFor(() =>
      expect(uploadMock).toHaveBeenCalledWith(
        "run-1",
        "notes.txt",
        file,
        false,
        expect.any(AbortSignal),
        undefined
      )
    )
  })

  it("forwards run.origin when loading workspace state, toggling pin, exporting manifest, and uploading files", async () => {
    const user = userEvent.setup()
    const onChanged = jest.fn()
    const origin = { kind: "remote" as const, hostId: "host-remote", accountId: "acct-1" }
    const remoteRun: LedgerRunRef = {
      runId: "run-remote",
      taskId: "task-remote",
      workspaceRoot: "/remote/repo",
      origin,
    }
    getWorkspaceMock.mockResolvedValue(makeWorkspace({ taskId: "task-remote", pinned: false }))

    const { rerender } = render(
      <LedgerRunActions
        run={remoteRun}
        patch={makePatch({ state: "ready" })}
        onChanged={onChanged}
      />
    )
    await waitFor(() => expect(getWorkspaceMock).toHaveBeenCalledWith("task-remote", origin))
    expect(getWorkspaceMock).toHaveBeenCalledTimes(1)

    // Re-rendering with a structurally identical origin must not spuriously refetch.
    rerender(
      <LedgerRunActions
        run={{ ...remoteRun, origin: { ...origin } }}
        patch={makePatch({ state: "ready" })}
        onChanged={onChanged}
      />
    )
    expect(getWorkspaceMock).toHaveBeenCalledTimes(1)

    // Toggle pin forwards origin.
    await user.click(screen.getByRole("button", { name: "moreActions" }))
    await user.click(await screen.findByRole("menuitem", { name: "pin" }))
    await waitFor(() => expect(pinWorkspaceMock).toHaveBeenCalledWith("task-remote", true, origin))

    // Export manifest forwards origin.
    await user.click(screen.getByRole("button", { name: "moreActions" }))
    await user.click(await screen.findByRole("menuitem", { name: "exportManifest" }))
    await waitFor(() =>
      expect(exportManifestMock).toHaveBeenCalledWith("task-remote", "run-remote", origin)
    )

    // Upload file forwards origin.
    const file = new File(["hello"], "notes.txt", { type: "text/plain" })
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [file] } })
    await waitFor(() =>
      expect(uploadMock).toHaveBeenCalledWith(
        "run-remote",
        "notes.txt",
        file,
        false,
        expect.any(AbortSignal),
        origin
      )
    )

    // Changing run.origin triggers a fresh getTaskWorkspace for the new Host.
    const otherOrigin = { kind: "remote" as const, hostId: "host-other", accountId: "acct-1" }
    rerender(
      <LedgerRunActions
        run={{ ...remoteRun, origin: otherOrigin }}
        patch={makePatch({ state: "ready" })}
        onChanged={onChanged}
      />
    )
    await waitFor(() => expect(getWorkspaceMock).toHaveBeenCalledWith("task-remote", otherOrigin))
    expect(getWorkspaceMock).toHaveBeenCalledTimes(2)
  })

  it("toasts operationFailed when an action throws and still calls onChanged", async () => {
    const user = userEvent.setup()
    const onChanged = jest.fn()
    resolveMock.mockRejectedValueOnce(new Error("merge failed"))

    render(
      <LedgerRunActions
        run={runRef}
        patch={makePatch({ state: "conflict" })}
        onChanged={onChanged}
      />
    )
    await user.click(screen.getByRole("button", { name: "retryMerge" }))

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith('operationFailed:{"error":"merge failed"}')
    )
    expect(onChanged).toHaveBeenCalledTimes(1)
  })
})
