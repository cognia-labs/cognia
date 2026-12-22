import { rowShowsInProject } from "./session-visibility"

const known = new Set(["p1", "p2"])
const remoteHost = { id: "h", label: "Host" }

describe("rowShowsInProject", () => {
  it("files a tab under its own project", () => {
    const row = { projectId: "p1", origin: "remote" as const, remoteHost }
    expect(rowShowsInProject(row, "p1", known)).toBe(true)
    expect(rowShowsInProject(row, "p2", known)).toBe(false)
    expect(rowShowsInProject({ ...row, projectId: null }, "", known)).toBe(true)
    expect(rowShowsInProject({ ...row, projectId: null }, "p1", known)).toBe(false)
  })

  it("shows a Host terminal of an unknown project wherever the user is", () => {
    const row = { projectId: "host-only", origin: "remote" as const, remoteHost }
    expect(rowShowsInProject(row, "p1", known)).toBe(true)
    expect(rowShowsInProject(row, "", known)).toBe(true)
  })

  it("does not move this machine's own terminals", () => {
    const row = { projectId: "deleted", origin: "local" as const, remoteHost: null }
    expect(rowShowsInProject(row, "p1", known)).toBe(false)
  })
})
