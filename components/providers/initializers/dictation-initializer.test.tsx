import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { toast } from "sonner"
import { acquireLiveVoiceFocus, tryAcquireDictationFocus } from "@/lib/runtime/audio-focus"
import { localTransport } from "@/lib/tauri"
import { showMainWindow } from "@/lib/tauri/overlay-windows"
import { writeClipboardText } from "@/lib/tauri/clipboard"
import { useAccountStore } from "@/stores/account/account-store"
import { DictationPanel } from "@/components/chat/composer/dictation-panel"
import { DictationInitializer } from "./dictation-initializer"

jest.mock("@/lib/tauri", () => ({ localTransport: { call: jest.fn(), subscribe: jest.fn() } }))
jest.mock("@/lib/tauri/overlay-windows", () => ({ showMainWindow: jest.fn() }))
jest.mock("@/lib/tauri/clipboard", () => ({ writeClipboardText: jest.fn() }))
jest.mock("sonner", () => ({ toast: { error: jest.fn(), success: jest.fn() } }))
jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, args?: { app?: string }) =>
    args?.app ? `${key} ${args.app}` : key,
}))
jest.mock("@/components/chat/composer/voice-controls", () => ({
  VoiceControls: ({ toggleSignal }: { toggleSignal: number }) => <output>{toggleSignal}</output>,
}))
jest.mock("@/components/chat/composer/dictation-panel", () => ({
  DictationPanel: jest.fn(
    jest.requireActual("@/components/chat/composer/dictation-panel").DictationPanel
  ),
}))

async function editDraft() {
  const draft = await screen.findByRole("textbox", { name: "transcript" })
  fireEvent.change(draft, { target: { value: "Reviewed text" } })
}

const lifetime = 30 * 60 * 1000
const target = {
  token: "one-use",
  app: "TextEdit",
  bundleId: "com.apple.TextEdit",
  expiresAtMs: Date.now() + lifetime,
}
const mockInvoke = localTransport.call as jest.Mock
const mockListen = localTransport.subscribe as jest.Mock
const mockShow = showMainWindow as jest.Mock
const mockCopy = writeClipboardText as jest.Mock

