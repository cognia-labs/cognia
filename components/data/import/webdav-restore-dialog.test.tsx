import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { Button } from "@/components/ui/button"

const listMock = jest.fn(async (..._a: unknown[]) => [
  { name: "latest.enc.cbk", path: "/cognia-backups/latest.enc.cbk", isLatestPointer: true },
  {
    name: "cognia-backup-2026-05-30T01.enc.cbk",
    path: "/cognia-backups/cognia-backup-2026-05-30T01.enc.cbk",
    isLatestPointer: false,
  },
])
const restoreMock = jest.fn(async (..._a: unknown[]) => ({
  summary: { added: {}, overwritten: {}, skipped: {} },
  sourceDevice: undefined as { id: string; label?: string } | undefined,
}))

jest.mock("@/lib/webdav/restore", () => ({
  listRemoteSnapshots: (...a: unknown[]) => listMock(...a),
  restoreFromWebDav: (...a: unknown[]) => restoreMock(...a),
}))
jest.mock("./import-summary", () => ({
  ImportSummary: () => <div data-testid="summary">summary</div>,
}))
let account = "first"
jest.mock("@/lib/data/restore-target", () => ({
  ...jest.requireActual("@/lib/data/restore-target"),
  captureRestoreTarget: () => ({ databaseName: account }),
}))

import { PartialBackupRestoreError } from "@/lib/data/restore-target"
import { DatabaseScopeChangedError } from "@/lib/db/schema"
import { WebDavRestoreDialog } from "./webdav-restore-dialog"

beforeEach(() => {
  account = "first"
  listMock.mockClear()
  restoreMock.mockClear()
  restoreMock.mockResolvedValue({
    summary: { added: {}, overwritten: {}, skipped: {} },
    sourceDevice: undefined,
  })
})

