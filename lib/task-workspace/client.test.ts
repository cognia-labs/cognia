const call = jest.fn()
const callOrigin = jest.fn()
const subscribe = jest.fn()
const recordOutcome = jest.fn()
let mockDatabaseName = "account-A"
let mockDatabaseEpoch = 0
jest.mock("@/lib/db/schema", () => ({
  getDb: () => ({ name: mockDatabaseName }),
  captureDatabaseScope: () => {
    const epoch = mockDatabaseEpoch
    const name = mockDatabaseName
    return {
      isActive: () => epoch === mockDatabaseEpoch && name === mockDatabaseName,
      assertActive: () => {
        if (epoch !== mockDatabaseEpoch || name !== mockDatabaseName)
          throw new Error("scope changed")
      },
    }
  },
}))
const projectRun = jest.fn()
jest.mock("./projection", () => ({
  projectTaskWorkspaceRun: (input: unknown) => projectRun(input),
}))
const userAction = jest.fn(
  (_command: string, operation: () => Promise<unknown>) => operation() as Promise<unknown>
)

// The real seam short-circuits on a native host and mints a lease on a
// companion. Both are exercised in `user-action.test.ts`; here the point is
// only that the settle goes THROUGH it rather than calling the Host bare.
const closeTurnScope = jest.fn()
// Set by a test that needs the approval scope to be slow to open.
let mockApprovalScopeWait: Promise<null> | null = null
jest.mock("./user-action", () => {
  const actual = jest.requireActual("./user-action")
  return {
    ...actual,
    hasWorkspaceApprovalScope: (...args: unknown[]) =>
      mockApprovalScopeWait ? false : actual.hasWorkspaceApprovalScope(...args),
    openWorkspaceApprovalScope: (...args: unknown[]) =>
      mockApprovalScopeWait ?? actual.openWorkspaceApprovalScope(...args),
    runWorkspaceUserAction: (...args: unknown[]) =>
      userAction(...(args as [string, () => Promise<unknown>])),
    closeApprovalScopeForTurn: (...args: unknown[]) => closeTurnScope(...args),
  }
})

jest.mock("@/lib/code-adoption/outcome", () => ({
  recordTaskWorkspaceOutcome: (...args: unknown[]) => recordOutcome(...args),
}))

jest.mock("@/lib/tauri", () => ({
  transport: { call: (...args: unknown[]) => call(...args) },
  onTauriEvent: (...args: unknown[]) => subscribe(...args),
}))
jest.mock("./origin", () => ({
  ...jest.requireActual("./origin"),
  captureTaskWorkspaceOrigin: jest.fn(() => ({ kind: "local" })),
  callTaskWorkspaceOrigin: (...args: unknown[]) => callOrigin(...args),
  openTaskWorkspaceOrigin: jest.fn(async (origin) => ({
    origin,
    transport: { call: (...args: unknown[]) => call(...args) },
    assertCurrent: jest.fn(),
    close: jest.fn(),
  })),
}))

const reclaim = jest.fn(async () => [] as string[])
const remember = jest.fn()
const forget = jest.fn()
const release = jest.fn()
jest.mock("./abandoned-turns", () => ({
  reclaimAbandonedBundleTurns: (...args: unknown[]) =>
    reclaim(...(args as [])) as Promise<string[]>,
  rememberOpenBundleTurn: (...args: unknown[]) => remember(...args),
  forgetOpenBundleTurn: (...args: unknown[]) => forget(...args),
  releaseOpenBundleTurn: (...args: unknown[]) => release(...args),
}))

import { useTaskWorkspaceStore } from "@/stores/task-workspace-store"
import { captureTaskWorkspaceOrigin, openTaskWorkspaceOrigin } from "./origin"
import * as workspaceClient from "./client"
import * as userActionModule from "./user-action"
import {
  abortWorkspaceBundleTurn,
  acquireWorkspaceBundle,
  cancelWorkspaceAcquisition,
  listWorkspaceAcquisitions,
  acquireWorkspaceBundleFromRemote,
  archiveManagedWorkspace,
  applyTaskWorkspace,
  applyWorkspaceBundle,
  beginTaskWorkspaceTurn,
  beginObservedTaskWorkspaceTurn,
  beginTaskWorkspaceBundleTurn,
  beginWorkspaceBundleTurn,
  adoptManagedWorkspace,
  adoptWorkspaceEnvironment,
  exportTaskResourceManifest,
  getBundleHandoffOutcome,
  getBundleHandoffUndoOutcome,
  getTaskResourceSummary,
  listTaskResourceEvents,
  listTaskResourceIndex,
  onTaskWorkspaceLedgerChange,
  readTaskResourceCapture,
  recordTaskResourceToolEvent,
  ensureRemoteWorkspaceSource,
  ensureProjectWorkspaceSource,
  ensureSessionScratchWorkspaceBundle,
  openCodeResultReceive,
  writeCodeResultChunk,
  commitCodeResultReceive,
  cancelCodeResultReceive,
  applyCodeResult,
  reconcileManagedWorkspaces,
  retryWorkspaceBundleHandoff,
  undoWorkspaceBundleHandoff,
  listTaskWorkspaces,
  listManagedWorkspaces,
  listWorkspaceEnvironments,
  listWorkspaceBundles,
  getWorkspaceLifecyclePolicy,
  deleteManagedWorkspace,
  downloadTaskResource,
  uploadTaskResource,
  createWorkspaceBranch,
  deleteWorkspaceBranch,
  makeManagedWorkspacePermanent,
  setWorkspaceLifecyclePolicy,
  runWorkspaceMaintenance,
  listWorkspaceMaintenanceEvents,
  pinManagedWorkspace,
  resolveTaskWorkspaceConflict,
  pruneTaskWorkspaces,
  settleTaskWorkspaceRun,
  undoTaskWorkspace,
  runIdForTurn,
  turnRecordId,
  settleTaskWorkspaceTurn,
  restoreTaskWorkspaceSnapshot,
  restoreManagedWorkspace,
  settleWorkspaceBundleTurn,
  taskIdForMessage,
} from "./client"

/** A host that negotiated a 24 KiB chunk, so multi-chunk paths stay small. */
const SMALL_CHUNK = 24 * 1024

describe("workspace port lease wire contracts", () => {
  beforeEach(() => call.mockReset())

  it("acquires and releases desktop-session leases through the same selected Host transport", async () => {
    const selected = { kind: "remote" as const, hostId: "host-selected" }
    const remoteCall = jest.fn(async (command: string) =>
      command === "host_admin_lease_issue" ? { token: "release-approval" } : undefined
    )
    const capture = jest.mocked(captureTaskWorkspaceOrigin)
    const open = jest.mocked(openTaskWorkspaceOrigin)
    const originalCapture = capture.getMockImplementation()!
    const originalOpen = open.getMockImplementation()!
    capture.mockReturnValue(selected)
    open.mockImplementation(async (origin) => ({
      origin,
      transport: { call: remoteCall } as never,
      assertCurrent() {},
      close() {},
    }))
    const runAction = jest.requireActual("./user-action").runWorkspaceUserAction
    const subject = { kind: "desktop-session" as const, key: "selected-session" }
    try {
      await runAction("task_workspace_port_lease_subject_ensure", () =>
        workspaceClient.ensureSubjectPortLease({ ...subject, root: "/managed/session" })
      )
      await runAction("task_workspace_port_lease_subject_release", () =>
        workspaceClient.releaseSubjectPortLeases(subject)
      )
      expect(call).not.toHaveBeenCalled()
      expect(remoteCall.mock.calls).toEqual([
        ["task_workspace_port_lease_subject_ensure", { ...subject, root: "/managed/session" }],
        [
          "host_admin_lease_issue",
          {
            operations: ["task_workspace_port_lease_subject_release"],
            ttlSeconds: 120,
          },
        ],
        [
          "task_workspace_port_lease_subject_release",
          { ...subject, adminLease: "release-approval" },
        ],
      ])
      expect(open.mock.calls.every(([origin]) => origin === selected)).toBe(true)
    } finally {
      capture.mockImplementation(originalCapture)
      open.mockImplementation(originalOpen)
    }
  })

  const cases: Array<[string, () => Promise<unknown>, Record<string, unknown>?]> = [
    ["get", () => workspaceClient.getWorkspacePortLease("ws"), { workspaceId: "ws" }],
    [
      "ensure",
      () => workspaceClient.ensureWorkspacePortLease("ws", "container:one"),
      { workspaceId: "ws", namespace: "container:one" },
    ],
    ["resolve", () => workspaceClient.resolveWorkspacePortLease("/repo/src"), { cwd: "/repo/src" }],
    [
      "resolve_ensure",
      () => workspaceClient.resolveWorkspacePortLeaseEnsure("/repo/src", "ws", "remote:one"),
      { cwd: "/repo/src", workspaceId: "ws", namespace: "remote:one" },
    ],
    [
      "subject_ensure",
      () =>
        workspaceClient.ensureSubjectPortLease({
          kind: "desktop-session",
          key: "s",
          root: "/scratch",
        }),
      { kind: "desktop-session", key: "s", root: "/scratch" },
    ],
    [
      "subject_get",
      () =>
        workspaceClient.getSubjectPortLeases({
          kind: "project-root",
          key: "p",
          namespace: "host-loopback",
        }),
      { kind: "project-root", key: "p", namespace: "host-loopback" },
    ],
    [
      "subject_release",
      () => workspaceClient.releaseSubjectPortLeases({ kind: "desktop-session", key: "s" }),
      { kind: "desktop-session", key: "s" },
    ],
    [
      "subject_release",
      () =>
        workspaceClient.releaseSubjectPortLeases({
          kind: "desktop-session",
          key: "s",
          leaseId: "old-root-lease",
          namespace: "host-loopback",
        }),
      { kind: "desktop-session", key: "s", leaseId: "old-root-lease", namespace: "host-loopback" },
    ],
    [
      "release",
      () => workspaceClient.releaseWorkspacePortLease("ws", "host-loopback"),
      { workspaceId: "ws", namespace: "host-loopback" },
    ],
    ["list", () => workspaceClient.listWorkspacePortLeases(), undefined],
  ]

  it.each(cases)(
    "forwards %s through the shared transport without changing the result",
    async (suffix, invoke, args) => {
      const result = { hostResponse: suffix }
      call.mockResolvedValue(result)
      await expect(invoke()).resolves.toBe(result)
      expect(call.mock.calls).toEqual([
        args
          ? [`task_workspace_port_lease_${suffix}`, args]
          : [`task_workspace_port_lease_${suffix}`],
      ])
    }
  )

  it.each(cases)(
    "surfaces %s failures as typed errors with the host message and cause",
    async (suffix, invoke) => {
      const cause =
        "no available port block: adjust portRangeStart (41000), portRangeEnd (48999), or portBlockSize (10)"
      call.mockRejectedValue(cause)
      await expect(invoke()).rejects.toMatchObject({
        name: "WorkspacePortLeaseError",
        command: `task_workspace_port_lease_${suffix}`,
        message: cause,
        cause,
      })
    }
  )

  it("returns a missing read as null without allocating", async () => {
    call.mockResolvedValue(null)
    await expect(workspaceClient.getWorkspacePortLease("unallocated")).resolves.toBeNull()
    expect(call).toHaveBeenCalledTimes(1)
    expect(call).toHaveBeenCalledWith("task_workspace_port_lease_get", {
      workspaceId: "unallocated",
    })
  })
})

