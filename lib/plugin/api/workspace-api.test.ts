import {
  __resetWorkspaceApiForTesting,
  acquireRunWorkspace,
  clearWorkspaceBackendsForPluginContext,
  createWorkspaceAPI,
} from "./workspace-api"
import {
  __resetWorkspaceBackendRegistryForTesting,
  hasWorkspaceBackend,
} from "@/lib/github/workspace-backend-registry"

jest.mock("./workspace-root", () => ({ getActiveWorkspaceRoot: jest.fn(() => "/workspace") }))
import type { E2BBackend, WorkspaceHandle } from "@/lib/github/workspace"
import { defaultAcquireDeps, type AcquireDeps } from "../workspace/acquire"
import { issuedRoots } from "../workspace/issued-roots"
import { routePythonHostRequest } from "../python/host-request-router"
import type { PluginContext } from "@cognia/plugin-contract/types/plugin/plugin"
import { getPermissionGuard, resetPermissionGuard } from "../security/permission-guard"
import { getPluginConsentBroker, resetPluginConsentBroker } from "../security/consent-broker"

jest.mock("../workspace/acquire", () => {
  const actual = jest.requireActual("../workspace/acquire")
  return { ...actual, defaultAcquireDeps: jest.fn(actual.defaultAcquireDeps) }
})

function makeBackend(): E2BBackend {
  return {
    clone: jest.fn().mockResolvedValue({
      backend: "e2b",
      path: "/s",
      repoFullName: "org/repo",
      branch: "main",
      createdAt: 0,
    } satisfies WorkspaceHandle),
    commitAndPush: jest.fn().mockResolvedValue("sha"),
    remove: jest.fn().mockResolvedValue(true),
  }
}

describe("createWorkspaceAPI", () => {
  beforeEach(() => {
    __resetWorkspaceApiForTesting()
    __resetWorkspaceBackendRegistryForTesting()
  })

  it("registers a backend with prefixed id", () => {
    const api = createWorkspaceAPI("p")
    const reg = api.registerBackend({ id: "e2b", label: "E2B", backend: makeBackend() })
    expect(reg.backendId).toBe("p:e2b")
    expect(hasWorkspaceBackend("p:e2b")).toBe(true)
  })

  it("returns the host-resolved active workspace root", () => {
    expect(createWorkspaceAPI("p").getActiveRoot()).toBe("/workspace")
  })

  it("getBackend resolves the plugin's own backend by unprefixed id", () => {
    const api = createWorkspaceAPI("p")
    const backend = makeBackend()
    api.registerBackend({ id: "sandbox", label: "Sandbox", backend })
    // Reads back via the unprefixed id — the namespace is applied internally.
    expect(api.getBackend("sandbox")).toBe(backend)
    // A non-existent id (or another plugin's) resolves to undefined.
    expect(api.getBackend("missing")).toBeUndefined()
    expect(createWorkspaceAPI("other").getBackend("sandbox")).toBeUndefined()
  })

  it("rejects duplicate ids from the same plugin", () => {
    const api = createWorkspaceAPI("p")
    api.registerBackend({ id: "x", label: "X", backend: makeBackend() })
    expect(() => api.registerBackend({ id: "x", label: "X2", backend: makeBackend() })).toThrow(
      /already registered/i
    )
  })

  it("unregister removes the backend from the registry", () => {
    const api = createWorkspaceAPI("p")
    const reg = api.registerBackend({ id: "x", label: "X", backend: makeBackend() })
    reg.unregister()
    expect(hasWorkspaceBackend("p:x")).toBe(false)
  })

  it("clearWorkspaceBackendsForPluginContext drops every backend the plugin owns", () => {
    const api = createWorkspaceAPI("p")
    api.registerBackend({ id: "a", label: "A", backend: makeBackend() })
    api.registerBackend({ id: "b", label: "B", backend: makeBackend() })
    expect(api.listRegistered()).toHaveLength(2)
    clearWorkspaceBackendsForPluginContext("p")
    expect(api.listRegistered()).toHaveLength(0)
    expect(hasWorkspaceBackend("p:a")).toBe(false)
    expect(hasWorkspaceBackend("p:b")).toBe(false)
  })
})

