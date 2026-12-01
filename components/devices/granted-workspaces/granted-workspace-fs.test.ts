import {
  baseName,
  defaultGrantedWorkspaceFs,
  imageMimeOf,
  joinRelPath,
  parentRelPath,
} from "./granted-workspace-fs"
import {
  listWorkspaceDir,
  readWorkspaceFileVersioned,
  writeWorkspaceFileChecked,
} from "@/lib/files/workspace-fs"

describe("granted workspace paths", () => {
  it("joins, climbs and names workspace-relative paths", () => {
    expect(joinRelPath("", "a.ts")).toBe("a.ts")
    expect(joinRelPath("src/lib", "a.ts")).toBe("src/lib/a.ts")
    expect(parentRelPath("src/lib/a.ts")).toBe("src/lib")
    expect(parentRelPath("a.ts")).toBe("")
    expect(baseName("src/lib/a.ts")).toBe("a.ts")
    expect(baseName("a.ts")).toBe("a.ts")
  })

  it("previews images by extension and opens everything else as text", () => {
    expect(imageMimeOf("assets/Logo.PNG")).toBe("image/png")
    expect(imageMimeOf("icon.svg")).toBe("image/svg+xml")
    expect(imageMimeOf("notes.md")).toBeNull()
    expect(imageMimeOf(".png")).toBeNull()
    expect(imageMimeOf("Makefile")).toBeNull()
  })

  it("defaults to the workspace file commands a grant authorizes", () => {
    expect(defaultGrantedWorkspaceFs.listDir).toBe(listWorkspaceDir)
    expect(defaultGrantedWorkspaceFs.readText).toBe(readWorkspaceFileVersioned)
    expect(defaultGrantedWorkspaceFs.writeChecked).toBe(writeWorkspaceFileChecked)
  })
})
