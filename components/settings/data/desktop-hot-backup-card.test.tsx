import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { DesktopHotBackupCard } from "./desktop-hot-backup-card"

import { isTauri } from "@/lib/platform/detect"

jest.mock("@/lib/platform/detect", () => ({
  isTauri: jest.fn(() => true),
}))
const mockIsTauri = isTauri as jest.MockedFunction<typeof isTauri>

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}))

const mockToastSuccess = jest.fn()
const mockToastError = jest.fn()
jest.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => mockToastSuccess(...args),
    error: (...args: unknown[]) => mockToastError(...args),
  },
}))

const mockPickSave = jest.fn()
const mockPickArchive = jest.fn()
const mockPickDir = jest.fn()
const mockCreate = jest.fn()
const mockRestore = jest.fn()
const mockVerify = jest.fn()
jest.mock("@/lib/data/desktop-hot-backup", () => ({
  DESKTOP_HOT_BACKUP_MIN_PASSPHRASE_LEN: 8,
  pickDesktopHotBackupSavePath: () => mockPickSave(),
  pickDesktopHotBackupArchiveFile: () => mockPickArchive(),
  pickDesktopHotBackupRestoreDir: () => mockPickDir(),
  createDesktopHotBackup: (...args: unknown[]) => mockCreate(...args),
  restoreDesktopHotBackup: (...args: unknown[]) => mockRestore(...args),
  verifyDesktopDataDirectory: (...args: unknown[]) => mockVerify(...args),
}))

describe("DesktopHotBackupCard", () => {
  beforeEach(() => {
    mockIsTauri.mockReturnValue(true)
    mockToastSuccess.mockReset()
    mockToastError.mockReset()
    mockPickSave.mockReset()
    mockPickArchive.mockReset()
    mockPickDir.mockReset()
    mockCreate.mockReset()
    mockRestore.mockReset()
    mockVerify.mockReset()
  })

  it("renders nothing outside the desktop Tauri runtime", () => {
    mockIsTauri.mockReturnValue(false)
    const { container } = render(<DesktopHotBackupCard />)
    expect(container).toBeEmptyDOMElement()
  })

  it("creates and verifies a desktop hot backup when passphrase meets minimum length", async () => {
    const user = userEvent.setup()
    mockPickSave.mockResolvedValueOnce("/tmp/machine.cgdh")
    mockCreate.mockResolvedValueOnce({
      backupId: "desktop-1",
      archivePath: "/tmp/machine.cgdh",
      manifestSha256: "abc",
      sizeBytes: 2048,
      fileCount: 9,
      databaseCount: 6,
      verified: true,
      createdAt: "2026-11-29T04:00:00Z",
    })

    render(<DesktopHotBackupCard />)
    await user.click(screen.getByRole("button", { name: /createButton/i }))
    expect(mockToastError).toHaveBeenCalledWith(expect.stringContaining("passphraseTooShort"))

    await user.type(screen.getByLabelText("passphraseLabel"), "strong-passphrase")
    await user.click(screen.getByRole("button", { name: /createButton/i }))
    await waitFor(() => {
      expect(mockCreate).toHaveBeenCalledWith("/tmp/machine.cgdh", "strong-passphrase")
      expect(mockToastSuccess).toHaveBeenCalledWith(expect.stringContaining("createSuccess"))
    })
  })

  it("verifies live databases and restores an archive to a chosen folder", async () => {
    const user = userEvent.setup()
    mockVerify.mockResolvedValueOnce({
      dataDirectory: "/data",
      fileCount: 10,
      sqliteIntegrity: true,
      checks: ["Desktop store layout", "jobs.sqlite: SQLite header + integrity_check"],
    })
    mockPickArchive.mockResolvedValueOnce("/tmp/machine.cgdh")
    mockPickDir.mockResolvedValueOnce("/tmp/restored")
    mockRestore.mockResolvedValueOnce({
      recoveryPointId: "desktop-1",
      destination: "/tmp/restored",
      manifestSha256: "abc",
      fileCount: 10,
      readOnlySmoke: true,
    })

    render(<DesktopHotBackupCard />)
    await user.click(screen.getByRole("button", { name: /verifyButton/i }))
    await waitFor(() => {
      expect(screen.getByText(/lastVerifySummary/)).toBeInTheDocument()
    })

    await user.type(screen.getByLabelText("passphraseLabel"), "strong-passphrase")
    await user.click(screen.getByRole("button", { name: /restoreButton/i }))
    await waitFor(() => {
      expect(mockRestore).toHaveBeenCalledWith(
        "/tmp/machine.cgdh",
        "/tmp/restored",
        "strong-passphrase",
        true
      )
      expect(mockToastSuccess).toHaveBeenCalledWith(expect.stringContaining("restoreSuccess"))
    })
  })

  it("reports partial or failed root integrity instead of success (F27)", async () => {
    const user = userEvent.setup()
    mockVerify.mockResolvedValueOnce({
      dataDirectory: "/data",
      fileCount: 4,
      sqliteIntegrity: false,
      checks: ["jobs.sqlite: SQLite header + integrity_check"],
      rootResults: [
        {
          label: "primary",
          directory: "/data",
          ok: true,
          fileCount: 4,
          sqliteIntegrity: true,
          checks: ["jobs.sqlite: SQLite header + integrity_check"],
        },
        {
          label: "shared-cognia",
          directory: "/shared/cognia",
          ok: false,
          fileCount: 0,
          sqliteIntegrity: false,
          checks: [],
          error: "scheduler_metadata.sqlite: corrupt database",
        },
      ],
    })

    render(<DesktopHotBackupCard />)
    await user.click(screen.getByRole("button", { name: /verifyButton/i }))
    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith(expect.stringContaining("verifyPartial"))
      expect(mockToastSuccess).not.toHaveBeenCalled()
      expect(screen.getByText(/lastVerifyFailedSummary/)).toBeInTheDocument()
    })
  })
})
