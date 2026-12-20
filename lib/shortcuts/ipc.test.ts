const invokeMock = jest.fn()
jest.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}))

let tauri = true
jest.mock("@/lib/tauri", () => ({
  isTauri: () => tauri,
  localTransport: { call: jest.fn(), subscribe: jest.fn() },
}))

import { localTransport } from "@/lib/tauri"
import {
  getGlobalShortcutChords,
  listGlobalShortcuts,
  onDictationShortcut,
  takeDictationShortcut,
  finishDictation,
} from "./ipc"

beforeEach(() => {
  jest.clearAllMocks()
  tauri = true
})

describe("listGlobalShortcuts", () => {
  it("returns the registry's rows verbatim", async () => {
    invokeMock.mockResolvedValue([
      { id: "selection.copy", chord: "alt+shift+1" },
      { id: "tray.show", chord: "ctrl+shift+space" },
    ])
    await expect(listGlobalShortcuts()).resolves.toEqual([
      { id: "selection.copy", chord: "alt+shift+1" },
      { id: "tray.show", chord: "ctrl+shift+space" },
    ])
    expect(invokeMock).toHaveBeenCalledWith("shortcut_list")
  })

  it("tolerates a null payload rather than throwing at the call site", async () => {
    invokeMock.mockResolvedValue(null)
    await expect(listGlobalShortcuts()).resolves.toEqual([])
  })

  it("never invokes off the desktop app", async () => {
    tauri = false
    await expect(listGlobalShortcuts()).resolves.toEqual([])
    expect(invokeMock).not.toHaveBeenCalled()
  })
})

describe("getGlobalShortcutChords", () => {
  it("keys the rows by id", async () => {
    invokeMock.mockResolvedValue([
      { id: "selection.copy", chord: "alt+shift+1" },
      { id: "selection.speak", chord: "alt+shift+6" },
    ])
    await expect(getGlobalShortcutChords()).resolves.toEqual({
      "selection.copy": "alt+shift+1",
      "selection.speak": "alt+shift+6",
    })
  })

  it("is empty rather than undefined when nothing is bound", async () => {
    tauri = false
    await expect(getGlobalShortcutChords()).resolves.toEqual({})
  })
})

it("keeps dictation tied to the local shortcut and never routes text through a remote host", async () => {
  const callback = jest.fn()
  onDictationShortcut(callback)
  await takeDictationShortcut(true)
  await finishDictation("token", "reviewed")
  await finishDictation("token", null)
  expect(localTransport.subscribe).toHaveBeenCalledWith("dictation://toggle", callback)
  expect(localTransport.call).toHaveBeenNthCalledWith(1, "dictation_take_shortcut", {
    capture: true,
  })
  expect(localTransport.call).toHaveBeenNthCalledWith(2, "dictation_finish", {
    token: "token",
    text: "reviewed",
  })
  expect(localTransport.call).toHaveBeenNthCalledWith(3, "dictation_finish", {
    token: "token",
    text: null,
  })
})

it("projects only the local target identity, token and native expiry", async () => {
  const target = {
    token: "once",
    app: "TextEdit",
    bundleId: "com.apple.TextEdit",
    expiresAtMs: Date.now() + 1_800_000,
  }
  jest.mocked(localTransport.call).mockResolvedValueOnce({
    target: { ...target, title: "private", targetKind: "code", url: "private" },
  })
  await expect(takeDictationShortcut(true)).resolves.toEqual({ target })
  for (const invalid of [{ token: "" }, { app: null }, { bundleId: 2 }, { expiresAtMs: NaN }]) {
    jest.mocked(localTransport.call).mockResolvedValueOnce({ target: { ...target, ...invalid } })
    await expect(takeDictationShortcut(true)).resolves.toBeNull()
  }
})
