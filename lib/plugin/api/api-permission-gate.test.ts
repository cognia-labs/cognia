/**
 * Tests for the PluginAPIPermission-space guard proxy.
 */

import {
  createApiGuardedAPI,
  hasApiOrGuardPermission,
  requireApiPermissionWithConsent,
} from "./api-permission-gate"
import { initializePluginPermissions, revokePluginPermissions } from "./permission-api"
import { getPermissionGuard, PermissionError } from "@/lib/plugin/security/permission-guard"

const consentRequest = jest.fn<Promise<boolean>, [unknown]>()
jest.mock("@/lib/plugin/security/consent-broker", () => ({
  getPluginConsentBroker: () => ({ request: (req: unknown) => consentRequest(req) }),
}))

jest.mock("@/lib/plugin/core/transport", () => ({
  grantPluginPermission: jest.fn().mockResolvedValue(undefined),
  listPluginPermissions: jest.fn().mockResolvedValue([]),
  revokePluginPermission: jest.fn().mockResolvedValue(undefined),
}))

describe("createApiGuardedAPI", () => {
  const pluginId = "gate-test"
  const api = {
    read: jest.fn(() => "read-ok"),
    write: jest.fn(() => "write-ok"),
    helper: jest.fn(() => "helper-ok"),
    unmapped: jest.fn(() => "unmapped-ok"),
    version: "1.0",
  }

  const guarded = createApiGuardedAPI(
    pluginId,
    api,
    { read: "vector:read", write: "vector:write" },
    { unguarded: ["helper"], callKinds: { read: "read", write: "effect" } }
  )

  afterEach(() => {
    revokePluginPermissions(pluginId)
    getPermissionGuard().unregisterPlugin(pluginId)
    jest.clearAllMocks()
  })

  it("throws PermissionError when the permission is not granted", () => {
    expect(() => guarded.read()).toThrow(PermissionError)
    expect(api.read).not.toHaveBeenCalled()
  })

  it("passes through when the API-permission store grants it", () => {
    initializePluginPermissions(pluginId, ["vector:read"])
    expect(guarded.read()).toBe("read-ok")
    expect(() => guarded.write()).toThrow(PermissionError)
  })

  it("honors forbid even when the separate API grant store retains an existing grant", () => {
    initializePluginPermissions(pluginId, ["vector:read"])
    getPermissionGuard().setTier(pluginId, "vector:read", "forbid")
    expect(hasApiOrGuardPermission(pluginId, "vector:read")).toBe(false)
    expect(() => guarded.read()).toThrow(PermissionError)
    expect(api.read).not.toHaveBeenCalled()
  })

  it("honors individual and all host revocations over stale API-store grants", () => {
    initializePluginPermissions(pluginId, ["vector:read", "vector:write"])
    const guard = getPermissionGuard()
    guard.registerPlugin(pluginId, ["vector:read", "vector:write"])
    guard.revoke(pluginId, "vector:read")
    expect(() => guarded.read()).toThrow(PermissionError)
    expect(guarded.write()).toBe("write-ok")
    guard.revokeAll(pluginId)
    expect(() => guarded.write()).toThrow(PermissionError)
    guard.grant(pluginId, "vector:read", { grantedBy: "user" })
    expect(guarded.read()).toBe("read-ok")
  })

  it("passes through when the PermissionGuard grants the same string", () => {
    getPermissionGuard().registerPlugin(pluginId, [
      "vector:write" as unknown as import("@cognia/plugin-contract/types/plugin/index").PluginPermission,
    ])
    expect(guarded.write()).toBe("write-ok")
  })

  it("never gates unguarded methods", () => {
    expect(guarded.helper()).toBe("helper-ok")
  })

  it("fails closed on unmapped methods even with every permission granted", () => {
    initializePluginPermissions(pluginId, ["vector:read", "vector:write"])
    expect(() => guarded.unmapped()).toThrow(/not permission-mapped/)
    expect(api.unmapped).not.toHaveBeenCalled()
  })

  it("passes non-function properties through", () => {
    expect(guarded.version).toBe("1.0")
  })

  it("preserves arguments and this-binding on guarded calls", () => {
    initializePluginPermissions(pluginId, ["vector:write"])
    const spy = jest.fn(function (this: unknown, a: number, b: number) {
      return a + b
    })
    const g = createApiGuardedAPI(
      pluginId,
      { add: spy },
      { add: "vector:write" },
      { callKinds: { add: "effect" } }
    )
    expect(g.add(2, 3)).toBe(5)
    expect(spy).toHaveBeenCalledWith(2, 3)
  })
})