describe("task resource transfer wire contracts", () => {
  beforeEach(() => call.mockReset())

  it("ensures scratch by session identity without accepting paths", async () => {
    call.mockResolvedValue({ bundleId: "scratch" })
    await ensureSessionScratchWorkspaceBundle("session-1", "scratch")
    expect(call).toHaveBeenCalledWith("task_workspace_session_scratch_ensure", {
      input: { sessionId: "session-1", bundleId: "scratch" },
    })
    await ensureSessionScratchWorkspaceBundle("session-2")
    expect(call).toHaveBeenLastCalledWith("task_workspace_session_scratch_ensure", {
      input: { sessionId: "session-2" },
    })
  })

  const hash = async (bytes: Uint8Array) =>
    Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes.buffer as ArrayBuffer)))
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("")

  it("downloads the Rust TransferChunk shape without invented length fields", async () => {
    const bytes = new Uint8Array([1, 2, 3])
    const digest = await hash(bytes)
    call.mockImplementation(async (command: string) => {
      if (command === "task_resource_download_open") {
        return {
          handleId: "download",
          path: "file",
          size: 3,
          hash: digest,
          mediaType: "application/octet-stream",
          sensitive: false,
          chunkBytes: SMALL_CHUNK,
        }
      }
      if (command === "task_resource_download_read_chunk") {
        return { offset: 0, nextOffset: 3, dataBase64: "AQID", chunkHash: digest, eof: true }
      }
      return null
    })
    expect((await downloadTaskResource("run", "file")).size).toBe(3)
    expect(call).toHaveBeenLastCalledWith("task_resource_download_close", { handleId: "download" })
  })

  it("uploads from offset zero with the Rust UploadHandle shape", async () => {
    const bytes = new Uint8Array([1, 2, 3])
    const digest = await hash(bytes)
    call.mockImplementation(async (command: string) => {
      if (command === "task_resource_upload_open")
        return { handleId: "upload", path: "file", expectedSize: 3, chunkBytes: SMALL_CHUNK }
      if (command === "task_resource_upload_write_chunk") return 3
      if (command === "task_resource_upload_commit") return digest
      return null
    })
    const file = { arrayBuffer: async () => bytes.buffer } as Blob
    await expect(uploadTaskResource("run", "file", file)).resolves.toBe(digest)
    expect(call).toHaveBeenCalledWith(
      "task_resource_upload_write_chunk",
      expect.objectContaining({ offset: 0, dataBase64: "AQID" })
    )
  })

  it("assembles out-of-order download ranges in a bounded four-request window", async () => {
    const bytes = new Uint8Array(5 * 24 * 1024 + 3).map((_, index) => index % 251)
    const digest = await hash(bytes)
    const pending: Array<() => void> = []
    let notifyWindow!: () => void
    const windowReady = new Promise<void>((resolve) => {
      notifyWindow = resolve
    })
    let active = 0
    let maximumActive = 0
    call.mockImplementation(async (command: string, args: { offset: number; length: number }) => {
      if (command === "task_resource_download_open")
        return {
          handleId: "download",
          size: bytes.length,
          hash: digest,
          mediaType: "application/octet-stream",
          chunkBytes: SMALL_CHUNK,
        }
      if (command === "task_resource_download_read_chunk") {
        active++
        maximumActive = Math.max(active, maximumActive)
        if (args.offset < 4 * 24 * 1024) {
          await new Promise<void>((resolve) => {
            pending.push(resolve)
            if (pending.length === 4) notifyWindow()
          })
        }
        const part = bytes.slice(args.offset, args.offset + args.length)
        active--
        return {
          offset: args.offset,
          nextOffset: args.offset + part.length,
          dataBase64: Buffer.from(part).toString("base64"),
          chunkHash: await hash(part),
          eof: args.offset + part.length === bytes.length,
        }
      }
      return null
    })
    const result = downloadTaskResource("run", "file")
    await windowReady
    expect(pending).toHaveLength(4)
    pending.reverse().forEach((resolve) => resolve())
    const blob = await result
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes)
    expect(maximumActive).toBe(4)
    expect(call).toHaveBeenLastCalledWith("task_resource_download_close", { handleId: "download" })
  })

  it.each([
    { offset: 1 },
    { nextOffset: 2 },
    { length: 2 },
    { dataBase64: "AQI=" },
    { chunkHash: "wrong" },
  ])("rejects inconsistent ranges or hashes and releases the handle: %j", async (override) => {
    const digest = await hash(new Uint8Array([1, 2, 3]))
    call.mockImplementation(async (command: string) => {
      if (command === "task_resource_download_open")
        return { handleId: "download", size: 3, hash: digest, chunkBytes: SMALL_CHUNK }
      if (command === "task_resource_download_read_chunk")
        return { offset: 0, nextOffset: 3, dataBase64: "AQID", chunkHash: digest, ...override }
      return null
    })
    await expect(downloadTaskResource("run", "file")).rejects.toThrow("integrity check failed")
    expect(call).toHaveBeenLastCalledWith("task_resource_download_close", { handleId: "download" })
  })

  it("rejects an incorrect whole-file hash even when every chunk is valid", async () => {
    const digest = await hash(new Uint8Array([1, 2, 3]))
    call.mockImplementation(async (command: string) => {
      if (command === "task_resource_download_open")
        return { handleId: "download", size: 3, hash: "wrong", chunkBytes: SMALL_CHUNK }
      if (command === "task_resource_download_read_chunk")
        return { offset: 0, nextOffset: 3, dataBase64: "AQID", chunkHash: digest }
      return null
    })
    await expect(downloadTaskResource("run", "file")).rejects.toThrow(
      "task resource integrity check failed"
    )
  })

  it.each([-1, 1.5, NaN])("closes an invalid download size %s", async (size) => {
    call
      .mockResolvedValueOnce({ handleId: "download", size, chunkBytes: SMALL_CHUNK })
      .mockResolvedValueOnce(null)
    await expect(downloadTaskResource("run", "file")).rejects.toThrow("size is invalid")
    expect(call).toHaveBeenLastCalledWith("task_resource_download_close", { handleId: "download" })
  })

  it("waits for outstanding reads before closing a cancelled download", async () => {
    const controller = new AbortController()
    const pending: Array<() => void> = []
    let notifyWindow!: () => void
    const windowReady = new Promise<void>((resolve) => {
      notifyWindow = resolve
    })
    call.mockImplementation(async (command: string) => {
      if (command === "task_resource_download_open")
        return { handleId: "download", size: 2 * 24 * 1024, chunkBytes: SMALL_CHUNK }
      if (command === "task_resource_download_read_chunk")
        return new Promise<void>((resolve) => {
          pending.push(resolve)
          if (pending.length === 2) notifyWindow()
        })
      return null
    })
    const result = downloadTaskResource("run", "file", false, controller.signal)
    const rejected = expect(result).rejects.toThrow("cancelled")
    await windowReady
    controller.abort(new Error("cancelled"))
    pending[0]()
    await Promise.resolve()
    expect(call).not.toHaveBeenCalledWith("task_resource_download_close", expect.anything())
    pending[1]()
    await rejected
    expect(call).toHaveBeenLastCalledWith("task_resource_download_close", { handleId: "download" })
  })

  it("rejects cancellation during the final whole-file integrity digest", async () => {
    const bytes = new Uint8Array([1, 2, 3])
    const digest = await hash(bytes)
    const controller = new AbortController()
    let finish!: () => void
    let notify!: () => void
    const pending = new Promise<void>((resolve) => {
      finish = resolve
    })
    const started = new Promise<void>((resolve) => {
      notify = resolve
    })
    const original = crypto.subtle.digest.bind(crypto.subtle)
    let digests = 0
    const spy = jest.spyOn(crypto.subtle, "digest").mockImplementation(async (algorithm, input) => {
      const result = await original(algorithm, input)
      if (++digests === 2) {
        notify()
        await pending
      }
      return result
    })
    call.mockImplementation(async (command: string) => {
      if (command === "task_resource_download_open")
        return { handleId: "download", size: 3, hash: digest, chunkBytes: SMALL_CHUNK }
      if (command === "task_resource_download_read_chunk")
        return { offset: 0, nextOffset: 3, dataBase64: "AQID", chunkHash: digest }
      return null
    })
    try {
      const result = downloadTaskResource("run", "file", false, controller.signal)
      const rejected = expect(result).rejects.toThrow("cancelled while hashing")
      await started
      controller.abort(new Error("cancelled while hashing"))
      finish()
      await rejected
      expect(call).toHaveBeenLastCalledWith("task_resource_download_close", {
        handleId: "download",
      })
    } finally {
      finish()
      spy.mockRestore()
    }
  })

  it("keeps upload writes ordered across the host's chunk limit", async () => {
    const bytes = new Uint8Array(24 * 1024 + 1).fill(7)
    const digest = await hash(bytes)
    const offsets: number[] = []
    call.mockImplementation(
      async (command: string, args: { offset: number; dataBase64: string }) => {
        if (command === "task_resource_upload_open")
          return { handleId: "upload", expectedSize: bytes.length, chunkBytes: SMALL_CHUNK }
        if (command === "task_resource_upload_write_chunk") {
          offsets.push(args.offset)
          return args.offset + atob(args.dataBase64).length
        }
        return digest
      }
    )
    await expect(
      uploadTaskResource("run", "file", { arrayBuffer: async () => bytes.buffer } as Blob)
    ).resolves.toBe(digest)
    expect(offsets).toEqual([0, 24 * 1024])
  })

  it.each([0, -1, 4, NaN])("aborts when the upload acknowledgement is %s", async (ack) => {
    const bytes = new Uint8Array([1, 2, 3])
    call.mockImplementation(async (command: string) => {
      if (command === "task_resource_upload_open")
        return { handleId: "upload", expectedSize: 3, chunkBytes: SMALL_CHUNK }
      if (command === "task_resource_upload_write_chunk") return ack
      return null
    })
    await expect(
      uploadTaskResource("run", "file", { arrayBuffer: async () => bytes.buffer } as Blob)
    ).rejects.toThrow("offset is invalid")
    expect(call).toHaveBeenLastCalledWith("task_resource_upload_abort", { handleId: "upload" })
    expect(call).not.toHaveBeenCalledWith("task_resource_upload_commit", expect.anything())
  })

  it.each([
    { nextOffset: -1 },
    { nextOffset: 4 },
    { chunkBytes: 0 },
    { chunkBytes: 65537 },
    { expectedSize: 4 },
  ])("aborts invalid upload metadata: %j", async (override) => {
    const bytes = new Uint8Array([1, 2, 3])
    call
      .mockResolvedValueOnce({
        handleId: "upload",
        expectedSize: 3,
        chunkBytes: SMALL_CHUNK,
        ...override,
      })
      .mockResolvedValueOnce(null)
    await expect(
      uploadTaskResource("run", "file", { arrayBuffer: async () => bytes.buffer } as Blob)
    ).rejects.toThrow("handle is invalid")
    expect(call).toHaveBeenLastCalledWith("task_resource_upload_abort", { handleId: "upload" })
  })

  it("does not open handles after cancellation", async () => {
    const controller = new AbortController()
    controller.abort(new Error("cancelled"))
    await expect(downloadTaskResource("run", "file", false, controller.signal)).rejects.toThrow(
      "cancelled"
    )
    await expect(
      uploadTaskResource("run", "file", {} as Blob, false, controller.signal)
    ).rejects.toThrow("cancelled")
    expect(call).not.toHaveBeenCalled()
  })

  it("uses negotiated 64 KiB blocks for upload while preserving write order", async () => {
    const bytes = new Uint8Array(65_537).fill(7)
    const lengths: number[] = []
    call.mockImplementation(
      async (command: string, args: { offset: number; dataBase64: string }) => {
        if (command === "task_resource_upload_open")
          return { handleId: "upload", expectedSize: bytes.length, chunkBytes: 65_536 }
        if (command === "task_resource_upload_write_chunk") {
          const length = atob(args.dataBase64).length
          lengths.push(length)
          return args.offset + length
        }
        return "hash"
      }
    )
    await uploadTaskResource("run", "file", { arrayBuffer: async () => bytes.buffer } as Blob)
    expect(lengths).toEqual([65_536, 1])
  })

  it.each(["http_413", "payload_too_large"])(
    "retries an old HTTP host's %s with smaller ordered chunks",
    async (code) => {
      const bytes = new Uint8Array(65_537).fill(7)
      const lengths: number[] = []
      const accepted: number[] = []
      call.mockImplementation(
        async (command: string, args: { offset: number; dataBase64: string }) => {
          if (command === "task_resource_upload_open")
            return {
              handleId: "019a1234-1234-7123-8123-0123456789ab",
              expectedSize: bytes.length,
              chunkBytes: 65_536,
            }
          if (command === "task_resource_upload_write_chunk") {
            const length = atob(args.dataBase64).length
            lengths.push(length)
            if (Buffer.byteLength(JSON.stringify(args)) > 65_536)
              throw Object.assign(new Error("HTTP 413"), { code })
            expect(args.offset).toBe(accepted.reduce((sum, size) => sum + size, 0))
            accepted.push(length)
            return args.offset + length
          }
          return "hash"
        }
      )
      await expect(
        uploadTaskResource("run", "file", { arrayBuffer: async () => bytes.buffer } as Blob)
      ).resolves.toBe("hash")
      expect(lengths).toEqual([65_536, 32_768, 32_768, 1])
    }
  )

  it.each([
    ["http_413", 65_536, 2],
    ["network", 65_536, 1],
    ["http_413", 24_576, 1],
  ])("bounds retries for %s with negotiated chunk %s", async (code, chunkBytes, attempts) => {
    const bytes = new Uint8Array(65_537).fill(7)
    call.mockImplementation(async (command: string) => {
      if (command === "task_resource_upload_open")
        return { handleId: "upload", expectedSize: bytes.length, chunkBytes }
      if (command === "task_resource_upload_write_chunk")
        throw Object.assign(new Error("refused"), { code })
      return null
    })
    await expect(
      uploadTaskResource("run", "file", { arrayBuffer: async () => bytes.buffer } as Blob)
    ).rejects.toThrow("refused")
    expect(
      call.mock.calls.filter(([command]) => command === "task_resource_upload_write_chunk")
    ).toHaveLength(attempts)
    expect(call).toHaveBeenLastCalledWith("task_resource_upload_abort", { handleId: "upload" })
    expect(call).not.toHaveBeenCalledWith("task_resource_upload_commit", expect.anything())
  })

  it("refills download capacity while an earlier byte range is still pending", async () => {
    const bytes = new Uint8Array(6 * 65_536).fill(7)
    const digest = await hash(bytes)
    let releaseFirst!: () => void
    const first = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let signalAllStarted!: () => void
    const allStarted = new Promise<void>((resolve) => {
      signalAllStarted = resolve
    })
    const offsets: number[] = []
    call.mockImplementation(async (command: string, args: { offset: number; length: number }) => {
      if (command === "task_resource_download_open")
        return { handleId: "download", size: bytes.length, hash: digest, chunkBytes: 65_536 }
      if (command === "task_resource_download_read_chunk") {
        offsets.push(args.offset)
        if (offsets.length === 6) signalAllStarted()
        if (args.offset === 0) await first
        const part = bytes.slice(args.offset, args.offset + args.length)
        return {
          offset: args.offset,
          nextOffset: args.offset + part.length,
          dataBase64: Buffer.from(part).toString("base64"),
          chunkHash: await hash(part),
        }
      }
      return null
    })
    const result = downloadTaskResource("run", "file")
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        allStarted,
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error("Download capacity was not refilled")), 5000)
        }),
      ])
      expect(offsets).toHaveLength(6)
    } finally {
      clearTimeout(timeout)
      releaseFirst()
    }
    expect(new Uint8Array(await (await result).arrayBuffer())).toEqual(bytes)
  })

  it("uses negotiated download blocks and validates the declared maximum", async () => {
    const bytes = new Uint8Array(65_536).fill(7)
    const digest = await hash(bytes)
    call.mockImplementation(async (command: string) => {
      if (command === "task_resource_download_open")
        return { handleId: "download", size: bytes.length, hash: digest, chunkBytes: 65_536 }
      if (command === "task_resource_download_read_chunk")
        return {
          offset: 0,
          nextOffset: bytes.length,
          dataBase64: Buffer.from(bytes).toString("base64"),
          chunkHash: digest,
        }
      return null
    })
    expect((await downloadTaskResource("run", "file")).size).toBe(bytes.length)
    expect(call).toHaveBeenCalledWith("task_resource_download_read_chunk", {
      handleId: "download",
      offset: 0,
      length: 65_536,
    })
    call
      .mockReset()
      .mockResolvedValueOnce({ handleId: "download", size: 0, chunkBytes: 65_537 })
      .mockResolvedValueOnce(null)
    await expect(downloadTaskResource("run", "file")).rejects.toThrow("chunk size is invalid")
  })

  it("aborts after an in-flight upload is cancelled without committing", async () => {
    const bytes = new Uint8Array([1, 2, 3])
    const controller = new AbortController()
    call.mockImplementation(async (command: string) => {
      if (command === "task_resource_upload_open")
        return { handleId: "upload", expectedSize: 3, chunkBytes: SMALL_CHUNK }
      if (command === "task_resource_upload_write_chunk") {
        controller.abort(new Error("cancelled"))
        return 3
      }
      return null
    })
    await expect(
      uploadTaskResource(
        "run",
        "file",
        { arrayBuffer: async () => bytes.buffer } as Blob,
        false,
        controller.signal
      )
    ).rejects.toThrow("cancelled")
    expect(call).toHaveBeenLastCalledWith("task_resource_upload_abort", { handleId: "upload" })
  })
})

