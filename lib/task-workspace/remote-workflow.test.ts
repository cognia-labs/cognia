/** @jest-environment jsdom */
import { createRecreatedDbTestFixture } from "@/lib/db/test-fixture"
import {
  LOCAL_PERSON_RUN,
  startToolExecutionRun,
  finishToolExecutionRun,
} from "@/lib/execution/acting-authority"
import {
  openRemoteWorkflowWorkspace,
  remoteWorkflowSession,
  bindRemoteWorkflowChild,
} from "./remote-workflow"
import { createHash } from "node:crypto"

const fixture = createRecreatedDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(fixture.restore)
afterAll(fixture.dispose)
const root = "/root/project",
  path = "flows/one.json"
const graph = JSON.stringify({
  id: "one",
  name: "Test",
  nodes: [
    {
      id: "entry",
      type: "trigger.manual",
      typeVersion: 1,
      position: { x: 0, y: 0 },
      data: { label: "Verified", params: {}, disabled: false },
    },
  ],
  edges: [],
  createdAt: 1,
  updatedAt: 1,
})
const sha256 = createHash("sha256").update(graph).digest("hex")
function setup() {
  const git = { isRepo: true, clean: true, headOid: "a".repeat(40), repoRoot: root, root }
  const file = {
    root,
    path,
    encoding: "utf8",
    kind: "text",
    bytes: graph.length,
    sha256,
    content: graph,
    truncated: false,
  }
  const client = {
    workspaceGitInfo: jest.fn(async () => git),
    workspaceFileRead: jest.fn(async () => file),
  }
  const controller = new AbortController()
  const options = {
    client,
    sessionId: "parent",
    runId: "run",
    spaceId: "space",
    root,
    headOid: git.headOid,
    path,
    sha256,
    workflowId: "one",
    expiresAt: Date.now() + 60000,
    signal: controller.signal,
    propose: false,
  }
  return { client, controller, options, git, file }
}
it("requires the active squad and exact lease generation for a read-only team borrower", async () => {
  const { options } = setup()
  const { requireWorkflowSquad } = await import("./remote-workflow")
  const request = { ...options, providerId: "external", squadId: "team" }
  await expect(openRemoteWorkflowWorkspace({ ...request, propose: true })).rejects.toThrow()
  const lease = await openRemoteWorkflowWorkspace(request)
  const ref = { sessionId: "parent", key: lease.proposalKey, squadId: "team" }
  try {
    expect(requireWorkflowSquad(ref).propose).toBe(false)
    expect(() => requireWorkflowSquad({ ...ref, key: "stale" })).toThrow()
    expect(() => requireWorkflowSquad({ ...ref, squadId: "other" })).toThrow()
    const wrong = await startToolExecutionRun("parent", { localAuthorization: LOCAL_PERSON_RUN })
    const child = await startToolExecutionRun("child", { parentRunId: wrong.id })
    await expect(
      bindRemoteWorkflowChild("parent", wrong.id, "child", child.id, ref)
    ).rejects.toThrow()
    await finishToolExecutionRun(child.id, true)
    await finishToolExecutionRun(wrong.id, true)
  } finally {
    lease.close()
  }
  expect(() => requireWorkflowSquad(ref)).toThrow()
})

