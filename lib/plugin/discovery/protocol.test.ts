import commands from "@/protocol/companion-commands.json"

import {
  DISCOVERY_MUTATE_COMMAND,
  DISCOVERY_READ_COMMAND,
  MAX_DISCOVERY_RECORDS,
  MAX_WORKTREE_PATHS,
  MCP_SIGN_IN_COMMAND,
} from "./protocol"

const command = (name: string) =>
  (commands as { commands: { name: string }[] }).commands.find((row) => row.name === name)

describe("the Host commands", () => {
  // A read can start a program on the Host, and a page asks for it on its own.
  it("reads without an approval, for a device that may start programs", () => {
    expect(command(DISCOVERY_READ_COMMAND)).toMatchObject({
      capability: "process.spawn",
      operation: "read",
      approval: "none",
    })
  })

  it("asks at the Host before anything is added, removed or run", () => {
    expect(command(DISCOVERY_MUTATE_COMMAND)).toMatchObject({
      capability: "process.spawn",
      operation: "side-effect",
      approval: "interactive",
    })
  })

  it("asks at the Host before it keeps a sign-in", () => {
    expect(command(MCP_SIGN_IN_COMMAND)).toMatchObject({
      capability: "secret.manage",
      operation: "side-effect",
      approval: "interactive",
    })
  })
})

it("bounds what one answer and one question can hold", () => {
  expect(MAX_DISCOVERY_RECORDS).toBe(500)
  expect(MAX_WORKTREE_PATHS).toBe(500)
})