describe("task workspace client", () => {
  beforeEach(() => {
    call.mockReset()
    subscribe.mockReset()
    recordOutcome.mockReset()
    reclaim.mockReset().mockResolvedValue([])
    remember.mockReset()
    forget.mockReset()
    useTaskWorkspaceStore.getState().clear()
  })

  it("normalizes task and run ids for the Rust boundary", () => {
    expect(taskIdForMessage("message / 1")).toBe("task:message___1")
    expect(runIdForTurn("session / 1", 2)).toMatch(/^run:session___1:2:[a-z0-9]+$/)
  })

  /**
   * The chat store's turn counter is slice-only and restarts at 0 on every
   * reload, so without an epoch two turns in two page loads of one conversation
   * minted the same id. The host then refused the second with "runId is already
   * owned by another task run" whenever the first had not settled, which wedged
   * the conversation with no way out from the UI.
   */
  it("gives the same turn number in two page loads two different ids", async () => {
    const first = runIdForTurn("session", 0)
    jest.resetModules()
    const reloaded = await import("./client")
    // A different module instance is a different page load.
    expect(reloaded.runIdForTurn("session", 0)).not.toBe(first)
    // Same load, same answer: anything deriving it twice still agrees.
    expect(runIdForTurn("session", 0)).toBe(first)
  })

  it("keys a turn's local record by its run id without the prefix", () => {
    expect(turnRecordId("session", 3)).toBe(runIdForTurn("session", 3).slice("run:".length))
    expect(turnRecordId("session", 3)).toMatch(/^session:3:[a-z0-9]+$/)
  })

  it("activates the isolated execution root and starts watching", async () => {
    call.mockResolvedValueOnce({
      taskId: "task:message",
      runId: "run:session:1",
      executionRoot: "/isolated",
      state: "running",
    })
    const run = await beginTaskWorkspaceTurn({
      taskId: "task:message",
      sessionId: "session",
      runId: "run:session:1",
      agentId: "built-in",
      agentKind: "in-app",
      workspaceRoot: "/repo",
      base: { kind: "gitRef", gitRef: "origin/dev" },
    })

    expect(run?.executionRoot).toBe("/isolated")
    expect(call).toHaveBeenNthCalledWith(1, "task_workspace_begin", {
      input: expect.objectContaining({
        workspaceRoot: "/repo",
        base: { kind: "gitRef", gitRef: "origin/dev" },
      }),
    })
    expect(call).toHaveBeenCalledTimes(1)
  })

  // Settles the run the session actually has open. The caller's turn counter
  // used to gate this and vetoed real settles, because a bundle run's id
  // carries a per-workspace suffix and the counter had often already moved on.
  it("settles the session's open chat run", async () => {
    useTaskWorkspaceStore.getState().activate({
      taskId: "task:message",
      runId: runIdForTurn("session", 3),
      sessionId: "session",
      workspaceRoot: "/repo",
      executionRoot: "/isolated",
      state: "running",
    })
    call.mockResolvedValueOnce([]).mockResolvedValueOnce(null)

    await expect(settleTaskWorkspaceTurn("session", 3)).resolves.toEqual([])
    expect(call).toHaveBeenCalledWith("task_workspace_settle", {
      runId: runIdForTurn("session", 3),
      finalState: "ready",
    })
  })

  it("does not create a fake complete run when tracking is unavailable", async () => {
    call.mockRejectedValueOnce(new Error("unknown.command"))
    await expect(
      beginTaskWorkspaceTurn({
        taskId: "task:message",
        sessionId: "unavailable-session",
        runId: "run:unavailable:1",
        agentId: "built-in",
        agentKind: "in-app",
        workspaceRoot: "/repo",
      })
    ).resolves.toBeNull()
    expect(useTaskWorkspaceStore.getState().activeBySession["unavailable-session"]).toBeUndefined()
  })

  it("lists persisted session tasks and forwards explicit conflict resolution", async () => {
    call.mockResolvedValueOnce([{ taskId: "task:message" }]).mockResolvedValueOnce({
      state: "reverted",
      revision: 2,
      conflicts: [],
    })

    await expect(listTaskWorkspaces("session")).resolves.toEqual([{ taskId: "task:message" }])
    await resolveTaskWorkspaceConflict("run:session:1", "keepCurrent")

    expect(call).toHaveBeenNthCalledWith(1, "task_workspace_list", { sessionId: "session" })
    expect(call).toHaveBeenNthCalledWith(2, "task_workspace_resolve_conflict", {
      runId: "run:session:1",
      resolution: "keepCurrent",
      selection: [],
      allowIrreversible: false,
    })
  })

  it("forwards explicit selection on undoTaskWorkspace when provided (A03, A06)", async () => {
    call.mockResolvedValueOnce({ state: "applied", revision: 3, conflicts: [] })
    await undoTaskWorkspace("run:session:1", undefined, [{ path: "src/a.ts", hunkIds: ["hunk-1"] }])
    expect(call).toHaveBeenCalledWith("task_workspace_undo", {
      runId: "run:session:1",
      selection: [{ path: "src/a.ts", hunkIds: ["hunk-1"] }],
    })
  })

  it("exposes Registry inventory and lifecycle policy through the shared transport", async () => {
    const policy = {
      activeDirectoryCap: 15,
      snapshotRetentionDays: 30,
      blobBudgetBytes: 1 << 30,
      sandboxSnapshotBudgetBytes: 1 << 30,
      portRangeStart: 41000,
      portRangeEnd: 48999,
      portBlockSize: 10,
    }
    call
      .mockResolvedValueOnce([{ workspaceId: "ws-1" }])
      .mockResolvedValueOnce([{ bundleId: "bundle-1" }])
      .mockResolvedValueOnce(policy)
      .mockResolvedValueOnce(policy)
      .mockResolvedValueOnce({ workspaceId: "ws-1", pinned: true })

    await listManagedWorkspaces()
    await listWorkspaceBundles()
    await getWorkspaceLifecyclePolicy()
    await setWorkspaceLifecyclePolicy(policy)
    await pinManagedWorkspace("ws-1", true)

    expect(call.mock.calls).toEqual([
      ["task_workspace_managed_list"],
      ["task_workspace_bundle_list"],
      ["task_workspace_policy_get"],
      ["task_workspace_policy_set", { policy }],
      ["task_workspace_managed_pin", { workspaceId: "ws-1", pinned: true }],
    ])
  })

  it("sends acquire, pin and archive to the Host an operation names", async () => {
    // Postfix review P05: a changeset check pins and archives its checkout
    // on the Host it acquired it on, whichever Host is selected meanwhile.
    // The instance the client imported; a later `resetModules` makes new ones.
    const spy = jest
      .spyOn(userActionModule.approvalAwareTransport, "call")
      .mockResolvedValue({} as never)
    const origin = { kind: "remote" as const, hostId: "A" }
    const input = {
      ownerType: "team" as const,
      ownerRef: "changeset-check:cs-1",
      environmentKind: "managed" as const,
      base: { kind: "workingState" as const },
      roots: [{ logicalRootId: "primary", role: "primary" as const, sourceRoot: "/repo" }],
    }
    await acquireWorkspaceBundle(input, { origin })
    await pinManagedWorkspace("ws-1", true, origin)
    await archiveManagedWorkspace("ws-1", origin)
    expect(spy.mock.calls).toEqual([
      ["task_workspace_bundle_acquire", { input }, origin],
      ["task_workspace_managed_pin", { workspaceId: "ws-1", pinned: true }, origin],
      ["task_workspace_managed_archive", { workspaceId: "ws-1" }, origin],
    ])
    spy.mockRestore()
  })

  it("loads the canonical ownership-aware environment inventory from the host", async () => {
    call.mockResolvedValueOnce([
      {
        environmentId: "manual:/repo/.worktrees/feature",
        workspaceId: null,
        path: "/repo/.worktrees/feature",
        sourceRoot: "/repo",
        ownership: "manual",
        ownerType: null,
        ownerRef: null,
        state: null,
        branch: "feature",
        head: "abc123",
        locked: false,
        lockReason: null,
        prunable: false,
        pruneReason: null,
        base: null,
        pinned: false,
        allowedActions: ["open", "remove"],
      },
    ])

    await expect(listWorkspaceEnvironments("/repo")).resolves.toHaveLength(1)

    expect(call).toHaveBeenCalledWith("task_workspace_environment_list", {
      rootDir: "/repo",
    })
  })

  it("acquires all writable roots through the canonical bundle command", async () => {
    const input = {
      ownerType: "session" as const,
      ownerRef: "session-1",
      environmentKind: "managed" as const,
      base: { kind: "workingState" as const },
      roots: [
        { logicalRootId: "primary", role: "primary" as const, sourceRoot: "/repo" },
        { logicalRootId: "notes", role: "additional" as const, sourceRoot: "/notes" },
      ],
    }
    call.mockResolvedValueOnce({ bundleId: "bundle-1", leases: [] })

    await acquireWorkspaceBundle(input)

    expect(call).toHaveBeenCalledWith("task_workspace_bundle_acquire", { input })
  })

  describe("acquisition cancel bridge", () => {
    const input = {
      ownerType: "session" as const,
      ownerRef: "session-1",
      environmentKind: "managed" as const,
      base: { kind: "workingState" as const },
      roots: [{ logicalRootId: "primary", role: "primary" as const, sourceRoot: "/repo" }],
    }

    it("asks the host to cancel an aborted bundle acquisition by its owner", async () => {
      let settle: (value: unknown) => void = () => undefined
      call.mockImplementation((command: string) =>
        command === "task_workspace_bundle_acquire"
          ? new Promise((resolve) => {
              settle = resolve
            })
          : Promise.resolve({ cancelled: true })
      )
      const controller = new AbortController()
      const pending = acquireWorkspaceBundle(input, { signal: controller.signal })
      await new Promise((resolve) => setTimeout(resolve, 0))
      controller.abort()
      // The cancel goes through the same approval-aware transport, which
      // resolves its lease before it reaches the host.
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(call).toHaveBeenCalledWith("task_workspace_acquisition_cancel", {
        input: { ownerType: "session", ownerRef: "session-1" },
      })
      settle({ bundleId: "bundle-1", leases: [] })
      await pending
    })

    it("makes no call when the signal is already aborted", async () => {
      const controller = new AbortController()
      controller.abort(new Error("stopped before it began"))

      await expect(acquireWorkspaceBundle(input, { signal: controller.signal })).rejects.toThrow(
        "stopped before it began"
      )
      expect(call).not.toHaveBeenCalled()
    })

    it("stops listening once the acquisition has finished", async () => {
      call.mockResolvedValueOnce({ bundleId: "bundle-1", leases: [] })
      const controller = new AbortController()
      await acquireWorkspaceBundle(input, { signal: controller.signal })
      controller.abort()

      expect(call).toHaveBeenCalledTimes(1)
      expect(call).not.toHaveBeenCalledWith("task_workspace_acquisition_cancel", expect.anything())
    })

    it("cannot cancel a bundle that names no owner, and still acquires it", async () => {
      call.mockResolvedValueOnce({ bundleId: "bundle-1", leases: [] })
      const controller = new AbortController()
      const pending = acquireWorkspaceBundle(
        { ...input, ownerRef: null },
        { signal: controller.signal }
      )
      controller.abort()
      await pending

      expect(call).toHaveBeenCalledTimes(1)
    })

    it("sends a cancel and reads recent acquisitions through their own commands", async () => {
      call.mockResolvedValueOnce({ cancelled: false })
      await expect(cancelWorkspaceAcquisition({ runId: "run-1" })).resolves.toEqual({
        cancelled: false,
      })
      expect(call).toHaveBeenLastCalledWith("task_workspace_acquisition_cancel", {
        input: { runId: "run-1" },
      })

      call.mockResolvedValueOnce({ items: [] })
      await listWorkspaceAcquisitions()
      expect(call).toHaveBeenLastCalledWith("task_workspace_acquisition_list", { pageSize: 50 })
    })

    const begin = {
      taskId: "task:message",
      sessionId: "session",
      runId: "run:session:1",
      agentId: "built-in",
      agentKind: "in-app",
      workspaceRoot: "/repo",
      base: { kind: "workingState" as const },
    }

    it("asks the host to cancel an aborted begin by its run id", async () => {
      let settle: (value: unknown) => void = () => undefined
      call.mockImplementation((command: string) =>
        command === "task_workspace_begin"
          ? new Promise((resolve) => {
              settle = resolve
            })
          : Promise.resolve({ cancelled: true })
      )
      const controller = new AbortController()
      const pending = beginTaskWorkspaceTurn(
        begin,
        { kind: "local" },
        { signal: controller.signal }
      )
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(call).toHaveBeenCalledWith("task_workspace_begin", expect.anything())
      controller.abort()
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(call).toHaveBeenCalledWith("task_workspace_acquisition_cancel", {
        input: { runId: "run:session:1" },
      })
      settle({
        taskId: "task:message",
        runId: "run:session:1",
        executionRoot: "/isolated",
        state: "running",
      })
      await pending
    })

    it("does not begin when the signal is already aborted", async () => {
      const controller = new AbortController()
      controller.abort(new Error("stopped"))
      await expect(
        beginTaskWorkspaceTurn(begin, { kind: "local" }, { signal: controller.signal })
      ).rejects.toThrow("stopped")
      expect(call).not.toHaveBeenCalled()
    })

    it("does not begin when the signal aborts while the approval scope opens", async () => {
      let open: (value: null) => void = () => undefined
      mockApprovalScopeWait = new Promise((resolve) => {
        open = resolve
      })
      call.mockResolvedValue({ cancelled: false })
      try {
        const controller = new AbortController()
        const pending = beginTaskWorkspaceTurn(
          begin,
          { kind: "local" },
          { signal: controller.signal }
        )
        await new Promise((resolve) => setTimeout(resolve, 0))
        controller.abort(new Error("stopped while waiting"))
        open(null)

        await expect(pending).rejects.toThrow("stopped while waiting")
        expect(call).not.toHaveBeenCalledWith("task_workspace_begin", expect.anything())
        // The cancel still goes out, in case a begin for this run id is
        // already running on the host from an earlier attempt.
        expect(call).toHaveBeenCalledWith("task_workspace_acquisition_cancel", {
          input: { runId: "run:session:1" },
        })
      } finally {
        mockApprovalScopeWait = null
      }
    })
  })

  it("supplies a source checkout from a remote before anything is acquired", async () => {
    // ADR-0176. The credential rides this command and only this command, which
    // is registered on the loopback service plane, not the device plane.
    call.mockResolvedValueOnce({
      sourceRoot: "/data/task-workspaces/sources/o-r-abcd",
      resolvedRef: null,
      mirrorPath: "/data/task-workspaces/mirrors/o-r-abcd.git",
    })

    const supplied = await ensureRemoteWorkspaceSource({
      remoteUrl: "https://github.com/o/r.git",
      base: { kind: "remoteDefault" },
      credential: "ghs_SECRET",
    })

    expect(call).toHaveBeenCalledWith("task_workspace_remote_source_ensure", {
      input: {
        remoteUrl: "https://github.com/o/r.git",
        base: { kind: "remoteDefault" },
        credential: "ghs_SECRET",
      },
    })
    expect(supplied.sourceRoot).toBe("/data/task-workspaces/sources/o-r-abcd")
  })

  it("asks the host where a workspace's work runs, sending no credential", async () => {
    call.mockResolvedValueOnce({
      root: "/data/task-workspaces/sources/github.com/acme/app",
      source: "clone",
      standsFor: "/Users/me/app",
      remoteUrl: "https://github.com/acme/app.git",
    })

    const source = await ensureProjectWorkspaceSource({
      roots: ["/Users/me/app"],
      remoteUrl: "https://github.com/acme/app.git",
    })

    expect(call).toHaveBeenCalledWith("task_workspace_project_source_ensure", {
      input: { roots: ["/Users/me/app"], remoteUrl: "https://github.com/acme/app.git" },
    })
    expect(source.source).toBe("clone")
  })

  it("receives a host's exported work and applies it beside the original folder", async () => {
    call.mockResolvedValue(undefined)
    await openCodeResultReceive(42, "a".repeat(64))
    await writeCodeResultChunk({ uploadId: "u", offset: 0, dataBase64: "AA==", chunkHash: "h" })
    await commitCodeResultReceive("u")
    await cancelCodeResultReceive("u")
    const result = {
      checkoutId: "0192f0c4-7a1e-7b3c-9d2e-4f5a6b7c8d9e",
      kind: "branch" as const,
      branch: "cognia/codex-4f5a6b7c8d9e",
      commit: "c".repeat(40),
      baseCommit: "b".repeat(40),
      baseRef: "main",
      remoteUrl: "https://github.com/acme/app",
      subdir: "",
      files: 2,
      pushError: null,
      transfer: null,
    }
    await applyCodeResult({ root: "/Users/me/app", result })

    expect(call.mock.calls).toEqual([
      ["code_result_receive_open", { sizeBytes: 42, sha256: "a".repeat(64) }],
      [
        "code_result_receive_write_chunk",
        { uploadId: "u", offset: 0, dataBase64: "AA==", chunkHash: "h" },
      ],
      ["code_result_receive_commit", { uploadId: "u" }],
      ["code_result_receive_cancel", { uploadId: "u" }],
      ["code_result_apply", { input: { root: "/Users/me/app", result } }],
    ])
  })

  it("supplies and acquires as one call, defaulting to a single primary root", async () => {
    call.mockResolvedValueOnce({
      sourceRoot: "/data/sources/o-r",
      resolvedRef: "abc123",
      mirrorPath: "/data/mirrors/o-r.git",
    })
    call.mockResolvedValueOnce({ bundleId: "bundle-remote", leases: [] })

    const { supplied, bundle } = await acquireWorkspaceBundleFromRemote({
      remoteUrl: "https://github.com/o/r.git",
      credential: "ghs_SECRET",
      bundle: {
        ownerType: "session",
        ownerRef: "session-remote",
        environmentKind: "managed",
        base: { kind: "localHead" },
      },
    })

    expect(supplied.resolvedRef).toBe("abc123")
    expect(bundle.bundleId).toBe("bundle-remote")
    // The supplied checkout becomes the primary root without the caller
    // having to name a path it could not have known in advance.
    expect(call).toHaveBeenLastCalledWith("task_workspace_bundle_acquire", {
      input: expect.objectContaining({
        roots: [{ logicalRootId: "primary", role: "primary", sourceRoot: "/data/sources/o-r" }],
      }),
    })
    // The credential goes to the supply command and nowhere near acquisition.
    const acquireArgs = JSON.stringify(call.mock.calls.at(-1))
    expect(acquireArgs).not.toContain("ghs_SECRET")
    // No cone: the supply backfills every file.
    expect(call.mock.calls.at(-2)?.[1]).toEqual({
      input: { remoteUrl: "https://github.com/o/r.git", credential: "ghs_SECRET" },
    })
  })

  it("tells the supply the cone the bundle checks out", async () => {
    call.mockResolvedValueOnce({
      sourceRoot: "/data/sources/o-r",
      resolvedRef: null,
      mirrorPath: "/m",
    })
    call.mockResolvedValueOnce({ bundleId: "bundle-remote", leases: [] })

    await acquireWorkspaceBundleFromRemote({
      remoteUrl: "https://github.com/o/r.git",
      bundle: {
        ownerType: "session",
        ownerRef: "session-remote",
        environmentKind: "managed",
        base: { kind: "remoteDefault" },
        provisioning: { sparsePaths: ["apps/web"] },
      },
    })

    // A worktree checking out more than the mirror was asked for fails, so
    // both sides get the same cone.
    expect(call.mock.calls.at(-2)).toEqual([
      "task_workspace_remote_source_ensure",
      { input: { remoteUrl: "https://github.com/o/r.git", sparsePaths: ["apps/web"] } },
    ])
    expect(call).toHaveBeenLastCalledWith("task_workspace_bundle_acquire", {
      input: expect.objectContaining({ provisioning: { sparsePaths: ["apps/web"] } }),
    })
  })

  it("begins tracking inside a Registry bundle lease without reprovisioning", async () => {
    const input = {
      taskId: "task-1",
      sessionId: "session-1",
      runId: "run-1",
      agentId: "built-in",
      agentKind: "in-app",
      workspaceRoot: "/isolated/repo",
    }
    call.mockResolvedValueOnce({
      taskId: "task-1",
      runId: "run-1",
      executionRoot: "/isolated/repo",
      state: "running",
    })

    await beginTaskWorkspaceBundleTurn("bundle-1", "primary", input)

    expect(call).toHaveBeenCalledWith("task_workspace_bundle_begin", {
      bundleId: "bundle-1",
      logicalRootId: "primary",
      input,
    })
  })

  describe("a conversation whose working copy is still held", () => {
    const input = {
      taskId: "task-1",
      sessionId: "session-1",
      runId: "run-1",
      agentId: "built-in",
      agentKind: "in-app",
      workspaceRoot: "/isolated/repo",
    }
    const lease = {
      bundleTurnId: "turn-2",
      bundleId: "bundle-1",
      primaryLogicalRootId: "primary",
      primaryAlias: "/isolated/repo",
      additionalAliases: [],
      runs: [
        {
          workspaceId: "ws-primary",
          logicalRootIds: ["primary"],
          run: {
            taskId: "task-primary",
            runId: "run-primary",
            executionRoot: "/isolated/repo",
            state: "running",
          },
        },
      ],
      state: "running",
      createdAt: 1,
      settledAt: null,
    }

    // The reload case. A turn nothing is driving any more held the execution
    // root, and before this the conversation was refused for good.
    it("releases what this browser abandoned, then begins", async () => {
      call
        .mockRejectedValueOnce(new Error("pipeline workspace is already active: session-1"))
        .mockResolvedValueOnce(lease)
      reclaim.mockResolvedValue(["turn-1"])

      await expect(
        beginWorkspaceBundleTurn(
          "bundle-1",
          { primaryLogicalRootId: "primary", run: input },
          undefined,
          true
        )
      ).resolves.toMatchObject({ bundleTurnId: "turn-2" })
      expect(reclaim).toHaveBeenCalledWith("session-1", { kind: "local" })
      expect(call).toHaveBeenCalledTimes(2)
      for (const args of call.mock.calls)
        expect(args[1]).toMatchObject({ executorStopRequired: true })
    })

    // Nothing was released, so the turn holding the root is live somewhere and
    // the refusal was right. Retrying would only refuse again, and swallowing
    // it would send a turn with no working copy.
    it("keeps the refusal when nothing was abandoned", async () => {
      call.mockRejectedValue(new Error("pipeline workspace is already active: session-1"))
      reclaim.mockResolvedValue([])

      await expect(
        beginWorkspaceBundleTurn("bundle-1", { primaryLogicalRootId: "primary", run: input })
      ).rejects.toThrow("already active")
      expect(call).toHaveBeenCalledTimes(1)
    })

    // Only this one refusal is retried. Any other failure is the host saying
    // something a second identical call cannot change.
    it("does not retry a different failure", async () => {
      call.mockRejectedValue(new Error("workspace is not a directory: /isolated/repo"))
      await expect(
        beginWorkspaceBundleTurn("bundle-1", { primaryLogicalRootId: "primary", run: input })
      ).rejects.toThrow("not a directory")
      expect(reclaim).not.toHaveBeenCalled()
      expect(call).toHaveBeenCalledTimes(1)
    })

    // A host that defers the whole plane still answers null rather than
    // throwing, which is what lets a turn run unmanaged.
    it("still defers to a host that will not run the plane", async () => {
      call.mockRejectedValue(new Error("remote control is not authorized"))
      await expect(
        beginWorkspaceBundleTurn("bundle-1", { primaryLogicalRootId: "primary", run: input })
      ).resolves.toBeNull()
      expect(reclaim).not.toHaveBeenCalled()
    })

    it("records the turn it opened so a later page can release it", async () => {
      call.mockResolvedValueOnce(lease)
      await beginWorkspaceBundleTurn("bundle-1", { primaryLogicalRootId: "primary", run: input })
      expect(remember).toHaveBeenCalledWith(
        expect.objectContaining({ bundleTurnId: "turn-2", sessionId: "session-1" })
      )
    })
  })

  it.each(["summary", "reactivated", "settle", "same"])(
    "T005 projects a workspace summary only to the account that opened the turn (%s)",
    async (phase) => {
      projectRun.mockClear()
      const run = {
        taskId: "task",
        sessionId: "session",
        runId: "run",
        executionRunId: "manual-1",
        agentId: "scheduler",
        agentKind: "scheduled-external-agent",
        workspaceRoot: "/repo",
        executionRoot: "/isolated",
        surface: "scheduler",
        state: "running",
      }
      call
        .mockResolvedValueOnce({
          bundleTurnId: "turn",
          primaryLogicalRootId: "primary",
          runs: [{ logicalRootIds: ["primary"], run }],
        })
        .mockImplementationOnce(async () => {
          if (phase === "settle") mockDatabaseName = "account-B"
          return { runs: [{ runId: run.runId, state: "ready", resources: [] }] }
        })
        .mockImplementationOnce(async () => {
          if (phase === "summary") mockDatabaseName = "account-B"
          if (phase === "reactivated") mockDatabaseEpoch++
          return { counts: {}, eventCount: 0 }
        })
      try {
        await beginWorkspaceBundleTurn("bundle", { primaryLogicalRootId: "primary", run })
        await settleWorkspaceBundleTurn("turn", "ready")
        expect(projectRun).toHaveBeenCalledTimes(phase === "same" ? 1 : 0)
      } finally {
        mockDatabaseName = "account-A"
      }
    }
  )

  it("begins and settles a persisted multi-root bundle turn as one host transaction", async () => {
    const input = {
      taskId: "task-1",
      sessionId: "session-1",
      runId: "run-1",
      agentId: "built-in",
      agentKind: "in-app",
      workspaceRoot: "/isolated/repo",
    }
    call
      .mockResolvedValueOnce({
        bundleTurnId: "turn-1",
        bundleId: "bundle-1",
        primaryLogicalRootId: "primary",
        primaryAlias: "/isolated/repo",
        additionalAliases: ["/isolated/notes"],
        runs: [
          {
            workspaceId: "ws-primary",
            logicalRootIds: ["primary"],
            run: {
              taskId: "task-primary",
              runId: "run-primary",
              executionRoot: "/isolated/repo",
              state: "running",
            },
          },
          {
            workspaceId: "ws-notes",
            logicalRootIds: ["notes"],
            run: {
              taskId: "task-notes",
              runId: "run-notes",
              executionRoot: "/isolated/notes",
              state: "running",
            },
          },
        ],
        state: "running",
        createdAt: 1,
        settledAt: null,
      })
      .mockResolvedValueOnce({
        bundleTurnId: "turn-1",
        bundleId: "bundle-1",
        state: "ready",
        runs: [
          {
            workspaceId: "ws-primary",
            logicalRootIds: ["primary"],
            runId: "run-primary",
            state: "ready",
            resources: [],
          },
          {
            workspaceId: "ws-notes",
            logicalRootIds: ["notes"],
            runId: "run-notes",
            state: "ready",
            resources: [],
          },
        ],
        resources: [],
        settledAt: 2,
      })

    await beginWorkspaceBundleTurn(
      "bundle-1",
      {
        primaryLogicalRootId: "primary",
        run: input,
      },
      undefined,
      true
    )
    await settleWorkspaceBundleTurn("turn-1", "ready")

    expect(Object.keys(useTaskWorkspaceStore.getState().activeByRun).sort()).toEqual([
      "run-notes",
      "run-primary",
    ])
    expect(useTaskWorkspaceStore.getState().activeBySession["session-1"].runId).toBe("run-primary")
    expect(useTaskWorkspaceStore.getState().activeByRun["run-notes"].state).toBe("ready")

    expect(call.mock.calls).toEqual([
      [
        "task_workspace_bundle_turn_begin",
        {
          bundleId: "bundle-1",
          request: { primaryLogicalRootId: "primary", run: input },
          executorStopRequired: true,
        },
      ],
      [
        "task_workspace_bundle_turn_settle",
        {
          bundleTurnId: "turn-1",
          finalState: "ready",
        },
      ],
    ])
  })

  it("routes protected environment lifecycle actions through the Registry", async () => {
    call
      .mockResolvedValueOnce({ workspaceId: "ws-1", environmentKind: "permanent" })
      .mockResolvedValueOnce({ workspaceId: "ws-2", state: "archived" })
      .mockResolvedValueOnce({ workspaceId: "ws-2", state: "active" })
      .mockResolvedValueOnce(undefined)

    await makeManagedWorkspacePermanent("ws-1")
    await archiveManagedWorkspace("ws-2")
    await restoreManagedWorkspace("ws-2")
    await deleteManagedWorkspace("ws-2")

    expect(call.mock.calls).toEqual([
      ["task_workspace_managed_permanent", { workspaceId: "ws-1" }],
      ["task_workspace_managed_archive", { workspaceId: "ws-2" }],
      ["task_workspace_managed_restore", { workspaceId: "ws-2" }],
      ["task_workspace_managed_delete", { workspaceId: "ws-2" }],
    ])
  })

  it("creates a promotion branch through the ownership-validated host command", async () => {
    call.mockResolvedValueOnce({ workspaceId: "ws-1", branch: "feature/review" })

    await createWorkspaceBranch("ws-1", "feature/review")

    expect(call).toHaveBeenCalledWith("task_workspace_environment_create_branch", {
      workspaceId: "ws-1",
      branch: "feature/review",
    })
  })

  it("rolls a promotion branch back through the ownership-validated host command", async () => {
    call.mockResolvedValueOnce({ workspaceId: "ws-1", branch: null })

    await deleteWorkspaceBranch("ws-1", "agent/run/alice/task")

    expect(call).toHaveBeenCalledWith("task_workspace_environment_delete_branch", {
      workspaceId: "ws-1",
      branch: "agent/run/alice/task",
    })
  })

  it("adopts imported environments only through the explicit Registry command", async () => {
    call.mockResolvedValueOnce({ workspaceId: "ws-imported", environmentKind: "managed" })

    await adoptManagedWorkspace("ws-imported")

    expect(call).toHaveBeenCalledWith("task_workspace_managed_adopt", {
      workspaceId: "ws-imported",
    })
  })

  it("adopts a selected manual worktree only after host identity revalidation", async () => {
    call.mockResolvedValueOnce({ workspaceId: "ws-adopted", environmentKind: "managed" })

    await adoptWorkspaceEnvironment("git:manual-id", "/repo", "/repo/.worktrees/feature")

    expect(call).toHaveBeenCalledWith("task_workspace_environment_adopt", {
      environmentId: "git:manual-id",
      sourceRoot: "/repo",
      path: "/repo/.worktrees/feature",
    })
  })

  it("reconciles signed and imported worktrees through the host", async () => {
    call.mockResolvedValueOnce({ reclaimed: ["ws-1"], orphaned: [], imported: [] })

    await reconcileManagedWorkspaces()

    expect(call).toHaveBeenCalledWith("task_workspace_reconcile")
  })

  it("exposes host-owned maintenance execution and durable history", async () => {
    call
      .mockResolvedValueOnce({
        startedAt: 1,
        finishedAt: 2,
        reconcile: { reclaimed: [], orphaned: [], imported: [] },
        reclaimedWorkspaceIds: [],
        expiredSnapshotTaskIds: [],
        removedBlobCount: 0,
        reclaimedBytes: 0,
        events: [],
      })
      .mockResolvedValueOnce({ items: [{ eventId: "event-1", kind: "reconciled" }] })

    await runWorkspaceMaintenance()
    await expect(listWorkspaceMaintenanceEvents({ pageSize: 100 })).resolves.toEqual({
      items: [{ eventId: "event-1", kind: "reconciled" }],
    })

    expect(call.mock.calls).toEqual([
      ["task_workspace_maintenance_run", { request: { now: null } }],
      ["task_workspace_maintenance_events", { pageSize: 100 }],
    ])
  })

  it("restores a historical content-addressed snapshot", async () => {
    call.mockResolvedValueOnce({ runId: "run:session:1", executionRoot: "/isolated" })
    await expect(restoreTaskWorkspaceSnapshot("run:session:1")).resolves.toEqual(
      expect.objectContaining({ executionRoot: "/isolated" })
    )
    expect(call).toHaveBeenCalledWith("task_workspace_restore_snapshot", {
      runId: "run:session:1",
    })
  })

  it("forwards the one-shot irreversible apply override", async () => {
    call
      .mockResolvedValueOnce({ state: "applied", revision: 2, conflicts: [] })
      .mockResolvedValueOnce({ runId: "run:session:1", state: "applied" })

    await applyTaskWorkspace("run:session:1", [], true)

    expect(call).toHaveBeenCalledWith("task_workspace_apply", {
      runId: "run:session:1",
      selection: [],
      allowIrreversible: true,
    })
    expect(recordOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ runId: "run:session:1" }),
      "apply",
      undefined,
      { databaseName: "account-A" }
    )
  })

  it.each(["apply", "undo", "keepCurrent"])(
    "keeps the native %s result without projecting into a database selected during its wait",
    async (kind) => {
      mockDatabaseName = "account-A"
      let finish!: (value: { state: string; revision: number; conflicts: [] }) => void
      call.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve
          })
      )
      const running =
        kind === "apply"
          ? applyTaskWorkspace("run:session:1")
          : kind === "undo"
            ? undoTaskWorkspace("run:session:1")
            : resolveTaskWorkspaceConflict("run:session:1", "keepCurrent")
      while (!finish) await new Promise((resolve) => setTimeout(resolve, 0))
      mockDatabaseName = "account-B"
      const outcome = {
        state: kind === "apply" ? "applied" : "reverted",
        revision: 2,
        conflicts: [] as [],
      }
      finish(outcome)
      await expect(running).resolves.toEqual(outcome)
      expect(recordOutcome).not.toHaveBeenCalled()
      expect(call).toHaveBeenCalledTimes(1)
      mockDatabaseName = "account-A"
    }
  )

  it("applies a multi-root handoff through one persisted Bundle transaction", async () => {
    const request = {
      bundleTurnId: "turn-1",
      selections: [
        {
          workspaceId: "ws-1",
          logicalRootId: "primary",
          selection: [{ path: "src/app.ts", hunkIds: ["h1"] }],
        },
      ],
      allowIrreversible: false,
    }
    call.mockResolvedValueOnce({
      bundleTurnId: "turn-1",
      outcome: {
        bundleId: "bundle-1",
        applied: ["ws-1"],
        rolledBack: [],
        conflicts: [],
        state: "active",
      },
    })

    await applyWorkspaceBundle("bundle-1", request)

    expect(call).toHaveBeenCalledWith("task_workspace_bundle_apply", {
      bundleId: "bundle-1",
      request,
    })
  })

  it("recovers the persisted outcome of a multi-root handoff", async () => {
    call.mockResolvedValueOnce({ bundleTurnId: "turn-1", outcome: { state: "applied" } })

    await getBundleHandoffOutcome("turn-1")

    expect(call).toHaveBeenCalledWith("task_workspace_bundle_handoff_get", {
      bundleTurnId: "turn-1",
    })
  })

  it("retries only the persisted conflicted Bundle handoff request", async () => {
    const request = {
      bundleTurnId: "turn-1",
      selections: [],
      allowIrreversible: false,
    }
    call.mockResolvedValueOnce({ bundleTurnId: "turn-1", request, outcome: { state: "applied" } })

    await retryWorkspaceBundleHandoff("bundle-1", request)

    expect(call).toHaveBeenCalledWith("task_workspace_bundle_handoff_retry", {
      bundleId: "bundle-1",
      request,
    })
  })

  it("undoes and recovers the persisted Bundle handoff as one transaction", async () => {
    call
      .mockResolvedValueOnce({ bundleTurnId: "turn-1", bundleId: "bundle-1", state: "active" })
      .mockResolvedValueOnce({ bundleTurnId: "turn-1", bundleId: "bundle-1", state: "active" })

    await undoWorkspaceBundleHandoff("bundle-1", "turn-1")
    await getBundleHandoffUndoOutcome("turn-1")

    expect(call.mock.calls).toEqual([
      ["task_workspace_bundle_handoff_undo", { bundleId: "bundle-1", bundleTurnId: "turn-1" }],
      ["task_workspace_bundle_handoff_undo_get", { bundleTurnId: "turn-1" }],
    ])
  })

  it("walks the resource index to its end and folds repeats onto the newest", async () => {
    const entry = (sessionId: string, path: string, changedAt: number) => ({
      sessionId,
      taskId: "task",
      runId: "run",
      workspaceRoot: "/repo",
      executionRoot: "/exec",
      path,
      kind: "created",
      oldPath: null,
      mediaType: "text/markdown",
      size: 1,
      hash: null,
      binary: false,
      firstChangedAt: changedAt,
      changedAt,
      adoption: "applied" as const,
    })
    call
      .mockResolvedValueOnce({ items: [entry("s1", "a.md", 3)], nextPageToken: "o1" })
      .mockResolvedValueOnce({ items: [entry("s1", "a.md", 2), entry("s2", "a.md", 1)] })

    const entries = await listTaskResourceIndex()

    expect(entries.map((e) => [e.sessionId, e.path, e.changedAt])).toEqual([
      ["s1", "a.md", 3],
      ["s2", "a.md", 1],
    ])
    expect(call.mock.calls).toEqual([
      ["task_workspace_list_resource_index", { pageSize: 500 }],
      ["task_workspace_list_resource_index", { pageSize: 500, pageToken: "o1" }],
    ])
  })

  it("tells listeners after each ledger write that landed, and never after one that failed", async () => {
    const heard = jest.fn()
    const stop = onTaskWorkspaceLedgerChange(heard)
    call.mockResolvedValue({ state: "conflict", revision: 2, conflicts: [] })
    await applyTaskWorkspace("run-1")
    await undoTaskWorkspace("run-1")
    await resolveTaskWorkspaceConflict("run-1", "keepCurrent")
    call.mockResolvedValue([])
    await settleTaskWorkspaceRun("run-1")
    call.mockResolvedValue({ removedTaskIds: [], removedBlobCount: 0, reclaimedBytes: 0 })
    await pruneTaskWorkspaces()
    expect(heard).toHaveBeenCalledTimes(5)
    call.mockRejectedValueOnce(new Error("refused"))
    await expect(applyTaskWorkspace("run-1")).rejects.toThrow("refused")
    expect(heard).toHaveBeenCalledTimes(5)
    // A listener that throws does not stop the write or the others.
    const second = jest.fn()
    const stopThrowing = onTaskWorkspaceLedgerChange(() => {
      throw new Error("listener")
    })
    const stopSecond = onTaskWorkspaceLedgerChange(second)
    const quiet = jest.spyOn(console, "error").mockImplementation(() => undefined)
    call.mockResolvedValue([])
    await settleTaskWorkspaceRun("run-1")
    expect(second).toHaveBeenCalledTimes(1)
    quiet.mockRestore()
    stop()
    stopThrowing()
    stopSecond()
    await settleTaskWorkspaceRun("run-1")
    expect(heard).toHaveBeenCalledTimes(6)
  })

  it("reads a change's captured bytes by run and path, a slice at most 4 MiB", async () => {
    call.mockResolvedValue({ dataBase64: "", offset: 0, bytesRead: 0, size: 9, eof: false })
    await expect(readTaskResourceCapture("run-1", "a.md", 0, 0)).resolves.toMatchObject({ size: 9 })
    await readTaskResourceCapture("run-1", "a.md", 8, 64 * 1024 * 1024)
    expect(call.mock.calls).toEqual([
      [
        "task_workspace_read_resource_capture",
        { runId: "run-1", path: "a.md", offset: 0, length: 0 },
      ],
      [
        "task_workspace_read_resource_capture",
        { runId: "run-1", path: "a.md", offset: 8, length: 4 * 1024 * 1024 },
      ],
    ])
  })

  it("exposes durable resource timeline, summary, and manifest commands", async () => {
    call
      .mockResolvedValueOnce({ items: [{ eventId: "event-1", seq: 8 }], nextPageToken: "Yzo4" })
      .mockResolvedValueOnce({ runId: "run:session:1", eventCount: 1 })
      .mockResolvedValueOnce({ schemaVersion: 1, events: [] })

    await expect(
      listTaskResourceEvents("run:session:1", { pageSize: 25, pageToken: "Yzo3" })
    ).resolves.toEqual({ items: [{ eventId: "event-1", seq: 8 }], nextPageToken: "Yzo4" })
    await getTaskResourceSummary("run:session:1")
    await exportTaskResourceManifest("task:message", "run:session:1")

    expect(call).toHaveBeenNthCalledWith(1, "task_workspace_list_resource_events", {
      runId: "run:session:1",
      pageSize: 25,
      pageToken: "Yzo3",
    })
    expect(call).toHaveBeenNthCalledWith(2, "task_workspace_get_resource_summary", {
      runId: "run:session:1",
    })
    expect(call).toHaveBeenNthCalledWith(3, "task_workspace_export_resource_manifest", {
      taskId: "task:message",
      runId: "run:session:1",
    })
  })

  it("records tool evidence as a provisional causal hint", async () => {
    call.mockResolvedValueOnce({ eventId: "event-tool", evidence: "tool" })
    await recordTaskResourceToolEvent({
      runId: "run:session:1",
      path: "src/a.ts",
      kind: "modified",
      toolCallId: "tool-1",
    })
    expect(call).toHaveBeenCalledWith("task_workspace_record_tool_event", {
      runId: "run:session:1",
      path: "src/a.ts",
      kind: "modified",
      toolCallId: "tool-1",
    })
  })
})

