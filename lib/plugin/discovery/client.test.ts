const mockCall = jest.fn()
const mockTransport = { call: (...args: unknown[]) => mockCall(...args) }
jest.mock("@/lib/remote-host/management-channel", () => ({
  withManagementChannel: (_host: string, work: (lease: unknown) => unknown) =>
    work({ transport: mockTransport }),
}))
const mockLease = jest.fn(async (..._args: unknown[]) => ({
  token: "lease",
  operations: [],
  expiresAt: Date.now() + 600_000,
}))
jest.mock("@/lib/tauri/admin-lease", () => ({
  issueHostAdminLease: (...args: unknown[]) => mockLease(...args),
}))
const mockLocal = jest.fn()
jest.mock("./host-rpc", () => ({
  handleDiscoveryRead: (request: unknown) => mockLocal("read", request),
  handleDiscoveryMutate: (request: unknown) => mockLocal("mutate", request),
  handleMcpSignIn: (request: unknown) => mockLocal("sign-in", request),
}))

import {
  changeDiscovery,
  changeSignIn,
  discoveryProblemOf,
  forgetDiscoveryLeases,
  readDiscovery,
  readDiscoveryRecordsOf,
  readWorktreeSources,
} from "./client"

const ok = (value: unknown) => ({ ok: true, value })
const target = { pluginId: "demo", endpointId: "one", sourceId: "tool", readId: "all" }

beforeEach(() => {
  mockCall.mockReset().mockResolvedValue(ok(null))
  mockLocal.mockReset().mockResolvedValue(ok(null))
  mockLease.mockClear()
  forgetDiscoveryLeases()
})

it("asks this desktop in the same window", async () => {
  mockLocal.mockResolvedValue(ok({ message: "done" }))
  await expect(changeDiscovery(null, { op: "action_run", token: "t" })).resolves.toEqual({
    message: "done",
  })
  expect(mockLocal).toHaveBeenCalledWith("mutate", { op: "action_run", token: "t" })
  await changeSignIn(null, { op: "cancel", attemptId: "a" })
  expect(mockLocal).toHaveBeenLastCalledWith("sign-in", { op: "cancel", attemptId: "a" })
  expect(mockCall).not.toHaveBeenCalled()
  expect(mockLease).not.toHaveBeenCalled()
})

it("asks another Host, with a lease for a change and none for a look", async () => {
  await readDiscovery("host", { op: "overview", locale: "en" })
  expect(mockLease).not.toHaveBeenCalled()
  expect(mockCall).toHaveBeenCalledWith("discovery_read", { op: "overview", locale: "en" })
  await changeDiscovery("host", { op: "remove", pluginId: "demo", endpointId: "one" })
  expect(mockLease).toHaveBeenCalledWith(["discovery_mutate", "mcp_sign_in"], 600, mockTransport)
  expect(mockCall).toHaveBeenLastCalledWith("discovery_mutate", {
    op: "remove",
    pluginId: "demo",
    endpointId: "one",
    adminLease: "lease",
  })
  // One approval covers the errand: adding, then signing in.
  await changeSignIn("host", { op: "cancel", attemptId: "a" })
  expect(mockLease).toHaveBeenCalledTimes(1)
  await changeSignIn("other", { op: "cancel", attemptId: "a" })
  expect(mockLease).toHaveBeenCalledTimes(2)
})

it("asks for another lease after the Host refused one, and when one runs out", async () => {
  mockCall.mockRejectedValueOnce(new Error("lease revoked"))
  const cancel = () => changeSignIn("host", { op: "cancel", attemptId: "a" })
  await expect(cancel()).rejects.toThrow("lease revoked")
  await cancel()
  expect(mockLease).toHaveBeenCalledTimes(2)

  forgetDiscoveryLeases()
  mockLease.mockResolvedValueOnce({
    token: "short",
    operations: [],
    expiresAt: Date.now() + 30_000,
  })
  await cancel()
  await cancel()
  expect(mockLease).toHaveBeenCalledTimes(4)
})

it("rejects with the code of the Host, and with `failed` for anything else", async () => {
  mockCall.mockResolvedValue({ ok: false, error: { code: "expired" } })
  await expect(readDiscovery("host", { op: "overview", locale: "en" })).rejects.toMatchObject({
    code: "expired",
  })
  mockCall.mockResolvedValue("nonsense")
  await expect(readDiscovery("host", { op: "overview", locale: "en" })).rejects.toMatchObject({
    code: "failed",
  })
})

it("knows a problem that the Host reported from no answer at all", async () => {
  mockCall.mockResolvedValue({ ok: false, error: { code: "gone" } })
  const reported = await readDiscovery("host", { op: "overview", locale: "en" }).catch((e) => e)
  expect(discoveryProblemOf(reported)).toBe("gone")
  mockCall.mockRejectedValue(new Error("offline"))
  const lost = await readDiscovery("host", { op: "overview", locale: "en" }).catch((e) => e)
  expect(discoveryProblemOf(lost)).toBe("unanswered")
})

it("stops the read on the Host when the page goes", async () => {
  const page = new AbortController()
  mockCall.mockImplementation(async (_command, request) => {
    if (request.op === "records") page.abort()
    return ok({ records: [], complete: true })
  })
  await expect(
    readDiscoveryRecordsOf("host", target, { locale: "en", refresh: true, signal: page.signal })
  ).rejects.toThrow()
  const [read, cancel] = mockCall.mock.calls.map(([, request]) => request)
  expect(read).toEqual({
    op: "records",
    requestId: expect.any(String),
    locale: "en",
    refresh: true,
    ...target,
  })
  expect(cancel).toEqual({ op: "cancel", requestId: read.requestId })
  mockCall.mockClear()
  await expect(
    readDiscoveryRecordsOf("host", target, { locale: "en", signal: page.signal })
  ).rejects.toThrow()
  expect(mockCall).not.toHaveBeenCalled()
})

it("maps folders to the tools that know them", async () => {
  mockCall.mockResolvedValue(ok([{ path: "/a", labels: ["Tool"] }]))
  await expect(readWorktreeSources("host", ["/a", "/b"], "en")).resolves.toEqual(
    new Map([["/a", ["Tool"]]])
  )
  expect(mockCall.mock.calls[0][1]).toMatchObject({ paths: ["/a", "/b"], locale: "en" })
})
