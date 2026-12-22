/**
 * Tests for the Share Plugin API (`ctx.share`).
 */

import { __resetShareApiOwnershipForTesting, createShareAPI } from "./share-api"
import { getPermissionGuard, resetPermissionGuard } from "@/lib/plugin/security"
import { PermissionError } from "@/lib/plugin/security/permission-guard"
import { assertPersonalSink } from "@/lib/execution/personal-sink"
import { pluginExecutionContext } from "@/lib/plugin/core/invocation-identity"
jest.mock("@/lib/execution/personal-sink", () => ({
  ...jest.requireActual("@/lib/execution/personal-sink"),
  assertPersonalSink: jest.fn(async () => {}),
}))
jest.mock("@/lib/plugin/core/invocation-identity", () => ({
  ...jest.requireActual("@/lib/plugin/core/invocation-identity"),
  pluginExecutionContext: jest.fn(() => ({})),
}))

const createShareLink = jest.fn(async (..._a: unknown[]) => ({
  code: "c1",
  url: "https://x/share/view?c=c1#k=KEY",
}))
const revokeShareLink = jest.fn(async (..._a: unknown[]) => undefined)
const getShareStats = jest.fn(async (..._a: unknown[]) => ({ viewCount: 3, revoked: false }))
jest.mock("@/lib/share/client", () => ({
  createShareLink: (...a: unknown[]) => createShareLink(...a),
  revokeShareLink: (...a: unknown[]) => revokeShareLink(...a),
  getShareStats: (...a: unknown[]) => getShareStats(...a),
}))

const listSharedLinks = jest.fn(async (...a: unknown[]) =>
  [{ code: "c1", revoked: false }].filter(
    (a[0] as { where?: (row: unknown) => boolean } | undefined)?.where ?? (() => true)
  )
)
const getSharedLinkByCode = jest.fn(async (...a: unknown[]) =>
  a[0] === "miss" ? undefined : { code: a[0] as string }
)
const deleteSharedLink = jest.fn(async (..._a: unknown[]) => undefined)
jest.mock("@/lib/db/shared-links", () => ({
  listSharedLinks: (...a: unknown[]) => listSharedLinks(...a),
  getSharedLinkByCode: (...a: unknown[]) => getSharedLinkByCode(...a),
  deleteSharedLink: (...a: unknown[]) => deleteSharedLink(...a),
}))

const PLUGIN = "share-plugin"