it("pins the repository and graph through the actual execution and rejects replay", async () => {
  const { options, client } = setup()
  const lease = await openRemoteWorkflowWorkspace({ ...options, propose: true })
  expect(remoteWorkflowSession("parent")?.propose).toBe(true)
  const parent = await startToolExecutionRun("parent", { localAuthorization: LOCAL_PERSON_RUN })
  const job = await startToolExecutionRun("parent", {
    runId: "execution:job:dispatch",
    parentRunId: parent.id,
  })
  const child = await startToolExecutionRun("child", { parentRunId: job.id })
  const release = await bindRemoteWorkflowChild("parent", job.id, "child", child.id)
  const session = remoteWorkflowSession("child")!
  const { createRunInterrupt, resolveRunInterruptFromSource } =
    await import("@/lib/execution/run-control")
  await createRunInterrupt({
    id: "child-approval",
    runId: child.id,
    type: "tool_approval",
    status: "pending",
    title: "Read graph",
    toolName: "wf_read_graph",
    createdAt: Date.now(),
    expiresAt: Date.now() + 60_000,
  })
  await expect(session.read(child.id, "one")).rejects.toThrow()
  expect(client.workspaceFileRead).not.toHaveBeenCalled()
  await resolveRunInterruptFromSource(child.id, "child-approval", "approve")
  expect(JSON.parse(await session.read(child.id, "one")).id).toBe("one")
  expect(client.workspaceFileRead).toHaveBeenCalledWith(expect.objectContaining({ root, path }))
  await expect(session.read(parent.id, "one")).rejects.toThrow()
  await expect(session.read(child.id, "other")).rejects.toThrow()
  expect(session.propose).toBe(false)
  await release!()
  await expect(session.read(child.id, "one")).rejects.toThrow()
  await finishToolExecutionRun(parent.id, false)
  await expect(lease.read(parent.id, "one")).rejects.toThrow()
  lease.close()
  expect(client.workspaceFileRead).toHaveBeenCalledTimes(1)
})
it.each(["../graph.json", "/root/graph.json", ".git/config", "a\\b", "a/../test", ""])(
  "rejects unsafe path %s before RPC",
  async (path) => {
    const { options, client } = setup()
    await expect(openRemoteWorkflowWorkspace({ ...options, path })).rejects.toThrow()
    expect(client.workspaceGitInfo).not.toHaveBeenCalled()
  }
)
it("rechecks the commit after reading and hides signed RPC details", async () => {
  const { options, client, git } = setup()
  const run = await startToolExecutionRun("parent", { localAuthorization: LOCAL_PERSON_RUN })
  const lease = await openRemoteWorkflowWorkspace(options)
  try {
    client.workspaceGitInfo
      .mockResolvedValueOnce(git)
      .mockResolvedValueOnce({ ...git, headOid: "b".repeat(40) })
    await expect(lease.read(run.id, "one")).rejects.toThrow("out of scope")
    const secret = new Error("wss://kit.example?token=do-not-echo")
    client.workspaceFileRead.mockRejectedValueOnce(secret)
    await expect(lease.read(run.id, "one")).rejects.toThrow("Remote workflow file read failed")
    client.workspaceGitInfo.mockRejectedValueOnce(secret)
    await expect(lease.check()).rejects.toThrow("Remote workspace Git check failed")
  } finally {
    lease.close()
  }
})
it("revokes outstanding children on parent expiry and closes the client once", async () => {
  const { options } = setup()
  const parent = await startToolExecutionRun("parent", { localAuthorization: LOCAL_PERSON_RUN })
  const job = await startToolExecutionRun("parent", {
    runId: "execution:job:expiry",
    parentRunId: parent.id,
  })
  const child = await startToolExecutionRun("child", { parentRunId: job.id })
  const onClose = jest.fn()
  const lease = await openRemoteWorkflowWorkspace({ ...options, onClose })
  const release = await bindRemoteWorkflowChild("parent", job.id, "child", child.id)
  const now = jest.spyOn(Date, "now").mockReturnValue(options.expiresAt)
  try {
    expect(() => remoteWorkflowSession("child")).toThrow()
    lease.close()
    lease.close()
    await expect(release!()).rejects.toThrow()
    expect(() => remoteWorkflowSession("parent")).toThrow()
    expect(onClose).toHaveBeenCalledTimes(1)
  } finally {
    now.mockRestore()
  }
})
it("refuses rebinding and rejects drift or revocation during a read", async () => {
  const { options, client, controller, file, git } = setup()
  const run = await startToolExecutionRun("parent", { localAuthorization: LOCAL_PERSON_RUN })
  const lease = await openRemoteWorkflowWorkspace(options)
  await expect(openRemoteWorkflowWorkspace(options)).rejects.toThrow()
  client.workspaceFileRead.mockResolvedValueOnce({
    ...file,
    content: graph.replace("Verified", "Modified"),
  })
  await expect(lease.read(run.id, "one")).rejects.toThrow()
  client.workspaceGitInfo.mockResolvedValueOnce({ ...git, clean: false })
  await expect(lease.read(run.id, "one")).rejects.toThrow()
  client.workspaceFileRead.mockImplementationOnce(async () => {
    controller.abort()
    return file
  })
  await expect(lease.read(run.id, "one")).rejects.toThrow()
  expect(client.workspaceFileRead).toHaveBeenCalledTimes(2)
  expect(() => remoteWorkflowSession("parent")).toThrow()
})