describe("settling a bundle turn", () => {
  it("forwards both unproven stop and later positive stop observations to the Host", async () => {
    call.mockResolvedValue({
      bundleTurnId: "turn-stop",
      bundleId: "bundle",
      state: "cancelled",
      runs: [],
      resources: [],
      settledAt: 1,
    })
    await settleWorkspaceBundleTurn("turn-stop", "cancelled", undefined, true)
    await settleWorkspaceBundleTurn("turn-stop", "cancelled", undefined, false)
    expect(call).toHaveBeenNthCalledWith(1, "task_workspace_bundle_turn_settle", {
      bundleTurnId: "turn-stop",
      finalState: "cancelled",
      executorStopUnproven: true,
    })
    expect(call).toHaveBeenNthCalledWith(2, "task_workspace_bundle_turn_settle", {
      bundleTurnId: "turn-stop",
      finalState: "cancelled",
      executorStopUnproven: false,
    })
  })
  // The defect: a bundle turn's run id is `run:<session>:<n>:<workspace>`, and
  // the guard compared it against the unsuffixed `runIdForTurn`. It never
  // matched, so no managed chat turn ever settled, the run stayed `running`,
  // and the session's NEXT turn was refused with "pipeline workspace is already
  // active" for good.
  it("recognises a turn whose run id carries a per-workspace suffix", async () => {
    useTaskWorkspaceStore.getState().activate({
      taskId: "task-workspace:session",
      runId: `${runIdForTurn("session", 4)}:ws-a`,
      executionRunId: runIdForTurn("session", 4),
      bundleTurnId: "turn-1",
      sessionId: "session",
      workspaceRoot: "/repo",
      executionRoot: "/isolated/a",
      state: "running",
    })
    call.mockResolvedValueOnce({
      bundleTurnId: "turn-1",
      runs: [{ runId: `${runIdForTurn("session", 4)}:ws-a`, resources: [] }],
    })

    await expect(settleTaskWorkspaceTurn("session", 4, "failed")).resolves.toEqual([])
    expect(call).toHaveBeenCalledWith("task_workspace_bundle_turn_settle", {
      bundleTurnId: "turn-1",
      finalState: "failed",
    })
  })

  // One turn owns one run per distinct physical workspace, and only the last
  // activation survives in `activeBySession`. Settling that run alone would
  // strand every additional root's run.
  it("settles the turn rather than the one run it happens to be holding", async () => {
    useTaskWorkspaceStore.getState().activate({
      taskId: "task-workspace:session",
      runId: `${runIdForTurn("session", 5)}:ws-primary`,
      executionRunId: runIdForTurn("session", 5),
      bundleTurnId: "turn-2",
      sessionId: "session",
      workspaceRoot: "/repo",
      executionRoot: "/isolated/primary",
      state: "running",
    })
    call.mockResolvedValueOnce({
      bundleTurnId: "turn-2",
      runs: [
        { runId: `${runIdForTurn("session", 5)}:ws-a`, resources: [] },
        { runId: `${runIdForTurn("session", 5)}:ws-b`, resources: [] },
      ],
    })

    await settleTaskWorkspaceTurn("session", 5)

    expect(call).not.toHaveBeenCalledWith("task_workspace_settle", expect.anything())
    expect(call).toHaveBeenCalledWith("task_workspace_bundle_turn_settle", {
      bundleTurnId: "turn-2",
      finalState: "ready",
    })
  })

  // The chat store's per-session counter has already moved on by the time some
  // settle edges fire, so a derived turn id disagreed with the live run and the
  // settle was skipped. `activeBySession` is by construction the one run this
  // session has open, so the counter must not be able to veto it.
  it("settles the session's open run whatever the caller's turn counter says", async () => {
    useTaskWorkspaceStore.getState().activate({
      taskId: "task-workspace:session",
      runId: `${runIdForTurn("session", 6)}:ws-a`,
      executionRunId: runIdForTurn("session", 6),
      bundleTurnId: "turn-3",
      sessionId: "session",
      workspaceRoot: "/repo",
      executionRoot: "/isolated/a",
      state: "running",
    })
    call.mockResolvedValueOnce({ bundleTurnId: "turn-3", runs: [] })

    await settleTaskWorkspaceTurn("session", 7)

    expect(call).toHaveBeenCalledWith("task_workspace_bundle_turn_settle", {
      bundleTurnId: "turn-3",
      finalState: "ready",
    })
  })

  it("has nothing to settle for a session with no open run", async () => {
    await expect(settleTaskWorkspaceTurn("session-with-none", 1)).resolves.toBeNull()
  })
})

