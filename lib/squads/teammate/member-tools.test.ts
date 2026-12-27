import { memberToolDenials } from "./member-tools"

describe("memberToolDenials", () => {
  it("takes the private task list from every member, in both spellings", () => {
    const denied = memberToolDenials({ readOnly: false })
    expect(denied).toEqual(
      expect.arrayContaining(["TaskList", "TaskCreate", "mcp__cognia-tools__TaskList"])
    )
    expect(denied).not.toContain("TodoWrite")
    expect(denied).not.toContain("edit")
  })

  it("takes the file writers from a member whose task only reads", () => {
    const denied = memberToolDenials({ readOnly: true })
    expect(denied).toEqual(
      expect.arrayContaining([
        "edit",
        "write",
        "apply_patch",
        "NotebookEdit",
        "file_move",
        "directory_delete",
        "git_commit",
        "Edit",
        "mcp__cognia-tools__write",
      ])
    )
  })

  it("leaves reading, searching and running commands", () => {
    const denied = new Set(memberToolDenials({ readOnly: true }))
    for (const name of ["read", "grep", "glob", "ls", "bash", "Bash", "git_diff", "Monitor"])
      expect(denied.has(name)).toBe(false)
  })
})
