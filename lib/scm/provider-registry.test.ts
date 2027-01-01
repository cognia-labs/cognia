import {
  listScmProviders,
  registerScmProvider,
  subscribeScmProviders,
  type ScmProvider,
} from "./provider-registry"

const provider = (id: string) => ({ id }) as ScmProvider

describe("source control providers", () => {
  it("lists what is registered, and says when that changes", () => {
    const heard = jest.fn()
    const stop = subscribeScmProviders(heard)
    const before = listScmProviders()
    const a = provider("p:a")
    const removeA = registerScmProvider(a)
    const removeB = registerScmProvider(provider("p:b"))
    expect(before).toEqual([])
    expect(listScmProviders().map(({ id }) => id)).toEqual(["p:a", "p:b"])
    expect(listScmProviders()).toBe(listScmProviders())

    expect(() => registerScmProvider(provider("p:a"))).toThrow("already registered")
    removeA()
    removeA()
    expect(listScmProviders().map(({ id }) => id)).toEqual(["p:b"])
    expect(heard).toHaveBeenCalledTimes(3)
    stop()
    removeB()
    expect(heard).toHaveBeenCalledTimes(3)
  })
})