describe("createShareAPI", () => {
  let guard: ReturnType<typeof getPermissionGuard>

  beforeEach(() => {
    jest.clearAllMocks()
    __resetShareApiOwnershipForTesting()
    resetPermissionGuard()
    guard = getPermissionGuard({ confirmDangerousByDefault: false })
  })

  describe("permission gating", () => {
    it("list needs share:read", () => {
      guard.registerPlugin(PLUGIN, [])
      const api = createShareAPI(PLUGIN)
      expect(() => api.list()).toThrow(PermissionError)
    })

    it("create needs share:create (read alone insufficient)", async () => {
      guard.registerPlugin(PLUGIN, ["share:read", "share:create"])
      const api = createShareAPI(PLUGIN)
      await api.create({ payload: { kind: "chat-md" } } as never)
      guard.revoke(PLUGIN, "share:create")
      expect(() => api.getStats("c1")).not.toThrow()
      expect(() => api.create({} as never)).toThrow(PermissionError)
      expect(createShareLink).toHaveBeenCalledTimes(1)
    })
  })

  describe("reads", () => {
    beforeEach(() => guard.registerPlugin(PLUGIN, ["share:read", "share:create"]))

    it("list / getByCode / getStats forward only for shares owned by this plugin", async () => {
      const api = createShareAPI(PLUGIN)
      await api.create({ payload: { kind: "chat-md" } } as never)
      expect(await api.list({ includeRevoked: true })).toHaveLength(1)
      // Ownership is decided before any link's secrets are read (P09).
      expect(listSharedLinks).toHaveBeenCalledWith({
        includeRevoked: true,
        where: expect.any(Function),
      })
      expect(await api.getByCode("c1")).toEqual({ code: "c1" })
      expect(await api.getByCode("miss")).toBeNull()
      expect(await api.getStats("c1")).toEqual({ viewCount: 3, revoked: false })

      // Another plugin cannot read, list, revoke, or delete PLUGIN's share link.
      guard.registerPlugin("other-plugin", ["share:read", "share:create"])
      const intruder = createShareAPI("other-plugin")
      expect(await intruder.list()).toEqual([])
      expect(await intruder.getByCode("c1")).toBeNull()
      await expect(intruder.getStats("c1")).rejects.toThrow(/not owned/)
      await expect(intruder.revoke("c1")).rejects.toThrow(/not owned/)
      await expect(intruder.delete("c1")).rejects.toThrow(/not owned/)
    })
  })

  describe("writes", () => {
    beforeEach(() => guard.registerPlugin(PLUGIN, ["share:read", "share:create"]))

    it("create / revoke / delete forward", async () => {
      const api = createShareAPI(PLUGIN)
      const created = await api.create({ payload: { kind: "chat-md" } } as never)
      expect(created.code).toBe("c1")
      expect(createShareLink).toHaveBeenCalled()
      expect(assertPersonalSink).toHaveBeenCalledWith(
        { unverifiedReason: "plugin invocation unavailable" },
        { kind: "unknown", label: "public share" },
        undefined,
        { kind: "public-share", pluginId: PLUGIN }
      )
      await api.revoke("c1")
      expect(revokeShareLink).toHaveBeenCalledWith("c1", undefined, expect.any(Object))
      await api.delete("c1")
      expect(deleteSharedLink).toHaveBeenCalledWith("c1")
    })

    it("persists ownership via ownerScope across simulated app restarts", async () => {
      const api = createShareAPI(PLUGIN)
      await api.create({ payload: { kind: "chat-md" } } as never)
      expect(createShareLink).toHaveBeenCalledWith(
        expect.objectContaining({ ownerScope: `plugin:${PLUGIN}` }),
        undefined,
        expect.any(Object)
      )

      // Simulate restart by wiping in-memory map while Dexie row retains ownerScope.
      __resetShareApiOwnershipForTesting()
      getSharedLinkByCode.mockResolvedValueOnce({
        code: "c1",
        ownerScope: `plugin:${PLUGIN}`,
      } as never)
      await expect(api.revoke("c1")).resolves.toBeUndefined()

      // Another plugin cannot revoke a share whose persisted ownerScope belongs to PLUGIN.
      guard.registerPlugin("other-plugin", ["share:read", "share:create"])
      const other = createShareAPI("other-plugin")
      getSharedLinkByCode.mockResolvedValueOnce({
        code: "c1",
        ownerScope: `plugin:${PLUGIN}`,
      } as never)
      await expect(other.revoke("c1")).rejects.toThrow(/not owned/)
    })

    it("withholds before publishing and obtains execution only from Host invocation state", async () => {
      jest.mocked(assertPersonalSink).mockRejectedValueOnce(new Error("personal content withheld"))
      const api = createShareAPI(PLUGIN)
      await expect(
        api.create({ executionRunId: "model-claimed-clean", payload: { kind: "chat-md" } } as never)
      ).rejects.toThrow("personal content withheld")
      expect(pluginExecutionContext).toHaveBeenCalledWith(PLUGIN)
      expect(createShareLink).not.toHaveBeenCalled()
    })
  })
})

it("S2 share callbacks deny marked revoke/stats and preserve clear requests", async () => {
  const { withPluginExecutionContext, beginPluginEgressInstance } =
    await import("@/lib/plugin/core/invocation-identity")
  beginPluginEgressInstance(PLUGIN)
  __resetShareApiOwnershipForTesting()
  resetPermissionGuard()
  getPermissionGuard({ confirmDangerousByDefault: false }).registerPlugin(PLUGIN, [
    "share:read",
    "share:create",
  ])
  jest.mocked(pluginExecutionContext).mockReturnValue({})
  const api = createShareAPI(PLUGIN)
  await api.create({ payload: { kind: "chat-md" } } as never)
  await expect(api.getStats("c1")).resolves.toMatchObject({ viewCount: 3 })
  const before = getShareStats.mock.calls.length
  await withPluginExecutionContext(PLUGIN, { personalEgressBlocked: true }, async () => {
    await expect(api.getStats("encoded-private")).rejects.toMatchObject({
      code: "personal-egress-denied",
    })
    await expect(api.revoke("encoded-private")).rejects.toMatchObject({
      code: "personal-egress-denied",
    })
  })
  expect(getShareStats).toHaveBeenCalledTimes(before)
})
