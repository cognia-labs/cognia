/** @jest-environment jsdom */

jest.mock("@/stores/chat", () => ({ useChatStore: { getState: jest.fn() } }))
jest.mock("./smart-snapshot", () => ({ SMART_SNAPSHOT_COMMAND_ID: "chat.captureSmartSnapshot" }))

import { useChatStore } from "@/stores/chat"
import { registerComposerDestination } from "./composer-destinations"
import { registerSmartSnapshotCommand } from "./smart-snapshot-command"
import { SMART_SNAPSHOT_COMMAND_ID } from "./smart-snapshot"
import {
  __resetCommandRegistryForTesting,
  executeCommand,
  getCommand,
  registerCommand,
} from "@/lib/plugin/commands/registry"

let disposers: Array<() => void>

beforeEach(() => {
  disposers = []
  __resetCommandRegistryForTesting()
  jest
    .mocked(useChatStore.getState)
    .mockImplementation(() => ({ activeSessionId: "main" }) as ReturnType<typeof useChatStore.getState>)
})

afterEach(() => {
  for (const dispose of disposers.reverse()) dispose()
  document.body.replaceChildren()
})

function mount(sessionId: string) {
  const root = document.createElement("div")
  root.dataset.composerRoot = ""
  root.dataset.composerSession = sessionId
  const textarea = document.createElement("textarea")
  root.append(textarea)
  document.body.append(root)
  const capture = jest.fn(async () => {})
  const disposeDestination = registerComposerDestination({
    textarea: () => textarea,
    acceptFiles: async (files) => files,
    captureSmartSnapshot: capture,
  })
  const disposeCommand = registerSmartSnapshotCommand("Capture")
  const dispose = () => {
    disposeCommand()
    disposeDestination()
  }
  disposers.push(dispose)
  return { textarea, capture, dispose }
}

it("shares one command across composers without warning and captures into the one the user means", async () => {
  const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
  try {
    const first = mount("main")
    const second = mount("split")
    first.textarea.focus()
    await executeCommand(SMART_SNAPSHOT_COMMAND_ID)
    expect(first.capture).toHaveBeenCalledTimes(1)
    expect(second.capture).not.toHaveBeenCalled()
    second.textarea.focus()
    await executeCommand(SMART_SNAPSHOT_COMMAND_ID)
    expect(second.capture).toHaveBeenCalledTimes(1)
    expect(warn).not.toHaveBeenCalled()
  } finally {
    warn.mockRestore()
  }
})

it("keeps the command until the final composer leaves and tolerates repeated old cleanup", async () => {
  const main = mount("main")
  const aside = mount("aside")
  main.dispose()
  main.dispose()
  expect(getCommand(SMART_SNAPSHOT_COMMAND_ID)).toBeDefined()
  aside.textarea.focus()
  await executeCommand(SMART_SNAPSHOT_COMMAND_ID)
  expect(aside.capture).toHaveBeenCalledTimes(1)
  aside.dispose()
  expect(getCommand(SMART_SNAPSHOT_COMMAND_ID)).toBeUndefined()
  const remounted = mount("main")
  main.dispose()
  await executeCommand(SMART_SNAPSHOT_COMMAND_ID)
  expect(remounted.capture).toHaveBeenCalledTimes(1)
})

it("never removes a command another owner registered after the composers left", async () => {
  const composer = mount("main")
  composer.dispose()
  expect(getCommand(SMART_SNAPSHOT_COMMAND_ID)).toBeUndefined()
  const handler = jest.fn()
  disposers.push(registerCommand({ id: SMART_SNAPSHOT_COMMAND_ID, pluginId: "override", handler }))
  // A stale cleanup from the composer that already left.
  composer.dispose()
  await executeCommand(SMART_SNAPSHOT_COMMAND_ID)
  expect(handler).toHaveBeenCalledTimes(1)
})