it("verifies the exact dirty file, reconciles lost receipts and rolls back original bytes", async () => {
  const { options, client, git, file } = setup()
  let remote = graph
  let foreign = false
  let offline = false
  const next = graph.replace("Verified", "Approved")
  const digest = (raw: string) => createHash("sha256").update(raw).digest("hex")
  const workspaceFileWrite = jest.fn(async (input: { expectedSha256: string; content: string }) => {
    expect(input.expectedSha256).toEqual(digest(remote))
    remote = input.content
    throw new Error("Connection closed")
  })
  client.workspaceGitInfo.mockImplementation(async () => {
    if (offline && remote !== graph) throw Error("offline")
    return {
      ...git,
      clean: remote === graph,
      counts: { total: 1, modified: 1, unstaged: 1, staged: 0 },
    }
  })
  client.workspaceFileRead.mockImplementation(async () => ({
    ...file,
    content: remote,
    bytes: remote.length,
    sha256: digest(remote),
  }))
  const workspaceGitStatus = jest.fn(async () => ({
    root,
    headOid: git.headOid,
    clean: remote === graph,
    truncated: false,
    files: remote === graph ? [] : [{ path: path.slice(1), staged: true }],
  }))
  const workspaceGitDiff = async () => ({
    root,
    headOid: git.headOid,
    truncated: false,
    diff: foreign
      ? "diff --git a/other b/other\n"
      : `diff --git a/${path} b/${path}\nindex 111..222 100644\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n`,
  })
  const lease = await openRemoteWorkflowWorkspace({
    ...options,
    propose: true,
    client: { ...client, workspaceGitStatus, workspaceGitDiff, workspaceFileWrite },
  })
  try {
    await expect(lease.replace(graph, next, () => false)).rejects.toThrow()
    expect(workspaceFileWrite).not.toHaveBeenCalled()
    workspaceGitStatus.mockResolvedValueOnce({
      root,
      headOid: "e".repeat(40),
      clean: true,
      truncated: false,
      files: [],
    })
    await expect(lease.replace(graph, next, () => true)).rejects.toThrow()
    expect(workspaceFileWrite).not.toHaveBeenCalled()
    client.workspaceGitInfo
      .mockResolvedValueOnce(git)
      .mockResolvedValueOnce(git)
      .mockResolvedValueOnce(git)
    expect(await lease.replace(graph, next, () => true)).toMatchObject({
      sha256: digest(next),
      reconciled: true,
    })
    expect(workspaceFileWrite).toHaveBeenCalledTimes(1)
    foreign = true
    await expect(lease.replace(next, graph, () => true)).rejects.toThrow()
    foreign = false
    await expect(lease.replace(graph, next, () => true)).rejects.toThrow()
    expect(workspaceFileWrite).toHaveBeenCalledTimes(1)
    await lease.replace(next, graph, () => true)
    expect(workspaceFileWrite).toHaveBeenCalledTimes(2)
    expect(remote).toBe(graph)
    expect(remoteWorkflowSession("parent")).not.toHaveProperty("replace")
    offline = true
    await expect(lease.replace(graph, next, () => true)).rejects.toThrow()
    offline = false
    remote = "unrelated"
    await expect(lease.recover()).rejects.toThrow()
    remote = graph
    await expect(lease.recover()).rejects.toThrow()
    await expect(lease.replace(graph, next, () => true)).rejects.toThrow()
    remote = next
    await expect(lease.recover()).resolves.toEqual({ sha256: digest(next), reconciled: true })
    expect(workspaceFileWrite).toHaveBeenCalledTimes(3)
    await expect(lease.recover()).rejects.toThrow()
    await lease.replace(next, graph, () => true)
    expect(remote).toBe(graph)
  } finally {
    lease.close()
  }
})

it("requires the authenticated baseline and validates bytes even on a clean restart", async () => {
  const { options, client, git, file } = setup()
  const fresh = (sessionId: string) => ({ ...options, sessionId })
  client.workspaceGitInfo.mockResolvedValueOnce({ ...git, headOid: "e".repeat(40) })
  await expect(openRemoteWorkflowWorkspace(fresh("wrong-head"), sha256)).rejects.toThrow()
  client.workspaceFileRead.mockResolvedValueOnce({
    ...file,
    content: graph.replace("Test", "Else"),
  })
  await expect(openRemoteWorkflowWorkspace(fresh("wrong-file"), sha256)).rejects.toThrow()
  await expect(
    openRemoteWorkflowWorkspace({ ...fresh("read-only"), propose: false }, "e".repeat(64))
  ).rejects.toThrow()
  const lease = await openRemoteWorkflowWorkspace(fresh("restored"), sha256)
  try {
    expect(await lease.snapshot()).toBe(graph)
  } finally {
    lease.close()
  }
})
it("never treats bytes as a guarded receipt or retries the body", async () => {
  const { options, client, git } = setup()
  const raw = jest.fn()
  const status = async () => ({
    root,
    headOid: git.headOid,
    clean: true,
    truncated: false,
    files: [],
  })
  const lease = await openRemoteWorkflowWorkspace({
    ...options,
    propose: true,
    guardedWrites: true,
    client: {
      ...client,
      workspaceGitStatus: status,
      workspaceGitDiff: jest.fn(),
      workspaceFileWrite: raw,
    },
  })
  const resolve = jest
    .fn()
    .mockRejectedValueOnce(new Error("pending"))
    .mockResolvedValueOnce("rejected")
  const cancel = jest.fn()
  try {
    await expect(
      lease.replace(graph, graph.replace("Verified", "Next"), () => true)
    ).rejects.toThrow()
    expect(raw).not.toHaveBeenCalled()
    await expect(
      lease.replace(graph, graph.replace("Verified", "Next"), () => true, { resolve, cancel })
    ).rejects.toThrow("pending")
    expect(cancel).not.toHaveBeenCalled()
    await expect(lease.recover()).rejects.toThrow("rejected")
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(resolve.mock.calls).toEqual([[true], [false]])
    expect(raw).not.toHaveBeenCalled()
    await expect(lease.recover()).rejects.toThrow()
  } finally {
    lease.close()
  }
})
