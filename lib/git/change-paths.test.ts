import { changePaths, collectPaths } from "./change-paths"

describe("changePaths", () => {
  it("names both sides of a rename", () => {
    expect(changePaths({ path: "new.ts", origPath: "old.ts" })).toEqual(["old.ts", "new.ts"])
  })

  it("names a plain change once", () => {
    expect(changePaths({ path: "a.ts", origPath: null })).toEqual(["a.ts"])
    expect(changePaths({ path: "a.ts", origPath: "a.ts" })).toEqual(["a.ts"])
  })
})

describe("collectPaths", () => {
  it("names a path once even when two changes share it", () => {
    expect(
      collectPaths([
        { path: "b.ts", origPath: "a.ts" },
        { path: "a.ts", origPath: null },
      ])
    ).toEqual(["a.ts", "b.ts"])
  })
})