describe("workspace consumer surface", () => {
  beforeEach(() => {
    __resetWorkspaceApiForTesting()
    __resetWorkspaceBackendRegistryForTesting()
  })

  it("exposes every consumer method the contract advertises", () => {
    // The contract marks `acquire` as returning a disposable handle, which is
    // what forced `release` to exist: the generator refuses a `returned-handle`
    // effect with no `disposeMethod`, and the first draft of this API had none.
    const api = createWorkspaceAPI("p")
    for (const method of [
      "acquire",
      "walk",
      "read",
      "changedSince",
      "release",
      "snapshot",
      "publish",
    ] as const) {
      expect(typeof api[method]).toBe("function")
    }
  })

  it("requires explicit API permissions before isolated acquisition or publication", () => {
    const api = createWorkspaceAPI("unprivileged")
    const handle = {
      id: "h",
      runId: "run",
      root: "/isolated",
      origin: "bot-run" as const,
      ephemeral: true,
    }
    expect(() =>
      api.acquire({
        kind: "bot-run",
        runId: "run",
        repository: "org/repo",
        ref: "master",
        credentialSlot: "github",
      })
    ).toThrow("filesystem:write")
    expect(() => api.snapshot(handle)).toThrow("filesystem:read")
    expect(() =>
      api.publish(handle, { approvalId: "a", snapshotId: "s", branch: "codex/fix", message: "fix" })
    ).toThrow("filesystem:write")
  })

  it("refuses a local path when no workspace is open", async () => {
    // The project store is unavailable under the node test env, so
    // `openWorkspaceRoots` yields nothing — and the acquire path must fail
    // closed rather than treating "unknown roots" as "any path allowed".
    const api = createWorkspaceAPI("p")
    await expect(api.acquire({ kind: "local-path", path: "/etc" })).rejects.toThrow(
      /not inside a workspace the user has opened/
    )
    await expect(api.acquire({ kind: "current-project" })).rejects.toThrow(/no workspace is open/)
  })

  it("vouches for a checkout it made until it is released or the plugin stops", async () => {
    getPermissionGuard().grant("p", "git:write")
    const deps: AcquireDeps = {
      openRoots: () => ["/workspace"],
      repoCacheDir: async () => "/cache",
      removeRepoCache: async () => true,
      clone: jest.fn(async () => "/cache"),
      headOf: async () => null,
    }
    jest.mocked(defaultAcquireDeps).mockReturnValue(deps)
    const consent = jest.spyOn(getPluginConsentBroker(), "request").mockResolvedValue(true)
    try {
      const api = createWorkspaceAPI("p", { permissions: ["git:write"] })
      const local = await api.acquire({ kind: "local-path", path: "/workspace/a" })
      expect(local.root).toBe("/workspace/a")
      expect(issuedRoots("p")).toEqual([])
      const clone = await api.acquire({ kind: "git-url", url: "https://github.com/o/r.git" })
      expect(issuedRoots("p")).toEqual(["/cache"])
      await api.release(clone)
      expect(issuedRoots("p")).toEqual([])
      await api.acquire({ kind: "git-url", url: "https://github.com/o/r.git" })
      clearWorkspaceBackendsForPluginContext("p")
      expect(issuedRoots("p")).toEqual([])
    } finally {
      consent.mockRestore()
      resetPermissionGuard()
      jest
        .mocked(defaultAcquireDeps)
        .mockImplementation(jest.requireActual("../workspace/acquire").defaultAcquireDeps)
    }
  })

  it("releasing a non-ephemeral handle never deletes the user's project", async () => {
    const api = createWorkspaceAPI("p")
    await expect(
      api.release({ root: "/home/u/project", origin: "current-project", ephemeral: false })
    ).resolves.toBe(false)
  })
})

