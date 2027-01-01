const mockLeases: string[] = []
const mockWrites: Array<[string, unknown[]]> = []
jest.mock("@/lib/git/commands", () => {
  const write =
    (name: string) =>
    async (...args: unknown[]) => {
      mockWrites.push([name, args])
      return name
    }
  return {
    gitCreateBranch: write("git_create_branch"),
    gitFetch: write("git_fetch"),
    gitStackCancel: write("git_stack_cancel"),
    gitStackPush: write("git_stack_push"),
    gitStackRestack: write("git_stack_restack"),
    gitStackRevert: write("git_stack_revert"),
    gitStackSetParent: write("git_stack_set_parent"),
    runGitUserAction: async (command: string, operation: () => Promise<unknown>) => {
      mockLeases.push(command)
      return operation()
    },
  }
})

import { getCommandDescriptor } from "@/lib/tauri/command-descriptors"

import { personStackGit, STACK_ACTION_COMMANDS } from "./person-git"

beforeEach(() => {
  mockLeases.length = 0
  mockWrites.length = 0
})

it("runs each write under a lease for that command, with its own arguments", async () => {
  await personStackGit.setParent("/r", "b", "a")
  await personStackGit.restack("/r", "main", ["a", "b"])
  await personStackGit.push("/r", "origin", ["a"], { a: "1" })
  await personStackGit.revert("/r", "a", "refs/x")
  await personStackGit.cancel("/r")
  await personStackGit.createBranch("/r", "c", true, "b")
  await personStackGit.fetch("/r", "origin")
  expect(mockLeases).toEqual(mockWrites.map(([name]) => name))
  expect(mockWrites).toEqual([
    ["git_stack_set_parent", ["/r", "b", "a"]],
    ["git_stack_restack", ["/r", "main", ["a", "b"]]],
    ["git_stack_push", ["/r", "origin", ["a"], { a: "1" }]],
    ["git_stack_revert", ["/r", "a", "refs/x"]],
    ["git_stack_cancel", ["/r"]],
    ["git_create_branch", ["/r", "c", true, "b"]],
    ["git_fetch", ["/r", "origin"]],
  ])
})

it("names only commands that exist, so no button is off for good", () => {
  for (const command of new Set(Object.values(STACK_ACTION_COMMANDS).flat())) {
    expect(getCommandDescriptor(command)).toBeDefined()
  }
})
