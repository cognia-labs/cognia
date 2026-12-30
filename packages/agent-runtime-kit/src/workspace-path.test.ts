import { isAbsoluteWorkspacePath, resolveWorkspacePath } from "./workspace-path"

describe("isAbsoluteWorkspacePath", () => {
  it.each(["/", "/work/app", "C:\\work", "d:/work", "\\\\server\\share\\app", "\\\\?\\C:\\work"])(
    "accepts %s",
    (path) => expect(isAbsoluteWorkspacePath(path)).toBe(true)
  )

  it.each(["", ".", "src/a.ts", "..\\a.ts", "C:", "C:a.ts", "\\work", "file:///work"])(
    "refuses %s",
    (path) => expect(isAbsoluteWorkspacePath(path)).toBe(false)
  )
})

describe("resolveWorkspacePath", () => {
  it("keeps an absolute path of either platform", () => {
    expect(resolveWorkspacePath("/other/a.ts", "/work")).toBe("/other/a.ts")
    expect(resolveWorkspacePath("D:\\other\\a.ts", "C:\\work")).toBe("D:\\other\\a.ts")
  })

  it("puts a relative path below the workspace with one separator", () => {
    expect(resolveWorkspacePath("src/a.ts", "/work/")).toBe("/work/src/a.ts")
    expect(resolveWorkspacePath("a.ts", "C:\\")).toBe("C:/a.ts")
    expect(resolveWorkspacePath("a.ts", "/")).toBe("/a.ts")
  })
})