describe("workspace clone authorization", () => {
  let dependencies: AcquireDeps
  let consent: jest.SpyInstance
  const manifest = { permissions: ["git:write" as const], workspaceCloneHosts: ["git.example.com"] }

  beforeEach(() => {
    resetPermissionGuard()
    resetPluginConsentBroker()
    dependencies = {
      openRoots: () => ["/workspace"],
      repoCacheDir: jest.fn(async () => "/cache"),
      removeRepoCache: jest.fn(async () => true),
      clone: jest.fn(async () => "/cache"),
      headOf: jest.fn(async () => null),
    }
    jest.mocked(defaultAcquireDeps).mockReturnValue(dependencies)
    consent = jest.spyOn(getPluginConsentBroker(), "request").mockResolvedValue(true)
  })

  afterEach(() => {
    clearWorkspaceBackendsForPluginContext("p")
    jest.restoreAllMocks()
    resetPermissionGuard()
    resetPluginConsentBroker()
    jest
      .mocked(defaultAcquireDeps)
      .mockImplementation(jest.requireActual("../workspace/acquire").defaultAcquireDeps)
  })

  it.each([
    { kind: "git-url" as const, url: "https://github.com/o/r.git" },
    { kind: "auto" as const, input: "o/r" },
  ])("requires a declared and currently granted permission for $kind", async (spec) => {
    await expect(createWorkspaceAPI("p", manifest).acquire(spec)).rejects.toThrow("git:write")
    getPermissionGuard().grant("p", "git:write")
    await expect(createWorkspaceAPI("p").acquire(spec)).rejects.toThrow(/declare.*git:write/)
    expect(consent).not.toHaveBeenCalled()
    expect(dependencies.repoCacheDir).not.toHaveBeenCalled()
  })

  it("preserves clone IDs through Python dispatch, enforces consent and retains a root until the last lease ends", async () => {
    const pluginId = "repowiki-fixture"
    const api = createWorkspaceAPI(pluginId, manifest)
    const call = (method: string, params: unknown) =>
      routePythonHostRequest(
        { pluginId, generation: "gen-1", requestId: 1, method: `workspace.${method}`, params },
        { getContext: () => ({ workspace: api }) as PluginContext }
      )
    expect(await call("acquire", { kind: "auto", input: "/workspace/a" })).toMatchObject({
      ok: true,
      result: { root: "/workspace/a", ephemeral: false },
    })
    const spec = { kind: "auto", input: "o/r" }
    getPermissionGuard().grant(pluginId, "git:write")
    consent.mockResolvedValueOnce(false)
    expect(await call("acquire", spec)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/consent/i),
    })
    expect(dependencies.clone).not.toHaveBeenCalled()
    const first = await call("acquire", spec)
    const second = await call("acquire", spec)
    if (!first.ok || !second.ok) throw Error("Expected clone handles")
    expect(first.result).toMatchObject({ id: expect.any(String), root: "/cache" })
    expect(second.result).toMatchObject({ id: expect.any(String), root: "/cache" })
    expect(consent).toHaveBeenCalledTimes(3)
    expect(dependencies.clone).toHaveBeenCalledTimes(1)
    const other = createWorkspaceAPI("another-fixture", manifest)
    expect(await other.release(first.result as Awaited<ReturnType<typeof api.acquire>>)).toBe(false)
    expect(await call("release", first.result)).toEqual({ ok: true, result: false })
    expect(await call("release", first.result)).toEqual({ ok: true, result: false })
    expect(issuedRoots(pluginId)).toEqual(["/cache"])
    expect(dependencies.removeRepoCache).not.toHaveBeenCalled()
    jest.mocked(dependencies.removeRepoCache).mockResolvedValueOnce(false)
    expect(await call("release", second.result)).toEqual({ ok: true, result: false })
    expect(dependencies.removeRepoCache).toHaveBeenCalledTimes(1)
    expect(issuedRoots(pluginId)).toEqual([])
  })

  it("does not allow a retired plugin context to remove a later activation's checkout", async () => {
    const pluginId = "reloaded-checkout"
    getPermissionGuard().grant(pluginId, "git:write")
    const spec = { kind: "auto", input: "o/r" } as const
    const oldAPI = createWorkspaceAPI(pluginId, manifest)
    const unusedAPI = createWorkspaceAPI(pluginId, manifest)
    const stale = await oldAPI.acquire(spec)
    clearWorkspaceBackendsForPluginContext(pluginId)
    const current = createWorkspaceAPI(pluginId, manifest)
    const live = await current.acquire(spec)
    expect(await oldAPI.release(stale)).toBe(false)
    expect(await current.release(stale)).toBe(false)
    expect(await oldAPI.release(live)).toBe(false)
    expect(await unusedAPI.release(live)).toBe(false)
    expect(dependencies.removeRepoCache).not.toHaveBeenCalled()
    expect(issuedRoots(pluginId)).toEqual(["/cache"])
    expect(await current.release(live)).toBe(true)
  })

  it("retiring an activation during clone discards its late checkout without issuing a root", async () => {
    const pluginId = "late-owner"
    getPermissionGuard().grant(pluginId, "git:write")
    const api = createWorkspaceAPI(pluginId, manifest)
    jest.mocked(dependencies.clone).mockImplementationOnce(async () => {
      clearWorkspaceBackendsForPluginContext(pluginId)
      return "/cache"
    })
    await expect(api.acquire({ kind: "auto", input: "o/r" })).rejects.toThrow(/context changed/i)
    expect(dependencies.removeRepoCache).toHaveBeenCalledTimes(1)
    expect(issuedRoots(pluginId)).toEqual([])
  })

  it("honors a revoked grant while an authorized acquisition is waiting for a checkout", async () => {
    const pluginId = "waiting-owner"
    getPermissionGuard().grant(pluginId, "git:write")
    const api = createWorkspaceAPI(pluginId, manifest)
    const spec = { kind: "auto", input: "o/r" } as const
    const first = await api.acquire(spec)
    let finish!: () => void
    let began!: () => void
    const waiting = new Promise<void>((r) => {
      finish = r
    })
    const entered = new Promise<void>((r) => {
      began = r
    })
    jest.mocked(dependencies.removeRepoCache).mockImplementationOnce(async () => {
      began()
      await waiting
      return true
    })
    const removing = api.release(first)
    await entered
    const acquiring = api.acquire(spec)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(consent).toHaveBeenCalledTimes(2)
    getPermissionGuard().revoke(pluginId, "git:write")
    finish()
    await removing
    await expect(acquiring).rejects.toThrow("git:write")
    expect(dependencies.clone).toHaveBeenCalledTimes(1)
  })

  it("requires clone-specific consent even at the silent permission tier", async () => {
    getPermissionGuard().grant("p", "git:write")
    consent.mockResolvedValue(false)
    await expect(
      createWorkspaceAPI("p", manifest).acquire({ kind: "auto", input: "o/r" })
    ).rejects.toThrow(/consent/i)
    expect(consent).toHaveBeenCalledWith(
      expect.objectContaining({
        permission: "git:write",
        scope: "workspace-clone:github.com",
        reason: expect.stringContaining("github.com"),
      })
    )
    expect(dependencies.repoCacheDir).not.toHaveBeenCalled()
  })

  it("rechecks permission after consent while using a snapshot of the manifest", async () => {
    getPermissionGuard().grant("p", "git:write")
    consent.mockImplementation(async () => {
      getPermissionGuard().revoke("p", "git:write")
      return true
    })
    await expect(
      createWorkspaceAPI("p", manifest).acquire({ kind: "auto", input: "o/r" })
    ).rejects.toThrow("git:write")
    expect(dependencies.clone).not.toHaveBeenCalled()
  })

  it("allows an approved enterprise host and rejects undeclared caller extensions", async () => {
    getPermissionGuard().grant("p", "git:write")
    const api = createWorkspaceAPI("p", manifest)
    await api.acquire({
      kind: "git-url",
      url: "https://git.example.com/o/r.git",
      allowedHosts: ["git.example.com"],
    })
    expect(dependencies.clone).toHaveBeenCalledWith("https://git.example.com/o/r.git", "/cache", {
      allowedHosts: ["git.example.com"],
    })
    expect(consent).toHaveBeenCalledWith(
      expect.objectContaining({ scope: "workspace-clone:git.example.com" })
    )
    jest.mocked(dependencies.clone).mockClear()
    await expect(
      api.acquire({
        kind: "git-url",
        url: "https://evil.example.com/o/r.git",
        allowedHosts: ["evil.example.com"],
      })
    ).rejects.toThrow(/manifest.*host/i)
    expect(dependencies.clone).not.toHaveBeenCalled()
  })

  it("does not let the plugin mutate its installed host or permission policy", async () => {
    getPermissionGuard().grant("p", "git:write")
    const mutable = { permissions: [] as "git:write"[], workspaceCloneHosts: ["git.example.com"] }
    const api = createWorkspaceAPI("p", mutable)
    mutable.permissions.push("git:write")
    mutable.workspaceCloneHosts.push("evil.example.com")
    await expect(api.acquire({ kind: "auto", input: "o/r" })).rejects.toThrow(/declare.*git:write/)
    await expect(api.acquire({ kind: "auto", input: "evil.example.com/o/r" })).rejects.toThrow(
      /manifest.*host/i
    )
  })

  it("keeps current-project, local-path and local auto acquisitions local", async () => {
    const api = createWorkspaceAPI("p")
    await api.acquire({ kind: "current-project" })
    await api.acquire({ kind: "local-path", path: "/workspace/sub" })
    await api.acquire({ kind: "auto", input: "/workspace/sub" })
    expect(consent).not.toHaveBeenCalled()
    expect(dependencies.clone).not.toHaveBeenCalled()
  })

  it("requires consent before refreshing a default-host cache and honors forbid", async () => {
    const guard = getPermissionGuard()
    guard.grant("p", "git:write")
    const order: string[] = []
    dependencies.headOf = async () => "cached"
    dependencies.remotesOf = async () => [{ name: "origin", url: "https://github.com/o/r.git" }]
    dependencies.fetchAll = jest.fn(async () => {
      order.push("fetch")
    })
    consent.mockImplementation(async () => {
      order.push("consent")
      return true
    })
    const api = createWorkspaceAPI("p", manifest)
    await api.acquire({ kind: "auto", input: "o/r" })
    expect(order).toEqual(["consent", "fetch"])
    expect(dependencies.clone).not.toHaveBeenCalled()
    guard.setTier("p", "git:write", "forbid")
    consent.mockClear()
    jest.mocked(dependencies.fetchAll).mockClear()
    await expect(api.acquire({ kind: "auto", input: "o/r" })).rejects.toThrow("git:write")
    expect(consent).not.toHaveBeenCalled()
    expect(dependencies.fetchAll).not.toHaveBeenCalled()
  })
})

