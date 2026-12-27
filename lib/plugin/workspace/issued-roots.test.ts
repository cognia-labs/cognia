import { forgetIssuedRoot, forgetIssuedRoots, issuedRoots, noteIssuedRoot } from "./issued-roots"

afterEach(() => {
  forgetIssuedRoots("one")
  forgetIssuedRoots("two")
})

describe("issued workspace roots", () => {
  it("remembers the checkouts the Host made, for the plugin they were made for", () => {
    noteIssuedRoot("one", { root: "/cache/clone", origin: "clone" })
    noteIssuedRoot("one", { root: "/runs/7", origin: "bot-run" })
    expect(issuedRoots("one")).toEqual(["/cache/clone", "/runs/7"])
    expect(issuedRoots("two")).toEqual([])
  })

  it("does not vouch for a path that only the open projects can vouch for", () => {
    noteIssuedRoot("one", { root: "/anywhere", origin: "local-path" })
    noteIssuedRoot("one", { root: "/project", origin: "current-project" })
    expect(issuedRoots("one")).toEqual([])
  })

  it("forgets a released checkout, and all of them with the plugin", () => {
    noteIssuedRoot("one", { root: "/a", origin: "clone" })
    noteIssuedRoot("one", { root: "/b", origin: "clone" })
    forgetIssuedRoot("one", "/a")
    expect(issuedRoots("one")).toEqual(["/b"])
    forgetIssuedRoots("one")
    expect(issuedRoots("one")).toEqual([])
  })
})
