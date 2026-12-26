const focusSessionInItsWorkspace = jest.fn(async (_id: string) => true)
jest.mock("@/lib/chat/focus-session", () => ({
  focusSessionInItsWorkspace: (id: string) => focusSessionInItsWorkspace(id),
}))
const markSessionRead = jest.fn(async (_id: string) => undefined)
jest.mock("@/lib/db/session-state", () => ({
  markSessionRead: (id: string) => markSessionRead(id),
}))
const runIslandRow = jest.fn(async (_id: string, _command: string) => true)
jest.mock("@/lib/island/row-commands", () => ({
  runIslandRow: (id: string, command: string) => runIslandRow(id, command),
}))
const showMainWindow = jest.fn(async () => true)
jest.mock("@/lib/tauri/overlay-windows", () => ({ showMainWindow: () => showMainWindow() }))

import { clearPetActivity, openPetActivity } from "./commands"
import type { PetActivity, PetActivityRow } from "./tray"

const row = (id: string, over: Partial<PetActivityRow> = {}): PetActivityRow => ({
  id,
  section: "unread",
  kind: "run",
  title: id,
  state: "finished",
  at: 1,
  ...over,
})
const activity: PetActivity = {
  rows: [
    row("run:r1"),
    row("chat:c1", { kind: "conversation" }),
    row("external:codex:s", { kind: "external" }),
    row("run:live", { section: "working", state: "working" }),
  ],
  counts: { "needs-you": 0, unread: 3, working: 1 },
}
const navigate = jest.fn()

beforeEach(() => {
  jest.clearAllMocks()
  runIslandRow.mockResolvedValue(true)
})

describe("openPetActivity", () => {
  it("brings a conversation up in its workspace", async () => {
    await expect(openPetActivity(activity, "chat:c1", navigate)).resolves.toBe(true)
    expect(focusSessionInItsWorkspace).toHaveBeenCalledWith("c1")
    expect(navigate).toHaveBeenCalledWith("/")
    expect(showMainWindow).toHaveBeenCalled()
    expect(runIslandRow).not.toHaveBeenCalled()
  })

  it("brings the window up without leaving the page when the workspace is archived", async () => {
    focusSessionInItsWorkspace.mockResolvedValueOnce(false)
    await expect(openPetActivity(activity, "chat:c1", navigate)).resolves.toBe(true)
    expect(navigate).not.toHaveBeenCalled()
    expect(showMainWindow).toHaveBeenCalled()
  })

  it("opens other work through the island", async () => {
    await expect(openPetActivity(activity, "run:r1", navigate)).resolves.toBe(true)
    expect(runIslandRow).toHaveBeenCalledWith("run:r1", "open-owner")
    expect(navigate).not.toHaveBeenCalled()
  })

  it("says no when the row is gone or its work cannot be opened", async () => {
    await expect(openPetActivity(activity, "run:gone", navigate)).resolves.toBe(false)
    runIslandRow.mockResolvedValue(false)
    await expect(openPetActivity(activity, "run:r1", navigate)).resolves.toBe(false)
  })

  it("goes to an outside agent's terminal, or to the monitored sessions without one", async () => {
    runIslandRow.mockImplementation(async (_id, command) => command === "focus-terminal")
    await expect(openPetActivity(activity, "external:codex:s", navigate)).resolves.toBe(true)
    expect(navigate).not.toHaveBeenCalled()
    runIslandRow.mockResolvedValue(false)
    runIslandRow.mockImplementation(async () => false)
    await expect(openPetActivity(activity, "external:codex:s", navigate)).resolves.toBe(true)
    expect(navigate).toHaveBeenCalledWith(expect.stringContaining("fleet"))
    expect(runIslandRow).toHaveBeenLastCalledWith("external:codex:s", "acknowledge")
  })
})

it("marks only the unread rows it was given as seen", async () => {
  await clearPetActivity(activity, ["run:r1", "chat:c1", "run:live", "run:gone"])
  expect(runIslandRow.mock.calls).toEqual([["run:r1", "acknowledge"]])
  expect(markSessionRead.mock.calls).toEqual([["c1"]])
})
