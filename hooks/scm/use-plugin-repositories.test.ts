import { act, renderHook } from "@testing-library/react"
import { registerScmProvider } from "@/lib/scm/provider-registry"
import { usePluginRepositories } from "./use-plugin-repositories"

describe("usePluginRepositories", () => {
  it("follows the providers that come and go", async () => {
    const readRepository = jest.fn(async () => ({ groups: [] }))
    const { result, unmount } = renderHook(() => usePluginRepositories())
    expect(result.current.rows).toEqual([])
    let remove = () => {}
    await act(async () => {
      remove = registerScmProvider({
        id: "p:x",
        pluginId: "p",
        label: "X",
        actions: [],
        listRepositories: async () => [{ id: "r", label: "R" }],
        readRepository,
        runAction: async () => {},
      })
    })
    expect(result.current.rows.map((row) => row.repository.label)).toEqual(["R"])
    await act(() => result.current.refresh())
    expect(readRepository).toHaveBeenCalledTimes(2)
    act(() => remove())
    expect(result.current.rows).toEqual([])
    unmount()
  })
})
