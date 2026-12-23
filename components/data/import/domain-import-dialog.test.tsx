import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { Button } from "@/components/ui/button"

const pickMock = jest.fn(async (..._a: unknown[]) => [] as Array<{ content?: string }>)
const detectMock = jest.fn((..._a: unknown[]) => true)
const getDomainMock = jest.fn((..._a: unknown[]) => ({ defaultStrategy: "skip" }))
const applyMock = jest.fn(async (..._a: unknown[]) => ({
  added: {},
  overwritten: {},
  skipped: {},
}))

const projectMock = jest.fn((_domain: string, payload: Record<string, unknown>) => payload)

jest.mock("@/lib/files/file-bridge", () => ({
  pickAndReadFiles: (...a: unknown[]) => pickMock(...a),
}))
// Mocked wholesale: the real module pulls in Dexie via getDb(), which this
// dialog never needs at unit level.
jest.mock("@/lib/data/domain", () => ({
  detectDomainFile: (...a: unknown[]) => detectMock(...a),
  getDomain: (...a: unknown[]) => getDomainMock(...a),
  applyDomainImport: (...a: unknown[]) => applyMock(...a),
  projectDomainPayload: (...a: [string, Record<string, unknown>]) => projectMock(...a),
}))
const target = { assertActive: jest.fn(), isActive: () => true }
const changed = new Error("database scope changed from a to b")
jest.mock("@/lib/data/restore-target", () => ({
  captureRestoreTarget: () => target,
  isRestoreTargetChanged: (error: unknown) =>
    error === changed || (error as { cause?: unknown }).cause === changed,
  isRestoreIncomplete: (summary: { missingPetAssets?: unknown[] }) =>
    Boolean(summary.missingPetAssets?.length),
  PartialBackupRestoreError: class extends Error {
    constructor(
      message: string,
      readonly partialSummary: unknown,
      _failedSection?: string,
      options?: { cause?: unknown }
    ) {
      super(message, options)
    }
  },
}))
jest.mock("./partial-restore-notice", () => ({
  PartialRestoreNotice: ({ summary }: { summary: { added: Record<string, number> } }) => (
    <div data-testid="partial">{JSON.stringify(summary.added)}</div>
  ),
}))
jest.mock("./import-summary", () => ({
  ImportSummary: () => <div data-testid="summary">summary</div>,
}))
jest.mock("sonner", () => ({
  toast: { success: jest.fn(), warning: jest.fn(), error: jest.fn() },
}))
// Silence the expected-failure log lines in test output.
jest.mock("@cognia/logging", () => ({
  createLogger: () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() }),
}))

import { DomainImportDialog } from "./domain-import-dialog"
import { PartialBackupRestoreError } from "@/lib/data/restore-target"
import { toast } from "sonner"

const VALID_FILE = {
  version: 3,
  domain: "skills",
  exportedAt: "2026-06-01T00:00:00.000Z",
  appVersion: "0.1.0",
  payload: {},
}

function setup() {
  render(
    <DomainImportDialog
      domain={"skills" as never}
      labelKey="skills"
      trigger={<Button>Open</Button>}
    />
  )
}

async function openDialog(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "Open" }))
  expect(await screen.findByText("Import skills")).toBeInTheDocument()
}

beforeEach(() => {
  jest.clearAllMocks()
  pickMock.mockResolvedValue([{ content: JSON.stringify(VALID_FILE) }])
  detectMock.mockReturnValue(true)
  getDomainMock.mockReturnValue({ defaultStrategy: "skip" })
  applyMock.mockResolvedValue({ added: {}, overwritten: {}, skipped: {} })
})

