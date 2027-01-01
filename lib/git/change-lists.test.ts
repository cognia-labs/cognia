import type { GitFileChange } from "@cognia/plugin-contract/types/git/index"
import {
  addList,
  CHANGE_LIST_BOUNDS,
  commitDraftKey,
  groupChangesByList,
  moveToList,
  NO_CHANGE_LISTS,
  patchList,
  pruneCommitted,
  removeList,
  usableListName,
  type GitChangeLists,
} from "./change-lists"

const change = (path: string, origPath = path): GitFileChange => ({
  path,
  origPath,
  status: origPath === path ? "modified" : "renamed",
  staged: false,
  group: "changes",
})

function lists(): GitChangeLists {
  const state = addList(NO_CHANGE_LISTS, { id: "a", name: "Login" }, ["a.ts"])
  return addList(state, { id: "b", name: "Docs" }, ["b.md"])
}

describe("named change lists", () => {
  it("shows each change in its list and everything else in none", () => {
    const { listed, rest } = groupChangesByList(
      [change("a.ts"), change("b.md"), change("c.ts")],
      lists().lists
    )
    expect(listed.map(({ list, changes }) => [list.name, changes.map((c) => c.path)])).toEqual([
      ["Login", ["a.ts"]],
      ["Docs", ["b.md"]],
    ])
    expect(rest.map((c) => c.path)).toEqual(["c.ts"])
  })

  it("keeps a moved file in the list its old name was put in", () => {
    const { listed, rest } = groupChangesByList([change("moved.ts", "a.ts")], lists().lists)
    expect(listed[0].changes).toHaveLength(1)
    expect(rest).toEqual([])
  })

  it("has a file in one list at a time", () => {
    const moved = moveToList(lists(), ["a.ts"], "b")
    expect(moved.lists.map((list) => list.paths)).toEqual([[], ["b.md", "a.ts"]])
    expect(moveToList(moved, ["a.ts", "b.md"], null).lists.map((list) => list.paths)).toEqual([
      [],
      [],
    ])
  })

  it("refuses an empty or a taken name, and its own is not taken", () => {
    const state = lists()
    expect(usableListName(state.lists, "  ")).toBeNull()
    expect(usableListName(state.lists, " Docs ")).toBeNull()
    expect(usableListName(state.lists, "Docs", "b")).toBe("Docs")
    expect(addList(state, { id: "c", name: "Docs" })).toBe(state)
    expect(patchList(state, "a", { name: "Docs" })).toBe(state)
    expect(patchList(state, "a", { name: "Sign-in" }).lists[0].name).toBe("Sign-in")
  })

  it("stops at a bounded number of lists", () => {
    let state: GitChangeLists = NO_CHANGE_LISTS
    for (let i = 0; i <= CHANGE_LIST_BOUNDS.listMax; i++) {
      state = addList(state, { id: String(i), name: `List ${i}` })
    }
    expect(state.lists).toHaveLength(CHANGE_LIST_BOUNDS.listMax)
  })

  it("lets go of the files a commit took, and only of those", () => {
    const state = pruneCommitted(lists(), "one", [change("a.ts"), change("b.md")])
    expect(state.lists.map((list) => list.paths)).toEqual([["a.ts"], ["b.md"]])
    // Stashed or discarded: the same commit, so the file may come back.
    expect(pruneCommitted(state, "one", [change("b.md")])).toBe(state)
    expect(pruneCommitted(state, "two", [change("b.md")]).lists.map((list) => list.paths)).toEqual([
      [],
      ["b.md"],
    ])
  })

  it("sets the commit box back when its list goes", () => {
    const state = { ...lists(), target: "a" }
    expect(removeList(state, "b").target).toBe("a")
    expect(removeList(state, "a")).toMatchObject({ target: null, lists: [{ id: "b" }] })
  })

  it("keeps a message per list", () => {
    expect(commitDraftKey("/r", null)).toBe("/r")
    expect(commitDraftKey("/r", "a")).not.toBe(commitDraftKey("/r", "b"))
  })
})
