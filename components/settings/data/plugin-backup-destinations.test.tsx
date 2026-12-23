import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import common from "@/i18n/messages/en/common.json"
import messages from "@/i18n/messages/en/settings/data.json"
import { PluginBackupDestinations } from "./plugin-backup-destinations"
import { runRemoteBackupSyncNow } from "@/lib/data/destinations/sync-now"
import {
  listBackupDestinationSnapshots,
  restoreFromBackupDestination,
} from "@/lib/data/destinations/restore"

jest.mock("@/lib/data/destinations", () => ({
  getBackupDestinationRevision: () => 0,
  subscribeBackupDestinations: () => () => {},
  listBackupDestinations: () => [
    { id: "webdav", label: "WebDAV" },
    { id: "plugin:fake/archive", pluginId: "fake", label: "Archive" },
  ],
  readBackupDestinationReadiness: async () => ({ state: "ready" }),
}))
jest.mock("@/lib/data/destinations/sync-now", () => ({
  runRemoteBackupSyncNow: jest.fn(async () => ({ ok: true })),
}))
jest.mock("@/lib/data/destinations/restore", () => ({
  supportsBackupDestinationRestore: jest.fn(() => false),
  listBackupDestinationSnapshots: jest.fn(async () => [
    { remoteId: "remote", label: "Snapshot one" },
  ]),
  restoreFromBackupDestination: jest.fn(),
}))
let account = "first"
jest.mock("@/lib/data/restore-target", () => ({
  ...jest.requireActual("@/lib/data/restore-target"),
  captureRestoreTarget: () => ({ databaseName: account }),
}))
jest.mock("sonner", () => ({
  toast: { success: jest.fn(), warning: jest.fn(), error: jest.fn() },
}))
jest.mock("@/lib/webdav/passphrase-cache", () => ({ getSyncPassphrase: () => "cached" }))
jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: () => ({
    destination: "plugin:fake/archive",
    success: true,
    result: { status: "success" },
  }),
}))
import { toast } from "sonner"
import { supportsBackupDestinationRestore } from "@/lib/data/destinations/restore"
import { PartialBackupRestoreError } from "@/lib/data/restore-target"
import { DatabaseScopeChangedError } from "@/lib/db/schema"

const SUMMARY = { added: { skills: 1 }, overwritten: {}, skipped: {}, builtInsSkipped: {} }

function mount() {
  return render(
    <NextIntlClientProvider locale="en" messages={{ common, settings: { data: messages } }}>
      <PluginBackupDestinations />
    </NextIntlClientProvider>
  )
}
beforeEach(() => {
  jest.clearAllMocks()
  account = "first"
  jest.mocked(supportsBackupDestinationRestore).mockReturnValue(false)
  jest.mocked(restoreFromBackupDestination).mockResolvedValue({ summary: SUMMARY })
})

it("offers a generic plugin card with history, settings and Host backup but no restore without list/download", async () => {
  mount()
  expect(screen.getByRole("heading", { name: "Archive" })).toBeInTheDocument()
  expect(screen.queryByRole("heading", { name: "WebDAV" })).not.toBeInTheDocument()
  expect(screen.getByText("Last result: Succeeded")).toBeInTheDocument()
  expect(screen.getByRole("link", { name: "Plugin settings" })).toHaveAttribute(
    "href",
    "/plugins?plugin=fake&subtab=configure"
  )
  expect(screen.queryByRole("button", { name: "Restore" })).not.toBeInTheDocument()
  await waitFor(() => expect(screen.getByRole("button", { name: "Back up now" })).toBeEnabled())
  fireEvent.change(screen.getByLabelText("Sync passphrase"), { target: { value: "typed-pass" } })
  fireEvent.click(screen.getByRole("button", { name: "Back up now" }))
  await waitFor(() =>
    expect(runRemoteBackupSyncNow).toHaveBeenCalledWith("plugin:fake/archive", "typed-pass", {
      signal: expect.any(AbortSignal),
      credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
    })
  )
})