describe("WebDavRestoreDialog", () => {
  it("opens, lists snapshots, and restores the latest by default", async () => {
    const user = userEvent.setup()
    render(<WebDavRestoreDialog trigger={<Button>Open</Button>} />)

    await user.click(screen.getByRole("button", { name: "Open" }))
    await waitFor(() => expect(listMock).toHaveBeenCalled())
    expect(await screen.findByText("Restore from WebDAV")).toBeInTheDocument()

    await user.type(screen.getByLabelText("Passphrase"), "secret")
    await user.click(screen.getByRole("button", { name: "Restore" }))

    await waitFor(() =>
      expect(restoreMock).toHaveBeenCalledWith(
        expect.objectContaining({ path: undefined, passphrase: "secret", mergeStrategy: "skip" })
      )
    )
    expect(await screen.findByTestId("summary")).toBeInTheDocument()
    // No device on this snapshot → "unknown device" provenance line.
    expect(screen.getByTestId("webdav-restore-device")).toBeInTheDocument()
  })

  it("shows the producing device after a restore when the manifest carries one", async () => {
    restoreMock.mockResolvedValueOnce({
      summary: { added: {}, overwritten: {}, skipped: {} },
      sourceDevice: { id: "dev-1", label: "Windows desktop" },
    })
    const user = userEvent.setup()
    render(<WebDavRestoreDialog trigger={<Button>Open</Button>} />)
    await user.click(screen.getByRole("button", { name: "Open" }))
    await screen.findByText("Restore from WebDAV")
    await user.type(screen.getByLabelText("Passphrase"), "secret")
    await user.click(screen.getByRole("button", { name: "Restore" }))
    const line = await screen.findByTestId("webdav-restore-device")
    expect(line).toHaveTextContent(/Windows desktop/)
  })

  it("shows an empty state when the server has no snapshots", async () => {
    listMock.mockResolvedValueOnce([])
    const user = userEvent.setup()
    render(<WebDavRestoreDialog trigger={<Button>Open</Button>} />)
    await user.click(screen.getByRole("button", { name: "Open" }))
    expect(await screen.findByText("No snapshots found on the server.")).toBeInTheDocument()
  })

  it("surfaces a restore error", async () => {
    restoreMock.mockRejectedValueOnce(new Error("bad passphrase"))
    const user = userEvent.setup()
    render(<WebDavRestoreDialog trigger={<Button>Open</Button>} />)
    await user.click(screen.getByRole("button", { name: "Open" }))
    await screen.findByText("Restore from WebDAV")
    await user.type(screen.getByLabelText("Passphrase"), "x")
    await user.click(screen.getByRole("button", { name: "Restore" }))
    await waitFor(() => expect(screen.getByText(/bad passphrase/)).toBeInTheDocument())

    // The snapshot is still on offer: the passphrase can be corrected here.
    await user.type(screen.getByLabelText("Passphrase"), "y")
    await user.click(screen.getByRole("button", { name: "Restore" }))
    expect(await screen.findByTestId("summary")).toBeInTheDocument()
    expect(restoreMock).toHaveBeenLastCalledWith(expect.objectContaining({ passphrase: "xy" }))
  })

  async function openAndRestore() {
    const user = userEvent.setup()
    render(<WebDavRestoreDialog trigger={<Button>Open</Button>} />)
    await user.click(screen.getByRole("button", { name: "Open" }))
    await user.type(await screen.findByLabelText("Passphrase"), "secret")
    account = "second"
    await user.click(screen.getByRole("button", { name: "Restore" }))
  }

  it("restores to the account the snapshots were listed for", async () => {
    await openAndRestore()
    await waitFor(() =>
      expect(restoreMock).toHaveBeenCalledWith(
        expect.objectContaining({ expectedScope: { databaseName: "first" } })
      )
    )
  })

  it("asks to choose again after an account change, without showing database names", async () => {
    restoreMock.mockRejectedValueOnce(new DatabaseScopeChangedError("first", "second"))
    await openAndRestore()
    expect(await screen.findByText(/active account or target changed/)).toBeInTheDocument()
    expect(screen.queryByLabelText("Passphrase")).not.toBeInTheDocument()
    expect(screen.queryByTestId("summary")).not.toBeInTheDocument()
  })

  it("lists what a restore had written when it stopped partway", async () => {
    restoreMock.mockRejectedValueOnce(
      new PartialBackupRestoreError("disk full", {
        added: { skills: 1 },
        overwritten: {},
        skipped: {},
        builtInsSkipped: {},
      })
    )
    await openAndRestore()
    expect(await screen.findByText(/disk full/)).toBeInTheDocument()
    expect(screen.getByText(/Earlier sections were already written/)).toBeInTheDocument()
    expect(screen.getByTestId("summary")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Restore" })).toBeEnabled()
  })
})

it("explains unsupported mobile certificate policy without exposing an error code", async () => {
  listMock.mockRejectedValueOnce(new Error("native_certificate_override_unavailable"))
  const user = userEvent.setup()
  render(<WebDavRestoreDialog trigger={<Button>Open</Button>} />)
  await user.click(screen.getByRole("button", { name: "Open" }))
  expect(
    await screen.findByText(/Certificate overrides are available only in the desktop app/)
  ).toBeInTheDocument()
  expect(screen.queryByText(/native_certificate_override_unavailable/)).not.toBeInTheDocument()
})

it("bounds restore controls and the dialog for narrow and short screens", async () => {
  const user = userEvent.setup()
  render(<WebDavRestoreDialog trigger={<Button>Open</Button>} />)
  await user.click(screen.getByRole("button", { name: "Open" }))
  await screen.findByLabelText("Passphrase")
  expect(screen.getByRole("dialog")).toHaveClass(
    "max-h-[85vh]",
    "overflow-y-auto",
    "[overflow-wrap:anywhere]"
  )
  expect(screen.getAllByRole("combobox")[0].parentElement?.parentElement).toHaveClass("min-w-0")
  for (const trigger of screen.getAllByRole("combobox")) {
    expect(trigger).toHaveClass("max-w-full", "min-w-0", "[&_[data-slot=select-value]]:min-w-0")
  }
  await user.click(screen.getAllByRole("combobox")[0])
  expect(screen.getByRole("listbox")).toHaveClass("max-w-[calc(100vw-2rem)]")
})
