import { connectWorkflowWorkspace, type Connection } from "./workflow-transport"

const provider = "test-provider"
const main = "index.mjs"
const plugin = {
  source: "local",
  status: "enabled",
  path: "/home/local/provider",
  manifest: { id: provider, main, type: "frontend", permissions: ["network:websocket"] },
}
const getPlugin = jest.fn(() => plugin)
const isFrontendTrusted = jest.fn(() => true)
const check = jest.fn(() => true)
const open = jest.fn()
const importPluginEntry = jest.fn(async () => ({ workflowTransport: { version: 1, open } }))
const clearProposalsFor = jest.fn()
const subscribe = jest.fn((_callback: () => void) => jest.fn())
const openWorkspace = jest.fn()
jest.mock("@/lib/plugin/core/manager", () => ({
  getPluginManager: () => ({ getPlugin, isFrontendTrusted, importPluginEntry }),
}))
jest.mock("@/stores/plugin-runtime", () => ({ usePluginStore: { subscribe } }))
jest.mock("@/lib/plugin/security/permission-guard", () => ({
  getPermissionGuard: () => ({ check }),
}))
jest.mock("@/lib/task-workspace/remote-workflow", () => ({
  openRemoteWorkflowWorkspace: openWorkspace,
}))
jest.mock("@/lib/workflow/editor/proposal-store", () => ({
  useProposalStore: { getState: () => ({ clearProposalsFor }) },
}))
const input: Connection = {
  spaceId: "42",
  runId: "77",
  sessionId: "s",
  workflowId: "flow",
  root: "/repo",
  path: "graph.json",
  headOid: "a".repeat(40),
  sha256: "b".repeat(64),
  expiresAt: Date.now() + 120000,
  signal: new AbortController().signal,
  propose: false,
}
beforeEach(() => {
  jest.clearAllMocks()
})
it.each([
  { source: "builtin" },
  { status: "disabled" },
  { status: "installed" },
  { source: "dev" },
])("refuses ineligible providers %p", async (patch) => {
  getPlugin
    .mockReturnValueOnce({ ...plugin, ...patch })
    .mockReturnValueOnce({ ...plugin, ...patch })
  await expect(connectWorkflowWorkspace(provider, input)).rejects.toThrow()
  expect(importPluginEntry).not.toHaveBeenCalled()
})
it("rejects revoked trust and missing grants before importing", async () => {
  isFrontendTrusted.mockReturnValueOnce(false)
  await expect(connectWorkflowWorkspace(provider, input)).rejects.toThrow()
  check.mockReturnValueOnce(false)
  await expect(connectWorkflowWorkspace(provider, input)).rejects.toThrow()
  expect(importPluginEntry).not.toHaveBeenCalled()
})
it("does not renew or connect an expired lease", async () => {
  await expect(connectWorkflowWorkspace(provider, { ...input, expiresAt: 1 })).rejects.toThrow(
    "expired"
  )
  expect(importPluginEntry).not.toHaveBeenCalled()
})
it("passes only the scoped transport inputs and tears down on disable", async () => {
  const close = jest.fn()
  const client = { workspaceGitInfo: jest.fn(), workspaceFileRead: jest.fn() }
  open.mockResolvedValueOnce({
    client,
    version: "sample",
    requiresGuardedWrites: true,
    signal: new AbortController().signal,
    close,
  })
  openWorkspace.mockImplementationOnce(async ({ onClose }) => ({
    close: onClose,
    proposalKey: "private",
  }))
  const lease = await connectWorkflowWorkspace(provider, input)
  expect(importPluginEntry).toHaveBeenCalledWith(plugin.path + "/" + main, provider)
  expect(Object.keys(open.mock.calls[0][0]).sort()).toEqual([
    "assertAllowed",
    "expiresAt",
    "options",
    "root",
    "runId",
    "signal",
    "spaceId",
  ])
  expect(openWorkspace.mock.calls[0][0].client).toBe(client)
  expect(lease.version).toBe("sample")
  getPlugin.mockReturnValueOnce({ ...plugin, status: "disabled" })
  subscribe.mock.calls[0][0]()
  expect(open.mock.calls[0][0].signal.aborted).toBe(true)
  expect(clearProposalsFor).toHaveBeenCalledWith("private")
  lease.close()
  expect(close).toHaveBeenCalledTimes(1)
})
it("closes a channel that resolves after cancellation", async () => {
  const abort = new AbortController(),
    close = jest.fn()
  open.mockImplementationOnce(async () => {
    abort.abort()
    return { close }
  })
  await expect(
    connectWorkflowWorkspace(provider, { ...input, signal: abort.signal })
  ).rejects.toThrow()
  expect(close).toHaveBeenCalledTimes(1)
  expect(openWorkspace).not.toHaveBeenCalled()
})
it("refuses signed read-only channels for writes and preserves private review decisions", async () => {
  const close = jest.fn()
  open.mockResolvedValueOnce({ close, signal: new AbortController().signal, client: {} })
  const review = jest.fn()
  await expect(
    connectWorkflowWorkspace(provider, { ...input, propose: true, review })
  ).rejects.toThrow()
  expect(open.mock.calls[0][0]).not.toHaveProperty("review")
  expect(close).toHaveBeenCalled()
  expect(openWorkspace).not.toHaveBeenCalled()
})
it("refuses an unguarded proposal lease when the provider requires receipts", async () => {
  const close = jest.fn()
  const client = {
    workspaceFileWrite: jest.fn(),
    workspaceGitStatus: jest.fn(),
    workspaceGitDiff: jest.fn(),
  }
  open.mockResolvedValueOnce({
    client,
    signal: new AbortController().signal,
    close,
    identity: "owner",
    requiresGuardedWrites: true,
  })
  await expect(
    connectWorkflowWorkspace(provider, { ...input, propose: true, review: jest.fn() })
  ).rejects.toThrow("Remote workflow connection failed")
  expect(close).toHaveBeenCalledTimes(1)
  expect(client.workspaceFileWrite).not.toHaveBeenCalled()
  expect(openWorkspace).not.toHaveBeenCalled()
})
it("probes status without a write and refuses an unsupported guarded endpoint", async () => {
  const probe = jest.fn().mockRejectedValue(new Error("unsupported"))
  const client = {
    workspaceFileWriteGuarded: probe,
    workspaceFileWrite: jest.fn(),
    workspaceGitStatus: jest.fn(),
    workspaceGitDiff: jest.fn(),
    workspaceFileList: jest.fn(),
  }
  open.mockResolvedValueOnce({
    client,
    signal: new AbortController().signal,
    close: jest.fn(),
    identity: "owner",
    requiresGuardedWrites: true,
  })
  await expect(
    connectWorkflowWorkspace(provider, {
      ...input,
      propose: true,
      guardedWrites: true,
      recovery: { directory: ".claims", mode: "resume" },
      review: jest.fn(),
    })
  ).rejects.toThrow()
  expect(probe).toHaveBeenCalledWith(
    expect.objectContaining({
      action: "status",
      root: input.root,
      path: input.path,
      expectedSha256: input.sha256,
      sha256: input.sha256,
    })
  )
  expect(probe.mock.calls[0][0]).not.toHaveProperty("content")
  expect(client.workspaceFileWrite).not.toHaveBeenCalled()
  expect(openWorkspace).not.toHaveBeenCalled()
})
