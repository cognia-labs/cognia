import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { DEFAULT_BACKUP_AUTO_SCHEDULE } from "@cognia/agent-config-types"

const saveMock = jest.fn(async (..._args: unknown[]) => {})
const settingsState = {
  settings: {
    backupAutoSchedule: {
      ...DEFAULT_BACKUP_AUTO_SCHEDULE,
      dirPath: "/Users/alice/Google Drive/private-backups",
    },
    backupReminderDays: 7,
  },
  save: (input: unknown) =>
    saveMock(typeof input === "function" ? input(settingsState.settings) : input),
}

jest.mock("@/stores/settings", () => ({
  useSettingsStore: (selector: (state: typeof settingsState) => unknown) => selector(settingsState),
}))
jest.mock("@/lib/tauri", () => ({ isTauri: () => true }))

const routerPushMock = jest.fn()
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: routerPushMock }),
}))
const startNewSessionMock = jest.fn(async (..._args: unknown[]) => ({ id: "cloud-session" }))
jest.mock("@/lib/chat/start-session", () => ({
  startNewSession: (...args: unknown[]) => startNewSessionMock(...args),
}))
const queuePendingChatPromptMock = jest.fn()
jest.mock("@/lib/chat/pending-prompt", () => ({
  queuePendingChatPrompt: (...args: unknown[]) => queuePendingChatPromptMock(...args),
}))

const mockPick = jest.fn<Promise<string | null>, []>()
jest.mock("@/lib/files/file-bridge", () => ({ pickDirectory: () => mockPick() }))
import { activateAccountDatabase, clearAccountDatabaseSelection } from "@/lib/db/schema"
import { ScheduleCard } from "./schedule-card"

describe("ScheduleCard", () => {
  beforeEach(() => {
    saveMock.mockClear()
    routerPushMock.mockClear()
    startNewSessionMock.mockClear()
    startNewSessionMock.mockResolvedValue({ id: "cloud-session" })
    queuePendingChatPromptMock.mockClear()
  })

  it("drops a folder picked for another account and displays the new account destination", async () => {
    const user = userEvent.setup()
    let finish!: (folder: string) => void
    const picking = new Promise<string>((resolve) => {
      finish = resolve
    })
    mockPick.mockReturnValueOnce(picking)
    const old = settingsState.settings.backupAutoSchedule
    const view = render(<ScheduleCard />)
    try {
      await user.click(screen.getByRole("button", { name: /Choose folder/ }))
      expect(mockPick).toHaveBeenCalledTimes(1)
      act(() => activateAccountDatabase("backup-picker-b"))
      settingsState.settings.backupAutoSchedule = { ...old, dirPath: "/account/b" }
      view.rerender(<ScheduleCard />)
      await act(async () => {
        finish("/account/a")
        await picking
      })
      expect(saveMock).not.toHaveBeenCalled()
      expect(screen.getByRole("textbox", { name: "Destination folder" })).toHaveValue("/account/b")
    } finally {
      view.unmount()
      settingsState.settings.backupAutoSchedule = old
      clearAccountDatabaseSelection()
    }
  })

  it("changes retention without reverting the scheduler's latest destination or backup receipt", async () => {
    const user = userEvent.setup()
    const latest = {
      ...settingsState.settings.backupAutoSchedule,
      dirPath: "/destination/revised",
      lastRunAt: "2026-11-06T00:00:00Z",
    }
    render(<ScheduleCard />)
    const input = screen.getByLabelText("Max folder size (MB, 0 = unlimited)")
    const old = settingsState.settings.backupAutoSchedule
    try {
      await user.type(input, "45")
      settingsState.settings.backupAutoSchedule = latest
      await user.keyboard("{Enter}")
      await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(1))
      expect(saveMock).toHaveBeenCalledWith({ backupAutoSchedule: { ...latest, maxTotalMb: 45 } })
    } finally {
      settingsState.settings.backupAutoSchedule = old
    }
  })

  it("documents desktop-synced cloud folders and opens credential-free AI setup", async () => {
    const user = userEvent.setup()
    render(<ScheduleCard />)

    expect(screen.getByText("Google Drive")).toBeInTheDocument()
    expect(screen.getByRole("link", { name: /Official setup guide/ })).toHaveAttribute(
      "href",
      expect.stringContaining("support.google.com")
    )

    await user.click(screen.getByRole("button", { name: "Configure cloud folder with AI" }))

    await waitFor(() => expect(startNewSessionMock).toHaveBeenCalled())
    expect(queuePendingChatPromptMock).toHaveBeenCalledWith(
      "cloud-session",
      expect.stringContaining("Google Drive")
    )
    const prompt = queuePendingChatPromptMock.mock.calls[0]?.[1] as string
    expect(prompt).not.toContain("/Users/alice")
    expect(routerPushMock).toHaveBeenCalledWith("/")
  })

  it("edits maxTotalMb as a local draft and commits on blur, Enter, or clear without writing per keystroke", async () => {
    const user = userEvent.setup()
    saveMock.mockClear()
    const { rerender } = render(<ScheduleCard />)

    const input = screen.getByLabelText("Max folder size (MB, 0 = unlimited)")
    expect(input).toHaveAttribute("placeholder", "Unlimited")
    await user.type(input, "250")
    expect(saveMock).not.toHaveBeenCalled()

    await user.keyboard("{Enter}")
    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(1))
    expect(saveMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        backupAutoSchedule: expect.objectContaining({ maxTotalMb: 250 }),
      })
    )

    // Clearing the field and blurring resets maxTotalMb back to undefined (unlimited).
    settingsState.settings.backupAutoSchedule = {
      ...settingsState.settings.backupAutoSchedule,
      maxTotalMb: 250,
    }
    rerender(<ScheduleCard />)
    await user.clear(input)
    await user.tab()
    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(2))
    expect(saveMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        backupAutoSchedule: expect.objectContaining({ maxTotalMb: undefined }),
      })
    )
    settingsState.settings.backupAutoSchedule = {
      ...DEFAULT_BACKUP_AUTO_SCHEDULE,
      dirPath: "/Users/alice/Google Drive/private-backups",
    }
  })

  it("reverts maxTotalMb draft on save failure and blocks duplicate Enter+Blur concurrent writes (TLC Model 6)", async () => {
    const user = userEvent.setup()
    let rejectSave!: (err: Error) => void
    saveMock.mockReset().mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSave = reject
        })
    )
    render(<ScheduleCard />)

    const input = screen.getByLabelText("Max folder size (MB, 0 = unlimited)")
    await user.type(input, "250")
    await user.keyboard("{Enter}")
    // Blurring while the first save is still in flight must not enqueue a second save.
    input.blur()
    expect(saveMock).toHaveBeenCalledTimes(1)

    // When the save rejects, draft reverts to persisted unlimited ("") instead of staying at "250".
    rejectSave(new Error("disk full"))
    await waitFor(() => expect(input).toHaveValue(null))
  })
})
