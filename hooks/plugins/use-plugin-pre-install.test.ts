import { act, renderHook, waitFor } from "@testing-library/react"
import { usePluginPreInstall } from "./use-plugin-pre-install"
import { PluginInstallCancelledError } from "@/lib/plugin/lifecycle/install-cancellation"
import type { RunMarketplaceInstallOpts } from "@/lib/plugin/marketplace/install-flow"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"

const trackEvent = jest.fn(async () => true)
jest.mock("@/lib/telemetry/events/track-event", () => ({
  trackEvent: (...args: unknown[]) => trackEvent(...(args as [])),
}))

jest.mock("@/lib/db/plugins", () => ({
  listPlugins: jest.fn().mockResolvedValue([]),
  setPluginConfig: jest.fn().mockResolvedValue(undefined),
  getPlugin: jest.fn(async (id: string) =>
    id === "demo-plugin" ? { id, version: "1.0.0" } : null
  ),
}))
const mockRequestPrompt = jest.fn()
jest.mock("@/lib/plugin/python/prepare-prompt-requests", () => ({
  requestPythonPreparePrompt: (id: string) => mockRequestPrompt(id),
}))
jest.mock("@/lib/plugin/marketplace/review-client", () => ({
  loadRegistryReviewClient: jest.fn(async () => ({
    getPlugin: jest.fn(async () => null),
    installPlugin: jest.fn(),
  })),
}))

type MarketplaceClient = RunMarketplaceInstallOpts["client"]

function makeManifest(over: Partial<PluginManifest> = {}): PluginManifest {
  return {
    id: "demo-plugin",
    name: "Demo",
    version: "1.0.0",
    type: "frontend",
    capabilities: [],
    ...over,
  } as PluginManifest
}

function makeClient(over: Partial<MarketplaceClient> = {}): MarketplaceClient {
  return {
    getPlugin: jest.fn().mockResolvedValue({ manifest: makeManifest(), name: "Demo" }),
    installPlugin: jest.fn().mockResolvedValue({ success: true }),
    ...over,
  }
}

