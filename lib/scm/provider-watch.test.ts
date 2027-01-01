/** @jest-environment jsdom */
import type {
  PluginScmChangeEvent,
  PluginScmRepository,
  PluginScmSnapshot,
} from "@cognia/plugin-contract/lib/plugin/api/source-control-api"
import { registerScmProvider, type ScmProvider } from "./provider-registry"
import {
  createPluginRepositoryWatch,
  SCM_CHANGE_SETTLE_MS,
  SCM_PROVIDER_POLL_MS,
} from "./provider-watch"

const on = (headline: string): PluginScmSnapshot => ({ headline, groups: [] })

function fake(id: string, { announces = true } = {}) {
  let say: (event: PluginScmChangeEvent) => void = () => {}
  const stopped = jest.fn()
  const listRepositories = jest.fn(async (_signal: AbortSignal): Promise<PluginScmRepository[]> => [
    { id: "a", label: "A" },
    { id: "b", label: "B" },
  ])
  const readRepository = jest.fn(
    async (repository: string, _signal: AbortSignal): Promise<PluginScmSnapshot> => on(repository)
  )
  const provider: ScmProvider = {
    id,
    pluginId: "p",
    label: id,
    actions: [],
    listRepositories,
    readRepository,
    runAction: async () => {},
    ...(announces
      ? {
          onDidChange(listener) {
            say = listener
            return stopped
          },
        }
      : {}),
  }
  return {
    provider,
    listRepositories,
    readRepository,
    stopped,
    say: (event: PluginScmChangeEvent = {}) => say(event),
  }
}

const settle = (ms = 0) => jest.advanceTimersByTimeAsync(ms)
const removals: (() => void)[] = []
const add = (provider: ScmProvider) => {
  const remove = registerScmProvider(provider)
  removals.push(remove)
  return remove
}

/** A page that looks at them. */
function look(listener: () => void = () => {}) {
  const watch = createPluginRepositoryWatch()
  const stop = watch.subscribe(listener)
  removals.push(stop)
  return { ...watch, stop }
}

beforeEach(() => jest.useFakeTimers())
afterEach(() => {
  for (const remove of removals.splice(0).reverse()) remove()
  jest.useRealTimers()
})