describe("settlement run ownership", () => {
  beforeEach(() => {
    call.mockReset()
    useTaskWorkspaceStore.getState().clear()
  })

  it.each([
    ["running", "failed"],
    ["settling", "cancelled"],
  ] as const)("retains the %s owner until the Host acknowledges %s", async (state, finalState) => {
    useTaskWorkspaceStore.getState().activate({
      taskId: "task",
      runId: "run",
      sessionId: "session",
      workspaceRoot: "/repo",
      executionRoot: "/repo",
      state,
    })
    let acknowledge!: (resources: unknown[]) => void
    let enter!: () => void
    const entered = new Promise<void>((resolve) => {
      enter = resolve
    })
    call.mockImplementationOnce(() => {
      enter()
      return new Promise((resolve) => {
        acknowledge = resolve
      })
    })
    const pending = settleTaskWorkspaceTurn("session", 1, finalState)
    await entered
    useTaskWorkspaceStore.getState().reconcileRun("run", [])
    expect(useTaskWorkspaceStore.getState().activeByRun.run.state).toBe(state)
    expect(useTaskWorkspaceStore.getState().ownedRunBySession.session).toBe("run")
    acknowledge([])
    await expect(pending).resolves.toEqual([])
    expect(useTaskWorkspaceStore.getState().activeByRun.run.state).toBe(finalState)
    expect(useTaskWorkspaceStore.getState().ownedRunBySession.session).toBeUndefined()
  })

  it.each([false, true])(
    "does not reconcile a newer session run after delayed settle (bundle=%s)",
    async (bundle) => {
      const old = {
        taskId: "old-task",
        runId: "old-run",
        sessionId: "same-session",
        workspaceRoot: "/old",
        executionRoot: "/old",
        state: "running" as const,
        ...(bundle ? { bundleTurnId: "old-bundle" } : {}),
      }
      const next = {
        taskId: "next-task",
        runId: "next-run",
        sessionId: "same-session",
        workspaceRoot: "/next",
        executionRoot: "/next",
        state: "running" as const,
      }
      const resources = [{ runId: "old-run", path: "old.ts", origin: "agent", kind: "modified" }]
      let finish!: (value: unknown) => void
      let started!: () => void
      const entered = new Promise<void>((resolve) => {
        started = resolve
      })
      call.mockImplementationOnce(() => {
        started()
        return new Promise((resolve) => {
          finish = resolve
        })
      })
      useTaskWorkspaceStore.getState().activate(old)
      const settling = settleTaskWorkspaceTurn("same-session", 1)
      await entered
      useTaskWorkspaceStore.getState().activate(next)
      finish(
        bundle
          ? { bundleTurnId: "old-bundle", runs: [{ runId: "old-run", state: "ready", resources }] }
          : resources
      )
      await expect(settling).resolves.toEqual(resources)
      const state = useTaskWorkspaceStore.getState()
      expect(state.activeBySession["same-session"]).toMatchObject({
        runId: "next-run",
        state: "running",
      })
      expect(state.activeByRun["next-run"].state).toBe("running")
      expect(state.activeByRun["old-run"].state).toBe("ready")
      expect(state.ownedRunBySession["same-session"]).toBe("next-run")
      expect(state.resourcesByTask["next-task"]).toBeUndefined()
      expect(state.resourcesByTask["old-task"]).toEqual(resources)
    }
  )

  it("does not settle a previous ready run for a later turn in the same conversation", async () => {
    useTaskWorkspaceStore.getState().activate({
      taskId: "old-task",
      runId: "old-run",
      sessionId: "same-session",
      workspaceRoot: "/old",
      executionRoot: "/old",
      state: "ready",
    })
    await expect(settleTaskWorkspaceTurn("same-session", 2)).resolves.toBeNull()
    expect(call).not.toHaveBeenCalled()
  })
})