describe("usePluginPreInstall", () => {
  it("explains why a required provider cannot be selected for replacement", async () => {
    const { listPlugins } = jest.requireMock("@/lib/db/plugins") as { listPlugins: jest.Mock }
    const tool = { name: "shared", description: "Shared", parametersSchema: {} }
    listPlugins.mockResolvedValue([
      {
        id: "provider",
        version: "1.0.0",
        enabled: true,
        manifest: makeManifest({ id: "provider", tools: [tool] }),
      },
    ])
    const client = makeClient({
      getPlugin: async () => ({
        manifest: makeManifest({ tools: [tool], dependencies: { provider: "*" } }),
      }),
    })
    const { result } = renderHook(() => usePluginPreInstall(client))
    let pending: ReturnType<typeof result.current.install> | undefined
    try {
      act(() => {
        pending = result.current.install("demo-plugin", undefined, "Demo")
      })
      await waitFor(() => expect(result.current.target?.step).toBe("conflict"))
      await act(async () => {
        result.current.resolveContinue("disable-conflicting")
        expect(await pending).toMatchObject({
          status: "failed",
          stage: "conflict",
          message:
            "A plugin selected for replacement is required by this installation. Keep that provider or choose a different plugin version.",
        })
      })
      expect(client.installPlugin).not.toHaveBeenCalled()
    } finally {
      listPlugins.mockResolvedValue([])
    }
  })
  it("cancels and releases a package whose preparation completes after unmount", async () => {
    let finish!: (value: {
      manifest: PluginManifest
      install: jest.Mock
      dispose: jest.Mock
    }) => void
    const prepared = {
      manifest: makeManifest(),
      install: jest.fn(),
      dispose: jest.fn(async () => undefined),
    }
    const client = makeClient({
      preparePlugin: jest.fn(
        () =>
          new Promise((resolve) => {
            finish = resolve
          })
      ),
    })
    const { result, unmount } = renderHook(() => usePluginPreInstall(client))
    let pending: ReturnType<typeof result.current.install> | undefined
    await act(async () => {
      pending = result.current.install("demo-plugin", undefined, "Demo")
      await Promise.resolve()
    })
    unmount()
    finish(prepared)
    await expect(pending).resolves.toEqual({ status: "cancelled", stage: "install" })
    expect(prepared.install).not.toHaveBeenCalled()
    expect(prepared.dispose).toHaveBeenCalledTimes(1)
  })
  it("cancels an install that is already running, and answers what became of it", async () => {
    const client = makeClient({
      installPlugin: jest.fn(
        (_id, _version, options) =>
          new Promise((_resolve, reject) => {
            options!.signal!.addEventListener("abort", () =>
              reject(new PluginInstallCancelledError())
            )
          })
      ),
    })
    const { result } = renderHook(() => usePluginPreInstall(client))
    let pending: ReturnType<typeof result.current.install> | undefined
    act(() => {
      pending = result.current.install("demo-plugin", undefined, "Demo")
    })
    await waitFor(() => expect(client.installPlugin).toHaveBeenCalled())
    await act(async () => {
      result.current.cancelInstall()
      expect(await pending).toEqual({ status: "cancelled", stage: "install" })
    })
  })
  it("cancels at a review step as well", async () => {
    const client = makeClient({
      getPlugin: jest.fn(async () => ({
        manifest: makeManifest({ dependencies: { dep: "^1.0.0" } }),
      })),
    })
    const { result } = renderHook(() => usePluginPreInstall(client))
    let pending: ReturnType<typeof result.current.install> | undefined
    act(() => {
      pending = result.current.install("demo-plugin", undefined, "Demo")
    })
    await waitFor(() => expect(result.current.target?.step).toBe("dependencies"))
    await act(async () => {
      result.current.cancelInstall()
      expect(await pending).toMatchObject({ status: "cancelled" })
    })
    expect(result.current.target).toBeNull()
    expect(client.installPlugin).not.toHaveBeenCalled()
  })
  it("lets an approved install finish when its page goes away", async () => {
    let finish!: (value: unknown) => void
    let signal: AbortSignal | undefined
    const client = makeClient({
      installPlugin: jest.fn((_id, _version, options) => {
        signal = options?.signal
        return new Promise((resolve) => {
          finish = resolve
        })
      }),
    })
    const { result, unmount } = renderHook(() => usePluginPreInstall(client))
    let pending: ReturnType<typeof result.current.install> | undefined
    act(() => {
      pending = result.current.install("demo-plugin", undefined, "Demo")
    })
    await waitFor(() => expect(client.installPlugin).toHaveBeenCalled())
    unmount()
    expect(signal?.aborted).toBe(false)
    finish({ success: true })
    await expect(pending).resolves.toEqual({ status: "installed", pluginId: "demo-plugin" })
  })
  it("mounts required dependency review and allows cancellation", async () => {
    const client = makeClient({
      getPlugin: jest.fn(async () => ({
        manifest: makeManifest({ dependencies: { dep: "^1.0.0" } }),
      })),
    })
    const { result } = renderHook(() => usePluginPreInstall(client))
    let pending: ReturnType<typeof result.current.install> | undefined
    act(() => {
      pending = result.current.install("demo-plugin", undefined, "Demo")
    })
    await waitFor(() => expect(result.current.target?.step).toBe("dependencies"))
    expect(result.current.target?.dependencies?.missing).toEqual(["dep"])
    await act(async () => {
      result.current.resolveCancel()
      expect(await pending).toEqual({ status: "cancelled", stage: "dependencies" })
    })
    expect(client.installPlugin).not.toHaveBeenCalled()
  })
  it("returns failed/client_not_ready when client is null and never mounts dialog state", async () => {
    const { result } = renderHook(() => usePluginPreInstall(null))

    let resolved: Awaited<ReturnType<typeof result.current.install>> | undefined
    await act(async () => {
      resolved = await result.current.install("demo-plugin", "1.0.0", "Demo")
    })

    expect(resolved).toEqual({
      status: "failed",
      stage: "install",
      message: "client_not_ready",
    })
    expect(result.current.target).toBeNull()
    expect(result.current.busy).toBe(false)
  })

  it("offers no preparation for an install that did not happen", async () => {
    mockRequestPrompt.mockClear()
    const client = makeClient({ installPlugin: jest.fn().mockRejectedValue(new Error("boom")) })
    const { result } = renderHook(() => usePluginPreInstall(client))
    await act(async () => {
      await result.current.install("demo-plugin", "1.0.0", "Demo")
    })
    expect(mockRequestPrompt).not.toHaveBeenCalled()
  })

  it("accepts a per-install client for a freshly selected local directory", async () => {
    const client = makeClient()
    const { result } = renderHook(() => usePluginPreInstall(null))

    await act(async () => {
      await result.current.install("demo-plugin", "1.0.0", "Demo", client)
    })

    expect(client.installPlugin).toHaveBeenCalledWith("demo-plugin", "1.0.0", {
      signal: expect.any(AbortSignal),
    })
  })

  it("delegates to runMarketplaceInstall when a client is provided and the manifest is bare", async () => {
    const client = makeClient()
    const { result } = renderHook(() => usePluginPreInstall(client))

    let resolved: Awaited<ReturnType<typeof result.current.install>> | undefined
    await act(async () => {
      resolved = await result.current.install("demo-plugin", "1.0.0", "Demo")
    })

    expect(resolved).toEqual({ status: "installed", pluginId: "demo-plugin" })
    // ENV01: the installed plugin is offered its Python preparation; the
    // prompt itself decides whether there is anything to ask.
    expect(mockRequestPrompt).toHaveBeenCalledWith("demo-plugin")
    // Adoption signal, outcome only — no plugin id leaves the process.
    expect(trackEvent).toHaveBeenCalledWith("app.plugin.installed", { outcome: "succeeded" })
    expect(client.installPlugin).toHaveBeenCalledWith("demo-plugin", "1.0.0", {
      signal: expect.any(AbortSignal),
    })
    expect(result.current.target).toBeNull()
    expect(result.current.busy).toBe(false)
  })

  it("mounts permission target then resolves through resolveContinue when manifest declares permissions", async () => {
    const client = makeClient({
      getPlugin: jest.fn().mockResolvedValue({
        manifest: makeManifest({ permissions: ["filesystem:read" as never] }),
        name: "Demo",
      }),
    })

    const { result } = renderHook(() => usePluginPreInstall(client))

    let pending: Promise<unknown> | undefined
    await act(async () => {
      pending = result.current.install("demo-plugin", undefined, "Demo")
      // Yield a microtask so the orchestrator reaches the permission step.
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(result.current.target?.step).toBe("permission")

    await act(async () => {
      result.current.resolveContinue()
      await pending
    })

    expect(client.installPlugin).toHaveBeenCalledTimes(1)
    expect(result.current.target).toBeNull()
  })

  it("resolveCancel at the permission step cancels the chain without calling installPlugin", async () => {
    const client = makeClient({
      getPlugin: jest.fn().mockResolvedValue({
        manifest: makeManifest({ permissions: ["filesystem:read" as never] }),
        name: "Demo",
      }),
    })

    const { result } = renderHook(() => usePluginPreInstall(client))

    let pending: Promise<unknown> | undefined
    let resolved: Awaited<ReturnType<typeof result.current.install>> | undefined
    await act(async () => {
      pending = result.current.install("demo-plugin", undefined, "Demo").then((r) => {
        resolved = r
      })
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(result.current.target?.step).toBe("permission")

    await act(async () => {
      result.current.resolveCancel()
      await pending
    })

    expect(resolved).toEqual({ status: "cancelled", stage: "permission" })
    expect(trackEvent).toHaveBeenCalledWith("app.plugin.installed", {
      outcome: "cancelled",
      stage: "permission",
    })
    expect(client.installPlugin).not.toHaveBeenCalled()
  })

  it("resolveContinue at the config step forwards the user value into the orchestrator", async () => {
    const client = makeClient({
      getPlugin: jest.fn().mockResolvedValue({
        manifest: makeManifest({
          configSchema: { type: "object", properties: { token: { type: "string" } } },
        } as never),
        name: "Demo",
      }),
    })

    const { result } = renderHook(() => usePluginPreInstall(client))

    let pending: Promise<unknown> | undefined
    await act(async () => {
      pending = result.current.install("demo-plugin", undefined, "Demo")
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(result.current.target?.step).toBe("config")

    await act(async () => {
      result.current.resolveContinue({ token: "abc123" })
      await pending
    })

    expect(client.installPlugin).toHaveBeenCalledTimes(1)
    // setPluginConfig is mocked in lib/db/plugins; assert through that mock.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { setPluginConfig } = require("@/lib/db/plugins") as {
      setPluginConfig: jest.Mock
    }
    expect(setPluginConfig).toHaveBeenCalledWith("demo-plugin", { token: "abc123" })
  })
})
