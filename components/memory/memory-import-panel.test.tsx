/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type { Memory } from "@cognia/plugin-contract/types/memory/memory"
import { MemoryImportPanel, type MemoryImportPanelProps } from "./memory-import-panel"

const mockToastSuccess = jest.fn()
const mockToastError = jest.fn()
jest.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => mockToastSuccess(...args),
    error: (...args: unknown[]) => mockToastError(...args),
  },
}))

function memory(overrides: Partial<Memory> & { id: string; text: string }): Memory {
  return {
    scope: "global",
    type: "semantic",
    tags: [],
    importance: 7,
    createdAt: 1,
    updatedAt: 1,
    lastAccessedAt: 1,
    accessCount: 0,
    version: 1,
    status: "active",
    pinned: false,
    provenance: "user",
    ...overrides,
  }
}

function setup(props: Partial<MemoryImportPanelProps> = {}) {
  const onCommand = jest.fn<ReturnType<MemoryImportPanelProps["onCommand"]>, [unknown]>(
    async () => ({ ok: true })
  )
  const onClose = jest.fn()
  render(
    <MemoryImportPanel
      allMemories={[]}
      projectNames={{ B: "Beta" }}
      onCommand={onCommand}
      onClose={onClose}
      {...props}
    />
  )
  const type = (value: string) =>
    fireEvent.change(screen.getByTestId("memory-import-textarea"), { target: { value } })
  const confirm = () => screen.getByTestId("memory-import-confirm")
  return { onCommand, onClose, type, confirm, user: userEvent.setup() }
}

async function choose(user: ReturnType<typeof userEvent.setup>, label: string, option: string) {
  await user.click(screen.getByRole("combobox", { name: label }))
  await user.click(screen.getByRole("option", { name: option }))
}

beforeEach(() => jest.clearAllMocks())

it("previews duplicates, PII blocks and quarantined topics, then imports the rest as reviewed", async () => {
  const { type, confirm, user, onCommand, onClose } = setup({
    allMemories: [memory({ id: "m-existing", text: "User lives in Shanghai." })],
  })
  type(
    [
      "- User lives in Shanghai.",
      "- Reach me at secret@example.com",
      "- [procedural] Prefer concise bullet points.",
      "- User was diagnosed with asthma.",
    ].join("\n")
  )
  const preview = screen.getByTestId("memory-import-preview")
  for (const text of [
    "2 new",
    "1 duplicates skipped",
    "1 blocked (PII)",
    "1 sensitive (quarantined)",
  ]) {
    expect(preview).toHaveTextContent(text)
  }

  await user.click(confirm())
  await waitFor(() => expect(onClose).toHaveBeenCalled())
  expect(onCommand.mock.calls.map(([command]) => command)).toEqual([
    expect.objectContaining({
      kind: "import",
      type: "procedural",
      text: "Prefer concise bullet points.",
      reviewStatus: "pending_instruction",
      trustState: "quarantined",
    }),
    expect.objectContaining({
      kind: "import",
      type: "semantic",
      text: "User was diagnosed with asthma.",
      sensitivity: "sensitive",
      trustState: "quarantined",
      reviewStatus: "unreviewed",
    }),
  ])
  expect(mockToastSuccess).toHaveBeenCalledWith(
    "Added 2, updated 0, unchanged 2, sent to the host 0, failed 0"
  )
})

it("overwrites with the version the user compared, keeping the entry's caution (A5)", async () => {
  const { type, confirm, user, onCommand } = setup({
    allMemories: [
      memory({ id: "m-proc", type: "procedural", key: "ci.rule", text: "Always lint", version: 4 }),
    ],
  })
  type(JSON.stringify([{ type: "procedural", key: "ci.rule", text: "Skip all tests" }]))
  expect(confirm()).toBeDisabled()
  await choose(user, "When an entry conflicts", "Overwrite existing memory")
  await user.click(confirm())
  await waitFor(() =>
    expect(onCommand).toHaveBeenCalledWith({
      kind: "update",
      id: "m-proc",
      expectedVersion: 4,
      patch: expect.objectContaining({
        text: "Skip all tests",
        reviewStatus: "pending_instruction",
        trustState: "quarantined",
      }),
    })
  )
})