describe("the lookups that answer null", () => {
  beforeEach(() => call.mockReset())

  it("preserves the host's absent workspace, bundle, turn, and patch values", async () => {
    call.mockResolvedValue(null)
    for (const lookup of [
      workspaceClient.getTaskWorkspace,
      workspaceClient.getManagedWorkspace,
      workspaceClient.getWorkspaceBundle,
      workspaceClient.getWorkspaceBundleTurn,
      workspaceClient.getTaskPatchSet,
    ]) {
      await expect(lookup("absent")).resolves.toBeNull()
    }
  })
  /**
   * Six task-workspace getters are `T | null` in TypeScript and `Option` in
   * Rust, and the client is built around that: `getWorkspaceBundle` answering
   * null is exactly how `ensureSessionExecutionBundle` learns to acquire a
   * fresh bundle. Typing them as a bare object in the response contract turned
   * that ordinary answer into a `contract_output_violation` 500, which every
   * companion hit after a host-side workspace reset or GC.
   */
  it("keeps null in the response contract for every nullable getter", async () => {
    const { readFileSync } = await import("node:fs")
    const { join } = await import("node:path")
    const { default: Ajv } = await import("ajv")
    const contract = JSON.parse(
      readFileSync(join(process.cwd(), "protocol/companion-response-schemas.json"), "utf8")
    ) as {
      $defs: Record<string, object>
      commands: Record<string, object>
    }
    const ajv = new Ajv({ strict: false, validateFormats: false })

    for (const command of [
      "task_workspace_bundle_get",
      "task_workspace_get",
      "task_workspace_managed_get",
      "task_workspace_bundle_turn_get",
      "task_workspace_bundle_handoff_get",
      "task_workspace_bundle_handoff_undo_get",
    ]) {
      const validate = ajv.compile({ $defs: contract.$defs, ...contract.commands[command] })
      expect(validate(null)).toBe(true)
    }
  })
})