it("S2 gates workspace acquisition before consent or backend callbacks", async () => {
  const { withPluginExecutionContext } = await import("@/lib/plugin/core/invocation-identity")
  await withPluginExecutionContext("s2-workspace", { personalEgressBlocked: true }, async () => {
    await expect(
      createWorkspaceAPI("s2-workspace").acquire({ kind: "current-project" })
    ).rejects.toMatchObject({ code: "personal-egress-denied" })
  })
})

describe("the directory of a workflow run", () => {
  const projectFolder = jest.fn<Promise<string | undefined>, []>()
  beforeEach(() => {
    getPermissionGuard().grant("p", "filesystem:read")
    projectFolder.mockReset().mockResolvedValue("/projects/p1")
  })
  afterEach(resetPermissionGuard)

  it("is the run's own, though no open project holds it", async () => {
    const handle = await acquireRunWorkspace(
      "p",
      {
        projectId: "p1",
        origin: { attended: true, sessionId: "s1", workspaceRoot: "/worktrees/task" },
      },
      projectFolder
    )
    expect(handle).toMatchObject({ root: "/worktrees/task", ephemeral: false })
    expect(projectFolder).not.toHaveBeenCalled()
  })

  it("is the project's folder for a step outside an admitted run", async () => {
    await expect(
      acquireRunWorkspace("p", { projectId: "p1" }, projectFolder)
    ).resolves.toMatchObject({ root: "/projects/p1" })
  })

  it("needs permission to read files", async () => {
    getPermissionGuard().revoke("p", "filesystem:read")
    await expect(
      acquireRunWorkspace(
        "p",
        { origin: { attended: true, workspaceRoot: "/repo" } },
        projectFolder
      )
    ).rejects.toThrow("filesystem:read")
  })

  it.each([
    ["has no project", {}, /no project/],
    ["has a project without a folder", { projectId: "empty" }, /empty has no folder/],
    // Its project's folder here is another checkout than the one it means.
    [
      "comes from a conversation that works elsewhere",
      { projectId: "p1", origin: { attended: true, sessionId: "remote" } },
      /no directory on this machine/,
    ],
  ])("is refused, without another try, when the run %s", async (_, run, message) => {
    if (!("origin" in run)) projectFolder.mockResolvedValue(undefined)
    await expect(acquireRunWorkspace("p", run, projectFolder)).rejects.toMatchObject({
      message: expect.stringMatching(message),
      retryable: false,
    })
  })
})
