const call = jest.fn(async (_command: string, _args: unknown) => null)
jest.mock("@/lib/tauri", () => ({
  transport: { call: (command: string, args: unknown) => call(command, args) },
}))

import requestSchemas from "@/protocol/companion-request-schemas.json"
import { SOURCE_CONTROL_TOOLS } from "@/lib/git/capabilities"
import { gitTargetFromRemote } from "@/lib/git/target"
import {
  HANDOFF_COMMAND,
  offerHandoff,
  onHandoff,
  receiveHandoff,
  type ReceivedHandoff,
} from "./handoff"

const schema = requestSchemas.commands[HANDOFF_COMMAND]

describe("offerHandoff", () => {
  beforeEach(() => call.mockClear())

  it("sends the repository with the branch, the file and the tool", async () => {
    await offerHandoff(gitTargetFromRemote("root-1", "packages/api"), {
      branch: "main",
      file: { path: "a.ts", staged: true },
      tool: "tags",
    })
    expect(call).toHaveBeenCalledWith(HANDOFF_COMMAND, {
      workspaceId: "root-1",
      relativePath: "packages/api",
      branch: "main",
      file: { path: "a.ts", staged: true },
      tool: "tags",
    })
    expect(Object.keys(schema.properties).sort()).toEqual(
      Object.keys(call.mock.calls[0][1] as object).sort()
    )
  })

  it("leaves out what the page does not know", async () => {
    await offerHandoff(gitTargetFromRemote("root-1"), { branch: null, file: null })
    expect(call).toHaveBeenCalledWith(HANDOFF_COMMAND, { workspaceId: "root-1" })
  })

  it("has nothing to hand on for a repository of this machine", async () => {
    await expect(offerHandoff("/repo")).rejects.toThrow("paired Host")
    expect(call).not.toHaveBeenCalled()
  })

  it("names the tools the contract lets through", () => {
    expect(schema.properties.tool.enum).toEqual([...SOURCE_CONTROL_TOOLS])
  })
})

describe("onHandoff", () => {
  const handoff = (rootDir: string): ReceivedHandoff => ({
    rootDir,
    workspace: "App",
    device: "Phone",
  })

  it("keeps the newest until the window can show it, and shows it once", () => {
    receiveHandoff(handoff("/old"))
    receiveHandoff(handoff("/new"))
    const listener = jest.fn()
    const stop = onHandoff(listener)
    expect(listener.mock.calls).toEqual([[handoff("/new")]])
    receiveHandoff(handoff("/next"))
    expect(listener).toHaveBeenLastCalledWith(handoff("/next"))
    stop()

    const later = jest.fn()
    onHandoff(later)()
    expect(later).not.toHaveBeenCalled()
  })
})
