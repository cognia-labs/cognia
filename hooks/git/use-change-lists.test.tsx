import { act, renderHook } from "@testing-library/react"
import { useGitStore } from "@/stores/git/git-store"
import { useChangeLists } from "./use-change-lists"

beforeEach(() => act(() => useGitStore.setState({ changeLists: {} })))

describe("useChangeLists", () => {
  it("creates, renames, folds, fills and removes the lists of one repository", () => {
    const { result } = renderHook(() => useChangeLists("/r"))
    act(() => result.current.create("Login", ["a.ts"]))
    const [{ id }] = result.current.lists
    act(() => result.current.rename(id, "Sign-in"))
    act(() => result.current.toggle(id))
    act(() => result.current.move(["b.ts"], id))
    act(() => result.current.setTarget(id))
    expect(result.current).toMatchObject({
      target: id,
      lists: [{ name: "Sign-in", collapsed: true, paths: ["a.ts", "b.ts"] }],
    })
    act(() => result.current.move(["a.ts"], null))
    act(() => result.current.toggle(id))
    expect(result.current.lists[0]).toMatchObject({ collapsed: false, paths: ["b.ts"] })
    act(() => result.current.remove(id))
    expect(result.current).toMatchObject({ target: null, lists: [] })
  })

  it("does not touch another repository", () => {
    const first = renderHook(() => useChangeLists("/r"))
    const other = renderHook(() => useChangeLists("/other"))
    act(() => first.result.current.create("Login"))
    expect(other.result.current.lists).toEqual([])
  })
})