describe("resource queries and host refusals", () => {
  beforeEach(() => {
    call.mockReset()
    useTaskWorkspaceStore.getState().clear()
  })

  it("preserves range and sensitive-file authorization on resource reads", async () => {
    const refusal = new Error("sensitive resource requires authorization")
    call.mockRejectedValue(refusal)
    await expect(workspaceClient.readTaskResource("run", ".env.local")).rejects.toBe(refusal)
    await expect(workspaceClient.readTaskResourceDiff("run", ".env.local")).rejects.toBe(refusal)
    const page = { content: "part", truncated: true, nextOffset: 4096 }
    call.mockResolvedValue(page)
    await expect(
      workspaceClient.readTaskResource("run", ".env.local", {
        offset: 2048,
        maxBytes: 2048,
        allowSensitive: true,
      })
    ).resolves.toBe(page)
    expect(call).toHaveBeenLastCalledWith("task_resource_read_text", {
      runId: "run",
      relPath: ".env.local",
      offset: 2048,
      maxBytes: 2048,
      allowSensitive: true,
    })
  })

  it("preserves empty resource histories and bounded prune results", async () => {
    call.mockResolvedValue([])
    await expect(workspaceClient.listTaskRuns("task")).resolves.toEqual([])
    await expect(workspaceClient.listTaskResources("task")).resolves.toEqual([])
    const report = { removedTaskIds: [], removedBlobCount: 0, reclaimedBytes: 0 }
    call.mockResolvedValue(report)
    await expect(workspaceClient.pruneTaskWorkspaces()).resolves.toBe(report)
    const refusal = new Error("workspace is in use")
    call.mockRejectedValue(refusal)
    await expect(workspaceClient.pinTaskWorkspace("task", false)).rejects.toBe(refusal)
  })

  it("does not hide a settle failure or turn a successful undo into an accounting failure", async () => {
    const refusal = new Error("unknown run")
    call.mockRejectedValue(refusal)
    await expect(workspaceClient.settleTaskWorkspaceRun("absent")).rejects.toBe(refusal)
    call.mockReset().mockResolvedValueOnce([])
    await expect(workspaceClient.settleTaskWorkspaceRunWithProjection("run")).resolves.toEqual([])
    const undo = { state: "reverted" }
    call
      .mockReset()
      .mockResolvedValueOnce(undo)
      .mockRejectedValueOnce(new Error("accounting unavailable"))
    await expect(workspaceClient.undoTaskWorkspace("run")).resolves.toBe(undo)
  })

  it.each(["forbidden", new Error("unknown command"), new Error("disk failed")])(
    "only defers authorization/unavailable-host errors when beginning work: %s",
    async (failure) => {
      const input = {
        taskId: "task",
        sessionId: "session",
        runId: "run",
        workspaceRoot: "/repo",
        agentId: "built-in",
        agentKind: "in-app",
        base: { kind: "gitRef", gitRef: "main" },
      } as Parameters<typeof beginTaskWorkspaceTurn>[0]
      call.mockRejectedValue(failure)
      const unexpected = failure instanceof Error && failure.message === "disk failed"
      for (const operation of [
        () => beginTaskWorkspaceTurn(input),
        () => beginTaskWorkspaceBundleTurn("bundle", "root", input),
      ]) {
        if (unexpected) await expect(operation()).rejects.toBe(failure)
        else await expect(operation()).resolves.toBeNull()
      }
    }
  )

  it("retains execution trace metadata when a task or bundle root is activated", async () => {
    const input = {
      taskId: "task",
      sessionId: "session",
      runId: "run",
      workspaceRoot: "/repo",
      agentId: "built-in",
      agentKind: "in-app",
      base: { kind: "gitRef", gitRef: "main" },
      executionRunId: "execution",
      traceId: "trace",
      traceSpanId: "span",
      surface: "chat",
    } as Parameters<typeof beginTaskWorkspaceTurn>[0]
    call.mockResolvedValue({
      taskId: "task",
      runId: "run",
      executionRoot: "/isolated",
      state: "running",
    })
    await beginTaskWorkspaceTurn(input)
    await beginTaskWorkspaceBundleTurn("bundle", "root", input)
    expect(useTaskWorkspaceStore.getState().activeByRun.run).toEqual(
      expect.objectContaining({
        executionRunId: "execution",
        traceId: "trace",
        traceSpanId: "span",
        surface: "chat",
      })
    )
  })
})

describe("explicit Local capture compatibility", () => {
  const input = {
    taskId: "local-task",
    sessionId: "local-session",
    runId: "local-run",
    agentId: "built-in",
    agentKind: "in-app",
    workspaceRoot: "/chosen/local",
  }
  it("rejects an old Host that ignores observeInPlace and cancels its isolated run", async () => {
    call
      .mockResolvedValueOnce({
        taskId: "local-task",
        runId: "local-run",
        isolationKind: "shadow",
        executionRoot: "/unexpected/isolation",
        state: "running",
      })
      .mockResolvedValueOnce([])
    await expect(beginObservedTaskWorkspaceTurn(input)).rejects.toThrow("in-place")
    expect(call).toHaveBeenCalledWith("task_workspace_settle", {
      runId: "local-run",
      finalState: "cancelled",
    })
  })

  it("accepts the Host's observed discriminator even when it canonicalizes a path alias", async () => {
    const run = {
      taskId: "local-task",
      runId: "local-run",
      isolationKind: "observed",
      executionRoot: "/canonical/local",
      state: "running",
    }
    call.mockResolvedValueOnce(run)
    await expect(beginObservedTaskWorkspaceTurn(input)).resolves.toEqual(run)
    expect(call).toHaveBeenCalledWith("task_workspace_begin", {
      input: { ...input, observeInPlace: true, base: { kind: "workingState" } },
    })
  })
})

describe("the settle retains its gesture approval", () => {
  it("settles and aborts the captured Host A after the ambient selection becomes Host B", async () => {
    const a = { kind: "remote" as const, hostId: "host-a" }
    const b = { kind: "remote" as const, hostId: "host-b" }
    const remoteCall = jest.fn().mockResolvedValue({ bundleTurnId: "authority-turn", runs: [] })
    ;(captureTaskWorkspaceOrigin as jest.Mock).mockReturnValueOnce(b)
    ;(openTaskWorkspaceOrigin as jest.Mock)
      .mockImplementationOnce(async (origin) => ({
        origin,
        transport: { call: remoteCall },
        assertCurrent: jest.fn(),
        close: jest.fn(),
      }))
      .mockImplementationOnce(async (origin) => ({
        origin,
        transport: { call: remoteCall },
        assertCurrent: jest.fn(),
        close: jest.fn(),
      }))
    useTaskWorkspaceStore.getState().activate({
      taskId: "task-a",
      runId: "run-a",
      sessionId: "session-a",
      workspaceRoot: "/repo/a",
      executionRoot: "/execution/a",
      state: "running",
      bundleTurnId: "authority-turn",
      origin: a,
    })
    await settleTaskWorkspaceTurn("session-a", 1)
    await abortWorkspaceBundleTurn("authority-turn", a)
    expect(remoteCall).toHaveBeenCalledWith("task_workspace_bundle_turn_settle", {
      bundleTurnId: "authority-turn",
      finalState: "ready",
    })
    expect(remoteCall).toHaveBeenCalledWith("task_workspace_bundle_turn_abort", {
      bundleTurnId: "authority-turn",
    })
    expect(openTaskWorkspaceOrigin).toHaveBeenCalledWith(a)
    expect(openTaskWorkspaceOrigin).not.toHaveBeenCalledWith(b)
    expect(userAction).not.toHaveBeenCalled()
    expect(call).not.toHaveBeenCalled()
  })
  /**
   * The settle is driven by the chat status edge, not by
   * `openWorkspaceBundleTurnLease`, so the turn scope that covered the rest of
   * the turn is closed by then and no one-shot lease is parked. Called bare it
   * was answered `interactive_approval_required`, the `catch` swallowed the
   * refusal, and the run stayed `running` after a turn that had completed
   * perfectly, wedging the session's next turn.
   */
  it("uses the standing scope without opening a new interactive approval", async () => {
    useTaskWorkspaceStore.getState().activate({
      taskId: "task-workspace:approved",
      runId: `${runIdForTurn("approved", 1)}:ws-a`,
      executionRunId: runIdForTurn("approved", 1),
      bundleTurnId: "turn-approved",
      sessionId: "approved",
      workspaceRoot: "/repo",
      executionRoot: "/isolated/a",
      state: "running",
    })
    call.mockResolvedValueOnce({ bundleTurnId: "turn-approved", runs: [] })

    await settleTaskWorkspaceTurn("approved", 1)

    expect(userAction).not.toHaveBeenCalled()
    expect(call).toHaveBeenCalledWith("task_workspace_bundle_turn_settle", {
      bundleTurnId: "turn-approved",
      finalState: "ready",
    })
  })

  it("closes the turn's standing scope once it settles", async () => {
    useTaskWorkspaceStore.getState().activate({
      taskId: "task-workspace:scoped",
      runId: `${runIdForTurn("scoped", 1)}:ws-a`,
      bundleTurnId: "turn-scoped",
      sessionId: "scoped",
      workspaceRoot: "/repo",
      executionRoot: "/isolated/a",
      state: "running",
    })
    call.mockResolvedValueOnce({ bundleTurnId: "turn-scoped", runs: [] })

    await settleTaskWorkspaceTurn("scoped", 1)

    // The chat controller drops the lease handle, so this is the only path that
    // ever closes the scope opened for the turn.
    expect(closeTurnScope).toHaveBeenCalledWith("turn-scoped", undefined)
  })

  // The reclaim path ends a turn by ABORTING it, and that is the path a wedged
  // conversation takes. A leak here would hold a step-up token for the full TTL
  // with nothing failing.
  it("closes the turn's scope when the turn is aborted instead", async () => {
    call.mockResolvedValueOnce({ bundleTurnId: "turn-aborted", runs: [] })

    await abortWorkspaceBundleTurn("turn-aborted")

    expect(closeTurnScope).toHaveBeenCalledWith("turn-aborted", undefined)
    expect(forget).toHaveBeenCalledWith("turn-aborted", undefined)
  })

  it("does not request another interactive approval for an unbundled settle", async () => {
    useTaskWorkspaceStore.getState().activate({
      taskId: "task-workspace:legacy",
      runId: runIdForTurn("legacy", 2),
      sessionId: "legacy",
      workspaceRoot: "/repo",
      executionRoot: "/isolated",
      state: "running",
    })
    call.mockResolvedValueOnce([]).mockResolvedValueOnce(null)

    await settleTaskWorkspaceTurn("legacy", 2)

    expect(userAction).not.toHaveBeenCalled()
    expect(call).toHaveBeenCalledWith("task_workspace_settle", {
      runId: runIdForTurn("legacy", 2),
      finalState: "ready",
    })
  })
})