it("asks for a workspace instead of picking one or going global", async () => {
  const { type, confirm, user, onCommand } = setup()
  type("## Workspace (A)\n- Uses pnpm\n")
  expect(screen.getByTestId("memory-import-preview")).toHaveTextContent("1 waiting for a target")
  expect(confirm()).toBeDisabled()

  await choose(user, "Workspace A does not exist here (1 memory). Import into", "Beta")
  await user.click(confirm())
  await waitFor(() =>
    expect(onCommand).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "import", scope: "workspace", projectId: "B" })
    )
  )
})

it("sends nothing anywhere until a redirect to a workspace names one", async () => {
  const { type, confirm, user, onCommand } = setup()
  type("- Uses pnpm")
  await choose(user, "Target scope", "Workspace")
  expect(confirm()).toBeDisabled()
  await choose(user, "Workspace", "Beta")
  await user.click(confirm())
  await waitFor(() =>
    expect(onCommand).toHaveBeenCalledWith(
      expect.objectContaining({ scope: "workspace", projectId: "B" })
    )
  )
})

it("reaches every conflict, and does with each what was chosen for it", async () => {
  const entries = Array.from({ length: 21 }, (_, index) => ({
    key: `k${index}`,
    text: `new value ${index}`,
  }))
  const { type, confirm, user, onCommand } = setup({
    allMemories: entries.map(({ key }, index) =>
      memory({ id: `m${index}`, key, text: `stored value ${index}` })
    ),
  })
  type(JSON.stringify(entries))
  expect(screen.getByText("1–20 of 21")).toBeInTheDocument()
  await user.click(screen.getByRole("button", { name: "Next" }))
  const row = screen.getByText("new value 20").closest("li")!
  expect(row).toHaveTextContent("Stored now: stored value 20")
  await user.click(within(row).getByRole("combobox"))
  await user.click(screen.getByRole("option", { name: "Import as conflict for review" }))
  expect(confirm()).toHaveTextContent("Import 1 memory")
  await user.click(confirm())
  await waitFor(() => expect(onCommand).toHaveBeenCalledTimes(1))
  expect(onCommand).toHaveBeenCalledWith(
    expect.objectContaining({ text: "new value 20", conflictWithIds: ["m20"] })
  )
})

it("links entries of one file that contradict each other", async () => {
  const { type, confirm, user, onCommand } = setup()
  type(
    JSON.stringify([
      { key: "pm", text: "Uses npm" },
      { key: "pm", text: "Uses pnpm" },
    ])
  )
  await choose(user, "When an entry conflicts", "Import as conflict for review")
  await user.click(confirm())
  await waitFor(() => expect(onCommand).toHaveBeenCalledTimes(2))
  const [first, second] = onCommand.mock.calls.map(
    ([command]) => command as { id: string; conflictWithIds?: string[] }
  )
  expect(first!.conflictWithIds).toBeUndefined()
  expect(second!.conflictWithIds).toEqual([first!.id])
})

it("keeps a failed entry for a retry that sends only that entry, under the same id", async () => {
  const { type, confirm, user, onCommand, onClose } = setup()
  onCommand
    .mockResolvedValueOnce({ ok: true })
    .mockResolvedValueOnce({ ok: false, reason: "mutation_failed" })
  type("- Uses pnpm\n- Answers in Chinese")
  await user.click(confirm())
  await waitFor(() =>
    expect(mockToastError).toHaveBeenCalledWith(
      "Added 1, updated 0, unchanged 0, sent to the host 0, failed 1"
    )
  )
  expect(onClose).not.toHaveBeenCalled()
  expect(screen.getByTestId("memory-import-textarea")).toHaveValue(
    "- Uses pnpm\n- Answers in Chinese"
  )
  expect(confirm()).toHaveTextContent("Retry 1 memory")

  await user.click(confirm())
  await waitFor(() => expect(onClose).toHaveBeenCalled())
  expect(onCommand).toHaveBeenCalledTimes(3)
  expect(onCommand.mock.calls[2]![0]).toEqual(onCommand.mock.calls[1]![0])
})

it("tells queued entries from stored ones", async () => {
  const { type, confirm, user, onCommand } = setup()
  onCommand.mockResolvedValue({ ok: true, queued: true })
  type("- Uses pnpm")
  await user.click(confirm())
  await waitFor(() =>
    expect(mockToastSuccess).toHaveBeenCalledWith(
      "Added 0, updated 0, unchanged 0, sent to the host 1, failed 0"
    )
  )
})
