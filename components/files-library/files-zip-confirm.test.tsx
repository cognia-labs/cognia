import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type { FilesZipConfirm } from "@/hooks/files-library/use-files-actions"
import type { FilesZipSkipped } from "@/lib/files-library/export-zip"
import type { FilesEntry } from "@/lib/files-library/types"

import { FILES_ZIP_CONFIRM_NAMED_LIMIT, useFilesZipConfirm } from "./files-zip-confirm"

function Harness({ onReady }: { onReady: (confirm: FilesZipConfirm) => void }) {
  const { confirmPartial, dialog } = useFilesZipConfirm()
  onReady(confirmPartial)
  return <>{dialog}</>
}

function renderConfirm() {
  let confirm: FilesZipConfirm = () => Promise.resolve(false)
  render(<Harness onReady={(fn) => (confirm = fn)} />)
  return (skipped: readonly FilesZipSkipped[], written: number) => {
    let answer: Promise<boolean> = Promise.resolve(false)
    act(() => {
      answer = confirm(skipped, written)
    })
    return answer
  }
}

function entry(key: string, title: string): FilesEntry {
  return {
    key,
    kind: "upload",
    sourceId: key,
    title,
    sourceTitle: title,
    projectIds: [],
    sessionIds: [],
    originAlive: true,
    createdAt: 1,
    updatedAt: 1,
    ownedByFiles: true,
    hidden: false,
    sharedWithMe: false,
    creator: "user",
    searchText: title,
  }
}

describe("useFilesZipConfirm (ADR-0262 S2)", () => {
  it("names each item left out with why, and resolves true on export", async () => {
    const user = userEvent.setup()
    const ask = renderConfirm()
    const answer = ask(
      [
        { entry: entry("upload:a", "huge.mov"), reason: "too_large" },
        { entry: entry("upload:b", "gone.txt"), reason: "missing" },
        {
          entry: entry("upload:c", "flaky.bin"),
          reason: "unreadable",
          code: "files_remote_integrity_failed",
        },
        { entry: entry("upload:d", "odd.bin"), reason: "unreadable", code: "no_such_code" },
      ],
      3
    )
    const dialog = await screen.findByRole("alertdialog", { name: "4 items can’t be included" })
    expect(dialog).toHaveAccessibleDescription("The zip will hold the other 3 items only.")
    const items = within(screen.getByTestId("files-zip-confirm-skipped"))
      .getAllByRole("listitem")
      .map((item) => item.textContent)
    expect(items).toEqual([
      "huge.mov: Larger than 10 MB, too large to move on this connection.",
      "gone.txt: Its content is no longer available.",
      "flaky.bin: The file arrived different from what the desktop read, twice. Try again.",
      "odd.bin: It couldn’t be read.",
    ])
    await user.click(screen.getByRole("button", { name: "Export 3 items" }))
    await expect(answer).resolves.toBe(true)
  })

  it("resolves false on cancel", async () => {
    const user = userEvent.setup()
    const ask = renderConfirm()
    const answer = ask([{ entry: entry("upload:a", "a.txt"), reason: "missing" }], 1)
    const shown = await screen.findByRole("alertdialog")
    expect(shown).toHaveAccessibleName("1 item can’t be included")
    expect(shown).toHaveAccessibleDescription("The zip will hold just the one other item.")
    expect(screen.getByRole("button", { name: "Export 1 item" })).toBeInTheDocument()
    await user.click(screen.getByTestId("files-zip-confirm-cancel"))
    await expect(answer).resolves.toBe(false)
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument())
  })

  it("names the first few and counts the rest", async () => {
    const ask = renderConfirm()
    const skipped = Array.from({ length: FILES_ZIP_CONFIRM_NAMED_LIMIT + 3 }, (_, index) => ({
      entry: entry(`upload:${index}`, `f${index}.txt`),
      reason: "missing" as const,
    }))
    void ask(skipped, 2)
    await screen.findByRole("alertdialog")
    const items = within(screen.getByTestId("files-zip-confirm-skipped")).getAllByRole("listitem")
    expect(items).toHaveLength(FILES_ZIP_CONFIRM_NAMED_LIMIT + 1)
    expect(items.at(-1)).toHaveTextContent("and 3 more")
  })
})