describe("DomainImportDialog", () => {
  it("picks a valid file and applies it with the domain's default strategy", async () => {
    const user = userEvent.setup()
    setup()
    await openDialog(user)

    await user.click(screen.getByRole("button", { name: "Choose file…" }))
    expect(await screen.findByText(/Loaded skills \(exported /)).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Apply" }))
    await waitFor(() =>
      expect(applyMock).toHaveBeenCalledWith(VALID_FILE, "skip", { expectedScope: target })
    )
    expect(await screen.findByTestId("summary")).toBeInTheDocument()
    expect(toast.success).toHaveBeenCalledWith("Import applied.")

    // The footer Done button shares the "Close" name with the dialog's X
    // affordance; the X carries an icon, the footer button is text-only.
    const done = screen
      .getAllByRole("button", { name: "Close" })
      .find((b) => !b.querySelector("svg"))
    expect(done).toBeDefined()
    await user.click(done!)
    await waitFor(() => expect(screen.queryByText("Import skills")).not.toBeInTheDocument())
  })

  it("applies with the strategy chosen in the select", async () => {
    const user = userEvent.setup()
    setup()
    await openDialog(user)

    fireEvent.click(screen.getByRole("combobox"))
    fireEvent.click(within(screen.getByRole("listbox")).getByText("Overwrite the local row"))

    await user.click(screen.getByRole("button", { name: "Choose file…" }))
    await screen.findByText(/Loaded skills/)
    await user.click(screen.getByRole("button", { name: "Apply" }))
    await waitFor(() =>
      expect(applyMock).toHaveBeenCalledWith(VALID_FILE, "overwrite", { expectedScope: target })
    )
  })

  it("rejects a file that is not a domain export", async () => {
    detectMock.mockReturnValue(false)
    const user = userEvent.setup()
    setup()
    await openDialog(user)

    await user.click(screen.getByRole("button", { name: "Choose file…" }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Not a Cognia domain file."))
    // No pending file — the picker stays available, Apply never appears.
    expect(screen.getByRole("button", { name: "Choose file…" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Apply" })).not.toBeInTheDocument()
  })

  it("rejects a file exported for another domain", async () => {
    pickMock.mockResolvedValue([{ content: JSON.stringify({ ...VALID_FILE, domain: "teams" }) }])
    const user = userEvent.setup()
    setup()
    await openDialog(user)

    await user.click(screen.getByRole("button", { name: "Choose file…" }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("File is for teams, not skills."))
    expect(applyMock).not.toHaveBeenCalled()
  })

  it("stays on the picker when the user cancels the file dialog", async () => {
    pickMock.mockResolvedValue([])
    const user = userEvent.setup()
    setup()
    await openDialog(user)

    await user.click(screen.getByRole("button", { name: "Choose file…" }))
    await waitFor(() => expect(pickMock).toHaveBeenCalled())
    expect(toast.error).not.toHaveBeenCalled()
    expect(screen.getByRole("button", { name: "Choose file…" })).toBeInTheDocument()
  })

  it("falls back to the skip strategy when the domain spec is unknown", async () => {
    getDomainMock.mockReturnValue(undefined as never)
    const user = userEvent.setup()
    setup()
    await openDialog(user)

    await user.click(screen.getByRole("button", { name: "Choose file…" }))
    await screen.findByText(/Loaded skills/)
    await user.click(screen.getByRole("button", { name: "Apply" }))
    await waitFor(() =>
      expect(applyMock).toHaveBeenCalledWith(VALID_FILE, "skip", { expectedScope: target })
    )
  })

  it("stringifies non-Error picker rejections", async () => {
    pickMock.mockRejectedValueOnce("picker string failure")
    const user = userEvent.setup()
    setup()
    await openDialog(user)

    await user.click(screen.getByRole("button", { name: "Choose file…" }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("picker string failure"))
  })

  it("surfaces a picker failure as a toast", async () => {
    pickMock.mockRejectedValueOnce(new Error("picker crashed"))
    const user = userEvent.setup()
    setup()
    await openDialog(user)

    await user.click(screen.getByRole("button", { name: "Choose file…" }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("picker crashed"))
    expect(screen.getByRole("button", { name: "Choose file…" })).toBeInTheDocument()
  })

  it("stringifies non-Error apply rejections", async () => {
    applyMock.mockRejectedValueOnce("plain string failure")
    const user = userEvent.setup()
    setup()
    await openDialog(user)

    await user.click(screen.getByRole("button", { name: "Choose file…" }))
    await screen.findByText(/Loaded skills/)
    await user.click(screen.getByRole("button", { name: "Apply" }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("plain string failure"))
  })

  it("surfaces an apply failure as a toast", async () => {
    applyMock.mockRejectedValueOnce(new Error("boom"))
    const user = userEvent.setup()
    setup()
    await openDialog(user)

    await user.click(screen.getByRole("button", { name: "Choose file…" }))
    await screen.findByText(/Loaded skills/)
    await user.click(screen.getByRole("button", { name: "Apply" }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("boom"))
    expect(screen.queryByTestId("summary")).not.toBeInTheDocument()
  })

  it("resets pending state when the dialog is reopened", async () => {
    const user = userEvent.setup()
    setup()
    await openDialog(user)

    await user.click(screen.getByRole("button", { name: "Choose file…" }))
    await screen.findByText(/Loaded skills/)

    // Both the footer button and the dialog's X are exposed as "Close";
    // either path goes through onOpenChange(false) → reset().
    await user.click(screen.getAllByRole("button", { name: "Close" })[0]!)
    await waitFor(() => expect(screen.queryByText("Import skills")).not.toBeInTheDocument())

    await openDialog(user)
    expect(screen.getByRole("button", { name: "Choose file…" })).toBeInTheDocument()
    expect(screen.queryByText(/Loaded skills/)).not.toBeInTheDocument()
  })
})

// This dialog used to commit on nothing but the domain name and a timestamp,
// while its sibling full-restore dialog showed a per-table row count.
describe("DomainImportDialog review step", () => {
  it("shows what the file will write before Apply is reachable", async () => {
    const user = userEvent.setup()
    pickMock.mockResolvedValue([
      {
        content: JSON.stringify({
          ...VALID_FILE,
          payload: { skills: [{ id: "s1" }, { id: "s2" }], characters: [{ id: "c1" }] },
        }),
      },
    ])
    setup()
    await openDialog(user)
    await user.click(screen.getByRole("button", { name: "Choose file…" }))
    const preview = await screen.findByTestId("domain-import-preview")
    expect(within(preview).getByText("skills:")).toBeInTheDocument()
    expect(within(preview).getByText("2")).toBeInTheDocument()
    expect(within(preview).getByText("characters:")).toBeInTheDocument()
  })

  it("previews and applies only what the domain owns", async () => {
    const user = userEvent.setup()
    projectMock.mockReturnValueOnce({ skills: [{ id: "s1" }] })
    pickMock.mockResolvedValue([
      {
        content: JSON.stringify({
          ...VALID_FILE,
          payload: { skills: [{ id: "s1" }], characters: [{ id: "c1" }, { id: "c2" }] },
        }),
      },
    ])
    setup()
    await openDialog(user)
    await user.click(screen.getByRole("button", { name: "Choose file…" }))
    const preview = await screen.findByTestId("domain-import-preview")
    expect(within(preview).getByText("characters:").parentElement).toHaveTextContent(
      "characters: 0"
    )
    await user.click(screen.getByRole("button", { name: "Apply" }))
    await waitFor(() =>
      expect(applyMock).toHaveBeenCalledWith(
        { ...VALID_FILE, payload: { skills: [{ id: "s1" }] } },
        "skip",
        { expectedScope: target }
      )
    )
  })

  it("says the account changed instead of showing database names", async () => {
    const user = userEvent.setup()
    applyMock.mockRejectedValueOnce(changed)
    setup()
    await openDialog(user)
    await user.click(screen.getByRole("button", { name: "Choose file…" }))
    await screen.findByText(/Loaded skills/)
    await user.click(screen.getByRole("button", { name: "Apply" }))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(jest.mocked(toast.error).mock.calls[0]![0]).not.toContain("database scope")
  })

  it("shows what is already written when the import stops partway, and can go on", async () => {
    applyMock.mockRejectedValueOnce(
      new PartialBackupRestoreError("disk full", { added: { skills: 3 } } as never)
    )
    const user = userEvent.setup()
    setup()
    await openDialog(user)
    await user.click(screen.getByRole("button", { name: "Choose file…" }))
    await user.click(await screen.findByRole("button", { name: "Apply" }))
    expect(await screen.findByTestId("partial")).toHaveTextContent('{"skills":3}')
    expect(toast.success).not.toHaveBeenCalled()

    await user.click(screen.getByRole("button", { name: "Apply" }))
    expect(await screen.findByTestId("summary")).toBeInTheDocument()
    expect(screen.queryByTestId("partial")).not.toBeInTheDocument()
  })

  it("asks for the file again once the account it was chosen for is gone", async () => {
    applyMock.mockRejectedValueOnce(
      new PartialBackupRestoreError("switched", { added: { skills: 1 } } as never, "skills", {
        cause: changed,
      })
    )
    const user = userEvent.setup()
    setup()
    await openDialog(user)
    await user.click(screen.getByRole("button", { name: "Choose file…" }))
    await user.click(await screen.findByRole("button", { name: "Apply" }))
    expect(await screen.findByTestId("partial")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Apply" })).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Choose file…" })).toBeInTheDocument()
  })

  it("does not call an import complete when some of it is not in place", async () => {
    applyMock.mockResolvedValueOnce({
      added: {},
      overwritten: {},
      skipped: {},
      missingPetAssets: [{ kind: "live2d", id: "m", reason: "absent" }],
    } as never)
    const user = userEvent.setup()
    setup()
    await openDialog(user)
    await user.click(screen.getByRole("button", { name: "Choose file…" }))
    await user.click(await screen.findByRole("button", { name: "Apply" }))
    expect(await screen.findByTestId("summary")).toBeInTheDocument()
    expect(toast.warning).toHaveBeenCalledTimes(1)
    expect(toast.success).not.toHaveBeenCalled()
  })

  it("renders zero counts rather than hiding empty tables", async () => {
    const user = userEvent.setup()
    pickMock.mockResolvedValue([
      { content: JSON.stringify({ ...VALID_FILE, payload: { skills: [] } }) },
    ])
    setup()
    await openDialog(user)
    await user.click(screen.getByRole("button", { name: "Choose file…" }))
    const preview = await screen.findByTestId("domain-import-preview")
    expect(within(preview).getByText("skills:")).toBeInTheDocument()
    expect(within(preview).getAllByText("0").length).toBeGreaterThan(0)
  })

  it("keeps the preview out of the way until a file is picked", async () => {
    const user = userEvent.setup()
    setup()
    await openDialog(user)
    expect(screen.queryByTestId("domain-import-preview")).not.toBeInTheDocument()
  })
})

it("keeps a tall import preview scrollable with a bounded strategy picker", async () => {
  const user = userEvent.setup()
  setup()
  await openDialog(user)
  expect(screen.getByRole("dialog")).toHaveClass("max-h-[85vh]", "overflow-y-auto")
  expect(screen.getByRole("combobox")).toHaveClass("max-w-full", "min-w-0")
})
