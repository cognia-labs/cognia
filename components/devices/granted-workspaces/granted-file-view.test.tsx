import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { toast } from "sonner"

import type { WorkspaceEntry } from "@/lib/files/types"

import { GrantedFileView } from "./granted-file-view"
import type { GrantedWorkspaceFs } from "./granted-workspace-fs"

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
jest.mock("@/components/editor/light-code-editor", () => ({
  LightCodeEditor: ({ value, onChange }: { value: string; onChange: (next: string) => void }) => (
    <textarea
      data-testid="editor"
      value={value}
      onChange={(event) => onChange(event.target.value)}
    />
  ),
}))

const ENTRY: WorkspaceEntry = {
  relPath: "notes.md",
  absolutePath: "/host/notes.md",
  isDir: false,
  size: 3,
  mtimeMs: null,
}

function fsWith(overrides: Partial<GrantedWorkspaceFs>): GrantedWorkspaceFs {
  return {
    listDir: jest.fn(),
    readText: jest.fn(async () => ({ content: "one", sha256: "s1", size: 3, mtimeMs: null })),
    readBase64: jest.fn(),
    writeChecked: jest.fn(),
    createDir: jest.fn(),
    rename: jest.fn(),
    trash: jest.fn(),
    restore: jest.fn(),
    ...overrides,
  }
}

describe("GrantedFileView", () => {
  it("names the file it could not open and why", async () => {
    const fs = fsWith({
      readText: jest.fn(async () => {
        throw new Error("stream did not contain valid UTF-8")
      }),
    })
    render(
      <GrantedFileView
        root="cognia-workspace:ws-a"
        entry={ENTRY}
        canWrite
        fs={fs}
        onClose={jest.fn()}
        onDirtyChange={jest.fn()}
      />
    )
    expect(await screen.findByTestId("granted-file-error")).toHaveTextContent(
      "Could not open notes.md: stream did not contain valid UTF-8"
    )
    expect(screen.queryByTestId("granted-file-save")).toBeNull()
  })

  it("keeps the edits and says so when a save is refused for another reason", async () => {
    const fs = fsWith({
      writeChecked: jest.fn(async () => {
        throw new Error("missing_workspace_grant")
      }),
    })
    const onDirtyChange = jest.fn()
    render(
      <GrantedFileView
        root="cognia-workspace:ws-a"
        entry={ENTRY}
        canWrite
        fs={fs}
        onClose={jest.fn()}
        onDirtyChange={onDirtyChange}
      />
    )
    await userEvent.type(await screen.findByTestId("editor"), "!")
    await userEvent.click(screen.getByTestId("granted-file-save"))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Could not save notes.md: missing_workspace_grant")
    )
    expect(screen.getByTestId("editor")).toHaveValue("one!")
    expect(onDirtyChange).toHaveBeenLastCalledWith(true)
    expect(screen.queryByTestId("granted-file-conflict")).toBeNull()
  })

  it("clears its unsaved mark when it closes", async () => {
    const onDirtyChange = jest.fn()
    const { unmount } = render(
      <GrantedFileView
        root="cognia-workspace:ws-a"
        entry={ENTRY}
        canWrite
        fs={fsWith({})}
        onClose={jest.fn()}
        onDirtyChange={onDirtyChange}
      />
    )
    await userEvent.type(await screen.findByTestId("editor"), "!")
    expect(onDirtyChange).toHaveBeenLastCalledWith(true)
    unmount()
    expect(onDirtyChange).toHaveBeenLastCalledWith(false)
  })
})
