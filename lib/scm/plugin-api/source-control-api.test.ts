import type {
  PluginScmChangeEvent,
  PluginScmProvider,
} from "@cognia/plugin-contract/lib/plugin/api/source-control-api"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { pluginExecutionContext } from "@/lib/plugin/core/invocation-identity"
import { getPermissionGuard, resetPermissionGuard } from "@/lib/plugin/security/permission-guard"
import { listScmProviders } from "../provider-registry"
import {
  clearScmProvidersForPlugin,
  createSourceControlAPI,
  SCM_READ_TIMEOUT_MS,
} from "./source-control-api"

const PLUGIN = "acme-vcs"
const quiet = new AbortController().signal

const provider = (extra: Partial<PluginScmProvider> = {}): PluginScmProvider => ({
  id: "depot",
  label: "Acme VCS",
  listRepositories: async () => [{ id: "r1", label: "Engine" }],
  readRepository: async () => ({ groups: [] }),
  ...extra,
})

const register = (extra?: Partial<PluginScmProvider>) =>
  createSourceControlAPI(PLUGIN).registerProvider(provider(extra))

beforeEach(() => {
  resetPermissionGuard()
  getPermissionGuard().registerPlugin(PLUGIN, ["scm:provide"])
})
afterEach(() => clearScmProvidersForPlugin(PLUGIN))

describe("ctx.sourceControl", () => {
  it("registers under the plugin's own name until it is taken back", () => {
    const registration = register()
    expect(registration.providerId).toBe("acme-vcs:depot")
    expect(listScmProviders()).toMatchObject([
      { id: "acme-vcs:depot", pluginId: PLUGIN, label: "Acme VCS" },
    ])
    expect(() => register()).toThrow("already registered")
    registration.unregister()
    registration.unregister()
    expect(listScmProviders()).toEqual([])
    expect(register().providerId).toBe("acme-vcs:depot")
  })

  it("is refused without the permission, and ends when it is taken away", () => {
    register()
    getPermissionGuard().revoke(PLUGIN, "scm:provide")
    expect(listScmProviders()).toEqual([])
    expect(() => register()).toThrow(/scm:provide/)
  })

  it.each([
    [{ id: "a/b" }, /needs an id/],
    [{ label: " " }, /needs an id/],
    [{ readRepository: undefined as never }, /needs an id/],
    [{ readDiff: "x" as never }, /needs an id/],
    [
      { actions: [{ id: "sync", label: "Get latest", on: "repository" as const }] },
      /needs runAction/,
    ],
    [{ actions: [{ id: "x", label: "X", on: "branch" as never }] }, /its actions/],
  ])("refuses a provider that cannot work: %o", (extra, message) => {
    expect(() => register(extra)).toThrow(message)
    expect(listScmProviders()).toEqual([])
  })

  it("passes on a checked answer, and says what is wrong with another one", async () => {
    const readRepository = jest.fn().mockResolvedValueOnce({
      headline: "main",
      extra: "dropped",
      groups: [{ id: "open", label: "Opened", changes: [{ path: "a.c", status: "modified" }] }],
    })
    register({ readRepository })
    const [shown] = listScmProviders()
    expect(await shown.readRepository("r1", quiet)).toEqual({
      headline: "main",
      groups: [{ id: "open", label: "Opened", changes: [{ path: "a.c", status: "modified" }] }],
    })
    expect(readRepository).toHaveBeenCalledWith("r1", { signal: expect.any(AbortSignal) })

    readRepository.mockResolvedValueOnce({
      groups: [{ id: "open", label: "Opened", changes: [{ path: "a.c", status: "checked out" }] }],
    })
    await expect(shown.readRepository("r1", quiet)).rejects.toThrow(
      /^Acme VCS: its changes \(groups\.0\.changes\.0\.status\)/
    )
    readRepository.mockResolvedValueOnce({
      groups: [
        { id: "open", label: "A", changes: [] },
        { id: "open", label: "B", changes: [] },
      ],
    })
    await expect(shown.readRepository("r1", quiet)).rejects.toThrow(/two groups have one id/)
  })

  it("offers a diff only when the provider can answer one", async () => {
    const first = register()
    expect(listScmProviders()[0].readDiff).toBeUndefined()
    first.unregister()
    register({ readDiff: async ({ path }) => ({ before: null, after: path }) })
    expect(
      await listScmProviders()[0].readDiff?.(
        { repositoryId: "r1", groupId: "open", path: "a.c" },
        quiet
      )
    ).toEqual({ before: null, after: "a.c" })
  })

  it("lets the plugin act as the person at the page, and only for actions it named", async () => {
    let context: unknown
    const runAction = jest.fn(async () => {
      context = pluginExecutionContext(PLUGIN)
    })
    register({ runAction, actions: [{ id: "sync", label: "Get latest", on: "repository" }] })
    const [shown] = listScmProviders()
    await shown.runAction("sync", { repositoryId: "r1" })
    expect(runAction).toHaveBeenCalledWith(
      "sync",
      { repositoryId: "r1" },
      { signal: expect.any(AbortSignal) }
    )
    expect(context).toMatchObject({ localAuthorization: LOCAL_PERSON_RUN })
    await expect(shown.runAction("submit", { repositoryId: "r1" })).rejects.toThrow(
      /no action "submit"/
    )
    expect(runAction).toHaveBeenCalledTimes(1)
  })

  it("does not wait for ever, nor for a plugin that is gone", async () => {
    jest.useFakeTimers()
    const timeout = jest.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController()
      setTimeout(() => controller.abort(new DOMException("late", "TimeoutError")), ms)
      return controller.signal
    })
    try {
      const registration = register({ listRepositories: () => new Promise(() => {}) })
      const [shown] = listScmProviders()
      const late = expect(shown.listRepositories(quiet)).rejects.toThrow(
        /did not answer within 30 s/
      )
      await jest.advanceTimersByTimeAsync(SCM_READ_TIMEOUT_MS)
      await late

      const gone = expect(shown.listRepositories(quiet)).rejects.toThrow(/was unregistered/)
      registration.unregister()
      await gone
      await expect(shown.listRepositories(quiet)).rejects.toThrow(/not available any more/)
    } finally {
      timeout.mockRestore()
      jest.useRealTimers()
    }
  })

  it("hears which repository changed, until the provider ends", () => {
    let say: (event: PluginScmChangeEvent) => void = () => {}
    const stopped = jest.fn()
    const registration = register({
      onDidChange(listener) {
        say = listener
        return stopped
      },
    })
    const heard = jest.fn()
    const stop = listScmProviders()[0].onDidChange!(heard)
    say({ repositoryId: "r1" })
    say({})
    say({ repositoryId: 7 } as never)
    expect(heard.mock.calls).toEqual([[{ repositoryId: "r1" }], [{}], [{}]])
    registration.unregister()
    say({})
    expect(heard).toHaveBeenCalledTimes(3)
    stop()
    expect(stopped).toHaveBeenCalled()
  })
})