it("offers snapshots and forwards ciphertext restore to the Host after confirmation", async () => {
  jest.mocked(supportsBackupDestinationRestore).mockReturnValue(true)
  mount()
  fireEvent.click(screen.getByRole("button", { name: "Restore" }))
  expect(await screen.findByRole("dialog")).toBeInTheDocument()
  expect(listBackupDestinationSnapshots).toHaveBeenCalledWith(
    "plugin:fake/archive",
    expect.any(AbortSignal),
    { localAuthorization: LOCAL_PERSON_RUN }
  )
  const dialog = screen.getByRole("dialog")
  expect(within(dialog).getByRole("combobox", { name: "Snapshot" })).toHaveTextContent(
    "Snapshot one"
  )
  fireEvent.click(within(dialog).getByRole("button", { name: "Restore" }))
  await waitFor(() =>
    expect(restoreFromBackupDestination).toHaveBeenCalledWith(
      "plugin:fake/archive",
      "remote",
      {
        passphrase: "cached",
        mergeStrategy: "skip",
        includeApiKey: false,
        expectedScope: { databaseName: "first" },
        onImportStart: expect.any(Function),
      },
      expect.any(AbortSignal),
      { localAuthorization: LOCAL_PERSON_RUN }
    )
  )
})

/** Opens the restore dialog for the first account and confirms after a switch to the second. */
async function restoreOnce() {
  jest.mocked(supportsBackupDestinationRestore).mockReturnValue(true)
  mount()
  fireEvent.click(screen.getByRole("button", { name: "Restore" }))
  const dialog = await screen.findByRole("dialog")
  account = "second"
  await waitFor(() => expect(within(dialog).getByRole("button", { name: "Restore" })).toBeEnabled())
  fireEvent.click(within(dialog).getByRole("button", { name: "Restore" }))
  await waitFor(() => expect(restoreFromBackupDestination).toHaveBeenCalledTimes(1))
  return dialog
}

it("restores to the account the snapshots were listed for", async () => {
  await restoreOnce()
  expect(jest.mocked(restoreFromBackupDestination).mock.calls[0]![2].expectedScope).toEqual({
    databaseName: "first",
  })
})

it("keeps the receipt on screen after a complete restore", async () => {
  const dialog = await restoreOnce()
  expect(await within(dialog).findByText("skills=1")).toBeInTheDocument()
  expect(within(dialog).getByText("Import complete")).toBeInTheDocument()
  expect(toast.success).toHaveBeenCalledWith("Backup restored.")
  fireEvent.click(within(dialog).getAllByRole("button", { name: "Close" })[0]!)
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
})

it("does not report success when part of the backup could not be put back", async () => {
  jest.mocked(restoreFromBackupDestination).mockResolvedValue({
    summary: {
      ...SUMMARY,
      localStorage: {
        written: [],
        skipped: [],
        errors: [{ key: "cognia-external-agents", error: "QuotaExceededError" }],
      },
    },
  })
  const dialog = await restoreOnce()
  expect(
    await within(dialog).findByText(/cognia-external-agents \(QuotaExceededError\)/)
  ).toBeInTheDocument()
  expect(within(dialog).queryByText("Import complete")).not.toBeInTheDocument()
  expect(toast.success).not.toHaveBeenCalled()
  expect(toast.warning).toHaveBeenCalledTimes(1)
})

it("lists what was written when the restore stops partway", async () => {
  jest
    .mocked(restoreFromBackupDestination)
    .mockRejectedValue(new PartialBackupRestoreError("disk full", SUMMARY, "messages"))
  const dialog = await restoreOnce()
  expect(
    await within(dialog).findByText(/Earlier sections were already written/)
  ).toBeInTheDocument()
  expect(within(dialog).getByText("skills=1")).toBeInTheDocument()
  expect(toast.error).toHaveBeenCalledWith("Backup operation failed.")
  // It can be run again from here.
  await waitFor(() => expect(within(dialog).getByRole("button", { name: "Restore" })).toBeEnabled())
})

it("asks to choose the snapshot again after an account change", async () => {
  jest
    .mocked(restoreFromBackupDestination)
    .mockRejectedValue(new DatabaseScopeChangedError("first", "second"))
  await restoreOnce()
  await waitFor(() =>
    expect(toast.error).toHaveBeenCalledWith(
      "The active account or target changed after you chose this backup. Choose it again."
    )
  )
})