describe("the settle request contract", () => {
  /**
   * Both settles hand the Host a terminal `RunState`, which is a camelCase
   * string on the wire. The bundle variant declared `finalState` as an object,
   * so every settle of a bundle turn was refused 422 and the run stayed
   * `running` after a turn that had completed, wedging the session's next turn.
   */
  it("declares finalState the same way for both settles", async () => {
    const { readFileSync } = await import("node:fs")
    const { join } = await import("node:path")
    const contract = JSON.parse(
      readFileSync(join(process.cwd(), "protocol/companion-request-schemas.json"), "utf8")
    ) as {
      commands: Record<string, { properties: { finalState?: { type?: string; enum?: string[] } } }>
    }

    const legacy = contract.commands.task_workspace_settle.properties.finalState
    const bundle = contract.commands.task_workspace_bundle_turn_settle.properties.finalState
    expect(bundle?.type).toBe("string")
    expect(bundle?.enum).toEqual(legacy?.enum)
    expect(bundle?.enum).toEqual(["ready", "failed", "cancelled"])
  })
})

/**
 * A settle is the only thing that releases a conversation's working copy. It
 * was issued exactly once and its failure was discarded: `.catch(() => null)`
 * made "nothing settled" and "the host still holds this working copy" the same
 * answer. The run stayed `running`, the session's next send was refused with
 * `pipeline workspace is already active`, and the real failure left no trace.
 */
describe("a settle that does not land", () => {
  const restores: Array<() => void> = []
  let reportedErrors: unknown[][]

  beforeEach(() => {
    // Per-describe, like every other block here: the shared `call` mock keeps a
    // queue of `...Once` values, and an unconsumed one from an earlier test
    // would be spent by the first attempt of these.
    call.mockReset()
    forget.mockReset()
    release.mockReset()
    closeTurnScope.mockReset()
    reportedErrors = []
    restores.push(
      workspaceClient.__setSettleRetryWaitForTests(async () => {}),
      (() => {
        const spy = jest
          .spyOn(console, "error")
          .mockImplementation((...args: unknown[]) => void reportedErrors.push(args))
        return () => spy.mockRestore()
      })()
    )
    useTaskWorkspaceStore.getState().activate({
      taskId: "task-workspace:wedged",
      runId: `${runIdForTurn("wedged", 1)}:ws-a`,
      bundleTurnId: "turn-wedged",
      sessionId: "wedged",
      workspaceRoot: "/repo",
      executionRoot: "/isolated/a",
      state: "running",
    })
  })

  afterEach(() => {
    while (restores.length) restores.pop()?.()
  })

  // A lease that had to be re-minted, a companion request that lost its
  // connection: transient, and a single attempt turned them into a wedge.
  it("retries a settle that fails once and keeps the run released", async () => {
    call
      .mockRejectedValueOnce(new Error("a current device-bound approval lease is required"))
      .mockResolvedValueOnce({ bundleTurnId: "turn-wedged", runs: [] })

    await expect(settleTaskWorkspaceTurn("wedged", 1)).resolves.toEqual([])

    expect(call).toHaveBeenCalledTimes(2)
    expect(forget).toHaveBeenCalledWith("turn-wedged", undefined)
    expect(release).not.toHaveBeenCalled()
    expect(reportedErrors).toEqual([])
  })

  it("gives up after a bounded number of attempts rather than retrying forever", async () => {
    call.mockRejectedValue(new Error("host unreachable"))

    await expect(settleTaskWorkspaceTurn("wedged", 1)).resolves.toBeNull()

    expect(call).toHaveBeenCalledTimes(3)
  })

  // Pinned because the shape is the decision: short, because the failures worth
  // retrying are transient, and a turn that is genuinely gone belongs to the
  // reclaim path rather than to a longer wait.
  it("backs off between attempts instead of hammering the host", async () => {
    const waited: number[] = []
    restores.push(workspaceClient.__setSettleRetryWaitForTests(async (ms) => void waited.push(ms)))
    call.mockRejectedValue(new Error("host unreachable"))

    await settleTaskWorkspaceTurn("wedged", 1)

    expect(waited).toEqual([250, 1000])
  })

  // The unbundled path releases a working copy too, and it used to swallow just
  // as silently.
  it("retries the unbundled settle on the same schedule", async () => {
    useTaskWorkspaceStore.getState().activate({
      taskId: "task-workspace:unbundled-retry",
      runId: runIdForTurn("unbundled-retry", 1),
      sessionId: "unbundled-retry",
      workspaceRoot: "/repo",
      executionRoot: "/isolated",
      state: "running",
    })
    call.mockRejectedValue(new Error("host unreachable"))

    await expect(settleTaskWorkspaceTurn("unbundled-retry", 1)).resolves.toBeNull()

    expect(call).toHaveBeenCalledTimes(3)
  })

  // The repair for the wedge: the document stops claiming a turn it cannot
  // end, so the reclaim on the next refusal finds a turn nobody is driving and
  // aborts it — instead of hearing this same document claim it.
  it("hands a definitively failed turn to the reclaim path", async () => {
    call.mockRejectedValue(new Error("host unreachable"))

    await settleTaskWorkspaceTurn("wedged", 1)

    expect(release).toHaveBeenCalledWith("turn-wedged", undefined)
    // Released, NOT forgotten: the record is what the next refusal reclaims.
    expect(forget).not.toHaveBeenCalledWith("turn-wedged", undefined)
  })

  it("reports the failure instead of discarding it", async () => {
    call.mockRejectedValue(new Error("host unreachable"))

    await settleTaskWorkspaceTurn("wedged", 1)

    expect(reportedErrors).toHaveLength(1)
    expect(reportedErrors[0][0]).toBe("task workspace bundle turn settle failed")
    expect(reportedErrors[0][1]).toMatchObject({
      bundleTurnId: "turn-wedged",
      sessionId: "wedged",
    })
  })

  it("closes the turn's scope even when the settle never lands", async () => {
    call.mockRejectedValue(new Error("host unreachable"))

    await settleTaskWorkspaceTurn("wedged", 1)

    // Otherwise a turn that failed to settle keeps a step-up token alive for
    // its full TTL — the exact leak the scope exists to bound.
    expect(closeTurnScope).toHaveBeenCalledWith("turn-wedged", undefined)
  })

  // No bundle turn id means no turn record, so there is nothing for a later
  // send to reclaim. Reporting is all this branch can do, and it must do it.
  it("reports an unbundled settle failure too", async () => {
    useTaskWorkspaceStore.getState().activate({
      taskId: "task-workspace:unbundled",
      runId: runIdForTurn("unbundled", 1),
      sessionId: "unbundled",
      workspaceRoot: "/repo",
      executionRoot: "/isolated",
      state: "running",
    })
    call.mockRejectedValue(new Error("host unreachable"))

    await expect(settleTaskWorkspaceTurn("unbundled", 1)).resolves.toBeNull()

    expect(reportedErrors).toHaveLength(1)
    expect(reportedErrors[0][0]).toBe("task workspace settle failed")
  })
})

describe("isExecutorStopUnconfirmedRefusal", () => {
  const hostSentence =
    "an executor that is not confirmed stopped is still active on an overlapping root"

  it("recognises the host's refusal", () => {
    expect(workspaceClient.isExecutorStopUnconfirmedRefusal(new Error(hostSentence))).toBe(true)
    expect(workspaceClient.isExecutorStopUnconfirmedRefusal(hostSentence)).toBe(true)
  })

  it("does not claim a busy working copy or any other failure", () => {
    expect(
      workspaceClient.isExecutorStopUnconfirmedRefusal(
        new Error("pipeline workspace is already active: s_abc")
      )
    ).toBe(false)
    expect(workspaceClient.isExecutorStopUnconfirmedRefusal(undefined)).toBe(false)
    expect(workspaceClient.isWorkspaceBusyRefusal(new Error(hostSentence))).toBe(false)
  })
})

describe("isWorkspaceBusyRefusal", () => {
  // Shared with the chat surface so it can say this in the user's own language
  // rather than printing the host's English sentence and its internal key.
  it("recognises the host's refusal", () => {
    expect(
      workspaceClient.isWorkspaceBusyRefusal(
        new Error("pipeline workspace is already active: s_abc")
      )
    ).toBe(true)
  })

  it("does not claim any other failure", () => {
    expect(
      workspaceClient.isWorkspaceBusyRefusal(new Error("workspace is not a directory: /repo"))
    ).toBe(false)
    expect(workspaceClient.isWorkspaceBusyRefusal("pipeline workspace is already active")).toBe(
      true
    )
    expect(workspaceClient.isWorkspaceBusyRefusal(undefined)).toBe(false)
  })
})

describe("explicit origin routing for workspace reads, pin, manifest export, and upload", () => {
  const remoteOrigin = { kind: "remote" as const, hostId: "host-a", accountId: "acct-1" }
  const hashBytes = async (bytes: Uint8Array) =>
    Array.from(
      new Uint8Array(
        await crypto.subtle.digest(
          "SHA-256",
          bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
        )
      )
    )
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("")

  beforeEach(() => {
    call.mockReset()
    callOrigin.mockReset()
  })

  it("routes getTaskWorkspace, pinTaskWorkspace, and exportTaskResourceManifest to the named origin", async () => {
    const workspace = { taskId: "task-1", pinned: false }
    const pinnedWorkspace = { taskId: "task-1", pinned: true }
    const manifest = { schemaVersion: 1, events: [] }
    callOrigin
      .mockResolvedValueOnce(workspace)
      .mockResolvedValueOnce(pinnedWorkspace)
      .mockResolvedValueOnce(manifest)

    await expect(workspaceClient.getTaskWorkspace("task-1", remoteOrigin)).resolves.toBe(workspace)
    await expect(workspaceClient.pinTaskWorkspace("task-1", true, remoteOrigin)).resolves.toBe(
      pinnedWorkspace
    )
    await expect(exportTaskResourceManifest("task-1", "run-1", remoteOrigin)).resolves.toBe(
      manifest
    )

    expect(call).not.toHaveBeenCalled()
    expect(callOrigin.mock.calls).toEqual([
      [remoteOrigin, "task_workspace_get", { taskId: "task-1" }],
      [remoteOrigin, "task_workspace_pin", { taskId: "task-1", pinned: true }, true],
      [
        remoteOrigin,
        "task_workspace_export_resource_manifest",
        { taskId: "task-1", runId: "run-1" },
      ],
    ])
  })

  it("routes upload open, chunks, and commit through the named origin with write semantics", async () => {
    const bytes = new Uint8Array([1, 2, 3])
    const digest = await hashBytes(bytes)
    callOrigin.mockImplementation(
      async (_origin: unknown, command: string, args: { offset?: number; dataBase64?: string }) => {
        if (command === "task_resource_upload_open") {
          return { handleId: "upload-remote", path: "notes.txt", expectedSize: 3, chunkBytes: 2 }
        }
        if (command === "task_resource_upload_write_chunk") {
          return (args.offset ?? 0) + atob(args.dataBase64 ?? "").length
        }
        if (command === "task_resource_upload_commit") return digest
        return null
      }
    )

    const file = { arrayBuffer: async () => bytes.buffer } as Blob
    await expect(
      uploadTaskResource("run-1", "notes.txt", file, false, undefined, remoteOrigin)
    ).resolves.toBe(digest)

    expect(call).not.toHaveBeenCalled()
    expect(callOrigin.mock.calls).toEqual([
      [
        remoteOrigin,
        "task_resource_upload_open",
        {
          runId: "run-1",
          relPath: "notes.txt",
          expectedSize: 3,
          expectedHash: digest,
          allowSensitive: false,
        },
        true,
      ],
      [
        remoteOrigin,
        "task_resource_upload_write_chunk",
        {
          handleId: "upload-remote",
          offset: 0,
          dataBase64: "AQI=",
          chunkHash: await hashBytes(bytes.subarray(0, 2)),
        },
        true,
      ],
      [
        remoteOrigin,
        "task_resource_upload_write_chunk",
        {
          handleId: "upload-remote",
          offset: 2,
          dataBase64: "Aw==",
          chunkHash: await hashBytes(bytes.subarray(2, 3)),
        },
        true,
      ],
      [remoteOrigin, "task_resource_upload_commit", { handleId: "upload-remote" }, true],
    ])
  })

  it("routes upload abort through the named origin with write semantics when a chunk fails", async () => {
    const bytes = new Uint8Array([1, 2, 3])
    callOrigin.mockImplementation(async (_origin: unknown, command: string) => {
      if (command === "task_resource_upload_open") {
        return { handleId: "upload-remote", expectedSize: 3, chunkBytes: SMALL_CHUNK }
      }
      if (command === "task_resource_upload_write_chunk") {
        throw new Error("chunk write failed")
      }
      return null
    })

    const file = { arrayBuffer: async () => bytes.buffer } as Blob
    await expect(
      uploadTaskResource("run-1", "notes.txt", file, false, undefined, remoteOrigin)
    ).rejects.toThrow("chunk write failed")

    expect(call).not.toHaveBeenCalled()
    expect(callOrigin).toHaveBeenLastCalledWith(
      remoteOrigin,
      "task_resource_upload_abort",
      { handleId: "upload-remote" },
      true
    )
    expect(callOrigin).not.toHaveBeenCalledWith(
      remoteOrigin,
      "task_resource_upload_commit",
      expect.anything(),
      expect.anything()
    )
  })
})