describe("confirm each call (A03)", () => {
  const pluginId = "gate-confirm"
  const guard = () => getPermissionGuard()

  beforeEach(() => {
    consentRequest.mockReset()
    initializePluginPermissions(pluginId, ["project:read", "project:delete", "ai:chat"])
    guard().registerPlugin(pluginId, [])
  })

  afterEach(() => {
    revokePluginPermissions(pluginId)
    guard().unregisterPlugin(pluginId)
  })

  function projectApi() {
    const deleteProject = jest.fn(async (_id: string) => undefined)
    const getCurrentProjectId = jest.fn(() => "p1")
    const chat = jest.fn(async function* () {
      yield "chunk"
    })
    const api = createApiGuardedAPI(
      pluginId,
      { deleteProject, getCurrentProjectId, chat },
      { deleteProject: "project:delete", getCurrentProjectId: "project:read", chat: "ai:chat" },
      { callKinds: { getCurrentProjectId: "read", chat: "stream" } }
    )
    return { api, deleteProject, getCurrentProjectId, chat }
  }

  it("asks before deleting a project and runs nothing when declined", async () => {
    guard().setTier(pluginId, "project:delete", "confirm")
    const { api, deleteProject } = projectApi()
    consentRequest.mockResolvedValueOnce(false)
    await expect(api.deleteProject("p1")).rejects.toThrow(PermissionError)
    expect(deleteProject).not.toHaveBeenCalled()
    expect(consentRequest).toHaveBeenCalledWith(
      expect.objectContaining({ pluginId, permission: "project:delete" })
    )

    consentRequest.mockResolvedValueOnce(true)
    await expect(api.deleteProject("p1")).resolves.toBeUndefined()
    expect(deleteProject).toHaveBeenCalledWith("p1")
  })

  it("pins the source of an outbound call before awaiting user consent", async () => {
    const { withPluginExecutionContext } = await import("@/lib/plugin/core/invocation-identity")
    const authority = await import("@/lib/execution/acting-authority")
    guard().setTier(pluginId, "project:delete", "confirm")
    consentRequest.mockResolvedValueOnce(true)
    const dispatch = jest.fn(async () => "ok")
    const api = createApiGuardedAPI(
      pluginId,
      { dispatch },
      { dispatch: "project:delete" },
      {
        egressMethods: ["dispatch"],
      }
    )
    let pending!: Promise<unknown>
    withPluginExecutionContext(pluginId, { personalEgressBlocked: true }, () => {
      pending = api.dispatch()
    })
    await withPluginExecutionContext(
      pluginId,
      { localAuthorization: authority.LOCAL_PERSON_RUN },
      () => expect(pending).rejects.toMatchObject({ code: "personal-egress-denied" })
    )
    expect(dispatch).not.toHaveBeenCalled()
  })

  it("does not prompt at the silent tier", async () => {
    const { api, deleteProject } = projectApi()
    await api.deleteProject("p1")
    expect(consentRequest).not.toHaveBeenCalled()
    expect(deleteProject).toHaveBeenCalled()
  })

  it("refuses when the grant is revoked while the prompt is open", async () => {
    guard().setTier(pluginId, "project:delete", "confirm")
    const { api, deleteProject } = projectApi()
    consentRequest.mockImplementationOnce(async () => {
      guard().revoke(pluginId, "project:delete")
      return true
    })
    await expect(api.deleteProject("p1")).rejects.toThrow(PermissionError)
    expect(deleteProject).not.toHaveBeenCalled()
  })

  it("answers a synchronous read without a prompt", () => {
    guard().setTier(pluginId, "project:read", "confirm")
    const { api } = projectApi()
    expect(api.getCurrentProjectId()).toBe("p1")
    expect(consentRequest).not.toHaveBeenCalled()
  })

  it("refuses a synchronous change that cannot wait for the prompt", () => {
    initializePluginPermissions(pluginId, ["theme:write"])
    guard().setTier(pluginId, "theme:write", "confirm")
    const setMode = jest.fn((): void => undefined)
    const api = createApiGuardedAPI(
      pluginId,
      { setMode },
      { setMode: "theme:write" },
      { callKinds: { setMode: "effect" } }
    )
    expect(() => api.setMode()).toThrow(/confirm each call/)
    expect(setMode).not.toHaveBeenCalled()
  })

  it("asks before the first chunk of a stream", async () => {
    guard().setTier(pluginId, "ai:chat", "confirm")
    const { api, chat } = projectApi()
    consentRequest.mockResolvedValueOnce(false)
    const declined = api.chat()
    expect(chat).not.toHaveBeenCalled()
    await expect(declined.next()).rejects.toThrow(PermissionError)
    expect(chat).not.toHaveBeenCalled()

    consentRequest.mockResolvedValueOnce(true)
    const chunks: unknown[] = []
    for await (const chunk of api.chat()) chunks.push(chunk)
    expect(chunks).toEqual(["chunk"])
  })

  it("requireApiPermissionWithConsent rejects a missing grant without prompting", async () => {
    await expect(requireApiPermissionWithConsent(pluginId, "vector:write", "test")).rejects.toThrow(
      PermissionError
    )
    expect(consentRequest).not.toHaveBeenCalled()
  })
})

describe("hasApiOrGuardPermission", () => {
  const pluginId = "gate-check"

  afterEach(() => {
    revokePluginPermissions(pluginId)
    getPermissionGuard().unregisterPlugin(pluginId)
  })

  it("is false with no grant anywhere", () => {
    expect(hasApiOrGuardPermission(pluginId, "ai:chat")).toBe(false)
  })

  it("honours the default API grants (theme:read)", () => {
    initializePluginPermissions(pluginId, [])
    expect(hasApiOrGuardPermission(pluginId, "theme:read")).toBe(true)
    expect(hasApiOrGuardPermission(pluginId, "theme:write")).toBe(false)
  })
})

it("S2 API namespace guards outbound callbacks with the current Host source", async () => {
  const { withPluginExecutionContext } = await import("@/lib/plugin/core/invocation-identity")
  initializePluginPermissions("s2-api", ["vector:read"])
  const dispatch = jest.fn(async () => "ok")
  const api = createApiGuardedAPI(
    "s2-api",
    { dispatch },
    { dispatch: "vector:read" },
    { egressMethods: ["dispatch"] }
  )
  await expect(
    withPluginExecutionContext("s2-api", { personalEgressBlocked: true }, () => api.dispatch())
  ).rejects.toMatchObject({ code: "personal-egress-denied" })
  expect(dispatch).not.toHaveBeenCalled()
  await expect(withPluginExecutionContext("s2-api", {}, () => api.dispatch())).resolves.toBe("ok")
  revokePluginPermissions("s2-api")
})