describe("createPluginRepositoryWatch", () => {
  it("asks nobody until somebody looks, and stops when nobody does", async () => {
    const one = fake("one")
    add(one.provider)
    const watch = createPluginRepositoryWatch()
    await settle()
    expect(one.listRepositories).not.toHaveBeenCalled()

    const stop = watch.subscribe(() => {})
    await settle()
    expect(watch.getState().rows.map((row) => [row.key, row.snapshot?.headline])).toEqual([
      ["one\u0000a", "a"],
      ["one\u0000b", "b"],
    ])
    stop()
    expect(one.stopped).toHaveBeenCalled()
    expect(watch.getState().rows).toEqual([])
  })

  it("reads only the repository that changed, once for a burst", async () => {
    const one = fake("one")
    add(one.provider)
    const watch = look()
    await settle()
    const untouched = watch.getState().rows[1]
    one.readRepository.mockClear()
    one.readRepository.mockResolvedValue(on("moved"))
    for (let i = 0; i < 5; i++) one.say({ repositoryId: "a" })
    await settle(SCM_CHANGE_SETTLE_MS)
    expect(one.readRepository.mock.calls.map(([id]) => id)).toEqual(["a"])
    expect(one.listRepositories).toHaveBeenCalledTimes(1)
    expect(watch.getState().rows[0].snapshot?.headline).toBe("moved")
    expect(watch.getState().rows[1]).toBe(untouched)
  })

  it("lists again when a repository is new or none was named", async () => {
    const one = fake("one")
    add(one.provider)
    const watch = look()
    await settle()
    one.listRepositories.mockResolvedValue([{ id: "c", label: "C" }])
    one.say({ repositoryId: "c" })
    await settle(SCM_CHANGE_SETTLE_MS)
    expect(watch.getState().rows.map((row) => row.repository.id)).toEqual(["c"])
    one.say()
    await settle(SCM_CHANGE_SETTLE_MS)
    expect(one.listRepositories).toHaveBeenCalledTimes(3)
  })

  it("looks again on its own at a provider that says nothing, while visible", async () => {
    const quiet = fake("quiet", { announces: false })
    add(quiet.provider)
    look()
    await settle()
    const visibility = jest.spyOn(document, "visibilityState", "get").mockReturnValue("hidden")
    await settle(SCM_PROVIDER_POLL_MS)
    expect(quiet.listRepositories).toHaveBeenCalledTimes(1)
    visibility.mockRestore()
    await settle(SCM_PROVIDER_POLL_MS)
    expect(quiet.listRepositories).toHaveBeenCalledTimes(2)
  })

  it("looks as often as a provider asks for, also at one that announces", async () => {
    const slow = fake("slow")
    add({ ...slow.provider, pollMs: 4 * SCM_PROVIDER_POLL_MS })
    look()
    await settle(SCM_PROVIDER_POLL_MS)
    expect(slow.listRepositories).toHaveBeenCalledTimes(1)
    await settle(3 * SCM_PROVIDER_POLL_MS)
    expect(slow.listRepositories).toHaveBeenCalledTimes(2)
  })

  it("looks at a provider whose announcements cannot be had", async () => {
    const broken = fake("broken")
    add({
      ...broken.provider,
      onDidChange() {
        throw new Error("no watcher")
      },
    })
    look()
    await settle(SCM_PROVIDER_POLL_MS)
    expect(broken.listRepositories).toHaveBeenCalledTimes(2)
  })

  it("keeps one provider's failure to itself, and what was known of it", async () => {
    const good = fake("good")
    const bad = fake("bad")
    bad.listRepositories.mockRejectedValueOnce(new Error("server down"))
    add(good.provider)
    add(bad.provider)
    const watch = look()
    await settle()
    expect(watch.getState().failures).toEqual([{ provider: bad.provider, error: "server down" }])
    expect(watch.getState().rows).toHaveLength(2)

    good.readRepository.mockRejectedValueOnce(new Error("locked"))
    await watch.refresh("good\u0000a")
    expect(watch.getState().rows[0]).toMatchObject({ error: "locked", snapshot: { headline: "a" } })
    await watch.refresh()
    expect(watch.getState().failures).toEqual([])
    expect(watch.getState().rows).toHaveLength(4)
    expect(watch.getState().rows[0].error).toBeNull()
  })

  it("lets the newest read win, whichever answers last", async () => {
    const one = fake("one")
    add(one.provider)
    const watch = look()
    await settle()
    let answerOld: (snapshot: PluginScmSnapshot) => void = () => {}
    one.readRepository.mockImplementationOnce(() => new Promise((resolve) => (answerOld = resolve)))
    const old = watch.refresh("one\u0000a")
    const signal = one.readRepository.mock.lastCall![1]
    one.readRepository.mockResolvedValueOnce(on("new"))
    await watch.refresh("one\u0000a")
    expect(signal.aborted).toBe(true)
    answerOld(on("old"))
    await old
    expect(watch.getState().rows[0].snapshot?.headline).toBe("new")
  })

  it("drops a provider's rows the moment it goes, and its late answers", async () => {
    const one = fake("one")
    const two = fake("two")
    const remove = add(one.provider)
    add(two.provider)
    const heard = jest.fn()
    const watch = look(heard)
    await settle()
    let answer: (snapshot: PluginScmSnapshot) => void = () => {}
    one.readRepository.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
    const late = watch.refresh("one\u0000a")
    remove()
    expect(watch.getState().rows.map((row) => row.provider.id)).toEqual(["two", "two"])
    expect(one.stopped).toHaveBeenCalled()
    heard.mockClear()
    answer(on("late"))
    await late
    expect(heard).not.toHaveBeenCalled()
  })
})