async function trigger() {
  expect(mockListen).toHaveBeenCalledWith("dictation://toggle", expect.any(Function))
  await act(async () => {
    await mockListen.mock.calls.at(-1)[1]()
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  useAccountStore.setState({ locked: false, unlockedAccountId: "first", accountRevision: 1 })
  mockListen.mockReturnValue(jest.fn())
  mockShow.mockResolvedValue(true)
  mockCopy.mockResolvedValue(undefined)
  mockInvoke.mockReset().mockResolvedValue({ target })
})

it("shows a checked main window, toggles without retargeting and inserts only on confirmation", async () => {
  render(<DictationInitializer />)
  expect(screen.queryByRole("dialog")).toBeNull()
  await trigger()
  expect(mockInvoke).toHaveBeenCalledWith("dictation_take_shortcut", { capture: true })
  expect(mockShow).toHaveBeenCalledWith({ checked: true })
  await editDraft()
  expect(screen.getByRole("dialog")).toHaveAccessibleDescription("target TextEdit")
  expect(screen.getByRole("status")).toHaveTextContent("1")
  expect(screen.getByRole("button", { name: "insert" })).toBeVisible()
  mockInvoke.mockResolvedValueOnce({ target: null })
  const release = tryAcquireDictationFocus(Symbol("active panel"))
  try {
    await trigger()
  } finally {
    release?.()
  }
  expect(mockInvoke).toHaveBeenCalledWith("dictation_take_shortcut", { capture: false })
  expect(mockInvoke).not.toHaveBeenCalledWith("dictation_finish", expect.anything())
  mockInvoke.mockResolvedValueOnce(true)
  expect(screen.getByRole("status")).toHaveTextContent("2")
  fireEvent.click(screen.getByRole("button", { name: "insert" }))
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(mockInvoke).toHaveBeenCalledWith("dictation_finish", {
    token: target.token,
    text: "Reviewed text",
  })
  expect(mockCopy).not.toHaveBeenCalled()
})

it.each(["pane", "live voice"])(
  "consumes the press without covering an active %s",
  async (owner) => {
    render(<DictationInitializer />)
    const release =
      owner === "pane" ? tryAcquireDictationFocus(Symbol("pane")) : acquireLiveVoiceFocus("call")
    try {
      mockInvoke.mockResolvedValueOnce({ target: null })
      await trigger()
      expect(mockInvoke).toHaveBeenCalledWith("dictation_take_shortcut", { capture: false })
      expect(mockShow).not.toHaveBeenCalled()
      expect(screen.queryByRole("dialog")).toBeNull()
      expect(toast.error).toHaveBeenCalledWith("unavailable")
    } finally {
      release?.()
    }
  }
)

it("discards a captured target when another pane starts during the native request", async () => {
  render(<DictationInitializer />)
  let release!: (() => void) | null
  mockInvoke.mockImplementationOnce(async () => {
    release = tryAcquireDictationFocus(Symbol("pane"))
    return { target }
  })
  try {
    await trigger()
    expect(mockShow).not.toHaveBeenCalled()
    expect(mockInvoke).toHaveBeenCalledWith("dictation_finish", { token: target.token, text: null })
    expect(screen.queryByRole("dialog")).toBeNull()
  } finally {
    release?.()
  }
})

it("does not auto-start on an unverified trigger or if the window cannot be shown", async () => {
  render(<DictationInitializer />)
  mockInvoke.mockResolvedValueOnce(null)
  await trigger()
  expect(mockShow).not.toHaveBeenCalled()
  mockShow.mockResolvedValueOnce(false)
  await trigger()
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(mockInvoke).toHaveBeenCalledWith("dictation_finish", { token: target.token, text: null })
})

it("keeps the reviewed draft for an explicit copy when the original field changed", async () => {
  render(<DictationInitializer />)
  await trigger()
  mockInvoke.mockResolvedValueOnce(false)
  await editDraft()
  fireEvent.click(screen.getByRole("button", { name: "insert" }))
  const copy = await screen.findByRole("button", { name: "copy" })
  expect(screen.getByRole("textbox")).toHaveValue("Reviewed text")
  expect(mockCopy).not.toHaveBeenCalled()
  expect(screen.getByRole("alert")).toHaveTextContent("targetChanged")
  fireEvent.click(copy)
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(mockCopy).toHaveBeenCalledWith("Reviewed text")
})

it.each([
  ["com.apple.TextEdit", "document"],
  ["com.apple.mail", "email"],
  ["com.microsoft.VSCode", "code"],
  ["com.tinyspeck.slackmacgap", "chat"],
  ["com.bytedance.macos.feishu", "chat"],
  ["com.example.mail-preview", undefined],
])("passes only a coarse style hint into DictationPanel for %s", async (bundleId, kind) => {
  render(<DictationInitializer />)
  mockInvoke.mockResolvedValueOnce({
    target: { ...target, bundleId, app: "Private name", targetKind: "chat" },
  })
  await trigger()
  await editDraft()
  expect(screen.getByRole("dialog")).toHaveAccessibleDescription("target Private name")
  expect(jest.mocked(DictationPanel).mock.calls.at(-1)?.[0]).toEqual({
    targetKind: kind,
    toggleSignal: 1,
    insertLabel: "insert",
    onInsert: expect.any(Function),
  })
})

it("keeps the target through long processing, then expires without replacing the draft or extending the deadline on toggle", async () => {
  jest.useFakeTimers()
  try {
    render(<DictationInitializer />)
    const expiresAtMs = Date.now() + lifetime
    mockInvoke.mockResolvedValueOnce({ target: { ...target, expiresAtMs } })
    await trigger()
    await editDraft()
    act(() => {
      jest.advanceTimersByTime(20 * 60 * 1000)
    })
    mockInvoke.mockResolvedValueOnce({ target: null })
    await trigger()
    expect(screen.getByRole("button", { name: "insert" })).toBeEnabled()
    act(() => {
      jest.advanceTimersByTime(expiresAtMs - Date.now())
    })
    expect(screen.getByRole("alert")).toHaveTextContent("targetExpired")
    expect(screen.getByRole("textbox")).toHaveValue("Reviewed text")
    expect(mockInvoke).toHaveBeenCalledWith("dictation_finish", { token: target.token, text: null })
    expect(mockCopy).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "copy" }))
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    expect(mockCopy).toHaveBeenCalledWith("Reviewed text")
  } finally {
    jest.useRealTimers()
  }
})

it("rechecks the deadline synchronously if the timer was throttled", async () => {
  jest.useFakeTimers()
  try {
    render(<DictationInitializer />)
    await trigger()
    await editDraft()
    jest.setSystemTime(target.expiresAtMs)
    fireEvent.click(screen.getByRole("button", { name: "insert" }))
    expect(await screen.findByRole("alert")).toHaveTextContent("targetExpired")
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "dictation_finish",
      expect.objectContaining({ text: "Reviewed text" })
    )
    expect(mockCopy).not.toHaveBeenCalled()
  } finally {
    jest.useRealTimers()
  }
})

it("never attempts a native write without a target and allows retry after a clipboard failure", async () => {
  render(<DictationInitializer />)
  mockInvoke.mockResolvedValueOnce({ target: null })
  await trigger()
  mockCopy.mockRejectedValueOnce(new Error("denied"))
  await editDraft()
  fireEvent.click(screen.getByRole("button", { name: "copy" }))
  expect(await screen.findByRole("alert")).toHaveTextContent("copyFailed")
  expect(mockInvoke).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole("button", { name: "copy" }))
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
})

it.each(["escape", "lock", "account"])(
  "discards the native target without writing on %s",
  async (reason) => {
    render(<DictationInitializer />)
    await trigger()
    await screen.findByRole("button", { name: "insert" })
    if (reason === "escape") fireEvent.keyDown(document, { key: "Escape" })
    else
      act(() => {
        useAccountStore.setState(reason === "lock" ? { locked: true } : { accountRevision: 2 })
      })
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    expect(mockInvoke).toHaveBeenCalledWith("dictation_finish", { token: target.token, text: null })
    expect(mockCopy).not.toHaveBeenCalled()
  }
)
