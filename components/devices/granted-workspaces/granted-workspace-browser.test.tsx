import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { toast } from "sonner"

import type { GrantedWorkspace } from "@/lib/files/granted-workspace"
import type { WorkspaceEntry } from "@/lib/files/types"
import { WorkspaceFileConflictError } from "@/lib/files/workspace-fs"

import { GrantedWorkspaceBrowser } from "./granted-workspace-browser"
import type { GrantedWorkspaceFs } from "./granted-workspace-fs"

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
jest.mock("@/components/editor/light-code-editor", () => ({
  LightCodeEditor: ({
    value,
    onChange,
    readOnly,
  }: {
    value: string
    onChange: (next: string) => void
    readOnly?: boolean
  }) => (
    <textarea
      data-testid="editor"
      value={value}
      readOnly={readOnly}
      onChange={(event) => onChange(event.target.value)}
    />
  ),
}))

/**
 * An in-memory workspace behind the {@link GrantedWorkspaceFs} seam: folders
 * and text files by relative path, with the Host's version check on checked
 * writes.
 */
function fakeGrantedWorkspaceFs(files: Record<string, string>, dirs: string[] = []) {
  const contents = new Map(Object.entries(files))
  const folders = new Set(dirs)
  const sha = (text: string) => `sha-${text.length}-${text}`
  const parentOf = (relPath: string) => relPath.slice(0, Math.max(relPath.lastIndexOf("/"), 0))
  const trashed = new Map<string, [string, string]>()
  const fs: jest.Mocked<GrantedWorkspaceFs> = {
    listDir: jest.fn(async (_root: string, relPath?: string) => {
      const dir = relPath ?? ""
      const entries: WorkspaceEntry[] = [
        ...[...folders]
          .filter((path) => parentOf(path) === dir)
          .map((path) => ({
            relPath: path,
            absolutePath: `/host/${path}`,
            isDir: true,
            size: 0,
            mtimeMs: null,
          })),
        ...[...contents]
          .filter(([path]) => parentOf(path) === dir)
          .map(([path, text]) => ({
            relPath: path,
            absolutePath: `/host/${path}`,
            isDir: false,
            size: text.length,
            mtimeMs: null,
          })),
      ]
      return entries
    }),
    readText: jest.fn(async (_root: string, relPath: string) => {
      const content = contents.get(relPath)
      if (content === undefined) throw new Error("not found")
      return { content, sha256: sha(content), size: content.length, mtimeMs: null }
    }),
    readBase64: jest.fn<
      ReturnType<GrantedWorkspaceFs["readBase64"]>,
      Parameters<GrantedWorkspaceFs["readBase64"]>
    >(async () => "aW1n"),
    writeChecked: jest.fn(async (_root, relPath, content, precondition) => {
      const current = contents.get(relPath)
      if ("expectAbsent" in precondition && precondition.expectAbsent && current !== undefined) {
        throw new WorkspaceFileConflictError(sha(current))
      }
      if ("expectedSha256" in precondition && precondition.expectedSha256 !== sha(current ?? "")) {
        throw new WorkspaceFileConflictError(current === undefined ? null : sha(current))
      }
      contents.set(relPath, content)
      return { sha256: sha(content), size: content.length, mtimeMs: null }
    }),
    createDir: jest.fn(async (_root, relPath) => {
      folders.add(relPath)
    }),
    rename: jest.fn(async (_root, from, to) => {
      const text = contents.get(from)
      if (text === undefined) throw new Error("not found")
      contents.delete(from)
      contents.set(to, text)
    }),
    trash: jest.fn(async (root, relPath) => {
      const trashId = `wstrash_${relPath}`
      trashed.set(trashId, [relPath, contents.get(relPath) ?? ""])
      contents.delete(relPath)
      return { trashId, root, relPath, isDir: false, trashedAtMs: 1 }
    }),
    restore: jest.fn(async (_root, trashId) => {
      const [relPath, text] = trashed.get(trashId) ?? ["", ""]
      contents.set(relPath, text)
      return { relPath, isDir: false }
    }),
  }
  return { fs, contents, folders, sha }
}

const READ_WRITE: GrantedWorkspace = {
  workspaceId: "ws-a",
  displayName: "Alpha",
  capabilities: ["files.read", "files.write"],
}

beforeEach(() => {
  jest.mocked(toast.success).mockClear()
  jest.mocked(toast.error).mockClear()
})

describe("GrantedWorkspaceBrowser (ADR-0245)", () => {
  it("does not offer actions for the previous folder during navigation", async () => {
    const { fs } = fakeGrantedWorkspaceFs({ "a.txt": "one" }, ["src"])
    render(<GrantedWorkspaceBrowser workspace={READ_WRITE} fs={fs} />)
    const folder = await screen.findByTestId("granted-entry-open-src")
    fs.listDir.mockReturnValueOnce(new Promise(() => {}))
    await userEvent.click(folder)
    expect(screen.queryByTestId("granted-entry-rename-a.txt")).toBeNull()
    expect(screen.queryByTestId("granted-entry-open-a.txt")).toBeNull()
    expect(fs.rename).not.toHaveBeenCalled()
  })

  it("lists folders by the workspace id, never a Host path, and walks into them", async () => {
    const { fs } = fakeGrantedWorkspaceFs({ "README.md": "hi", "src/a.ts": "a" }, ["src"])
    render(<GrantedWorkspaceBrowser workspace={READ_WRITE} fs={fs} />)

    await userEvent.click(await screen.findByTestId("granted-entry-open-src"))
    expect(await screen.findByTestId("granted-entry-src/a.ts")).toBeInTheDocument()
    expect(fs.listDir).toHaveBeenLastCalledWith("cognia-workspace:ws-a", "src")
    await userEvent.click(screen.getByTestId("granted-workspace-up"))
    expect(await screen.findByTestId("granted-entry-README.md")).toBeInTheDocument()
  })

  it("opens a file, saves it at the version it read, and reports a Host-side change", async () => {
    const { fs, contents } = fakeGrantedWorkspaceFs({ "notes.md": "one" })
    const onDirtyChange = jest.fn()
    render(<GrantedWorkspaceBrowser workspace={READ_WRITE} fs={fs} onDirtyChange={onDirtyChange} />)

    await userEvent.click(await screen.findByTestId("granted-entry-open-notes.md"))
    const editor = await screen.findByTestId("editor")
    await userEvent.type(editor, " two")
    expect(onDirtyChange).toHaveBeenLastCalledWith(true)
    await userEvent.click(screen.getByTestId("granted-file-save"))
    await waitFor(() => expect(contents.get("notes.md")).toBe("one two"))
    expect(onDirtyChange).toHaveBeenLastCalledWith(false)

    // Someone edits it on the Host; the next save must not overwrite that.
    contents.set("notes.md", "changed on the Host")
    await userEvent.type(screen.getByTestId("editor"), "!")
    await userEvent.click(screen.getByTestId("granted-file-save"))
    expect(await screen.findByTestId("granted-file-conflict")).toBeInTheDocument()
    expect(contents.get("notes.md")).toBe("changed on the Host")
    await userEvent.click(screen.getByTestId("granted-file-reload"))
    await waitFor(() => expect(screen.getByTestId("editor")).toHaveValue("changed on the Host"))
  })

  it("asks before closing a file with unsaved changes", async () => {
    const { fs } = fakeGrantedWorkspaceFs({ "notes.md": "one" })
    render(<GrantedWorkspaceBrowser workspace={READ_WRITE} fs={fs} />)
    await userEvent.click(await screen.findByTestId("granted-entry-open-notes.md"))
    await userEvent.type(await screen.findByTestId("editor"), "!")
    await userEvent.click(screen.getByTestId("granted-file-close"))
    await userEvent.click(await screen.findByTestId("granted-file-discard"))
    expect(await screen.findByTestId("granted-workspace-browser")).toBeInTheDocument()
  })

  it("creates, renames and trashes with undo when the grant allows writing", async () => {
    const { fs, contents, folders } = fakeGrantedWorkspaceFs({ "a.txt": "a" })
    render(<GrantedWorkspaceBrowser workspace={READ_WRITE} fs={fs} />)
    await screen.findByTestId("granted-entry-a.txt")

    await userEvent.click(screen.getByTestId("granted-workspace-new-folder"))
    await userEvent.type(screen.getByTestId("granted-entry-name-input"), "docs")
    await userEvent.click(screen.getByTestId("granted-entry-name-submit"))
    expect(await screen.findByTestId("granted-entry-docs")).toBeInTheDocument()
    expect(folders.has("docs")).toBe(true)

    await userEvent.click(screen.getByTestId("granted-workspace-new-file"))
    await userEvent.type(screen.getByTestId("granted-entry-name-input"), "b.txt")
    await userEvent.click(screen.getByTestId("granted-entry-name-submit"))
    expect(await screen.findByTestId("granted-entry-b.txt")).toBeInTheDocument()
    expect(fs.writeChecked).toHaveBeenLastCalledWith("cognia-workspace:ws-a", "b.txt", "", {
      expectAbsent: true,
    })

    await userEvent.click(screen.getByTestId("granted-entry-actions-a.txt"))
    await userEvent.click(await screen.findByTestId("granted-entry-rename-a.txt"))
    const input = await screen.findByTestId("granted-entry-name-input")
    expect(input).toHaveValue("a.txt")
    await userEvent.clear(input)
    await userEvent.type(input, "c.txt")
    await userEvent.click(screen.getByTestId("granted-entry-name-submit"))
    expect(await screen.findByTestId("granted-entry-c.txt")).toBeInTheDocument()

    await userEvent.click(screen.getByTestId("granted-entry-actions-c.txt"))
    await userEvent.click(await screen.findByTestId("granted-entry-trash-c.txt"))
    await waitFor(() => expect(contents.has("c.txt")).toBe(false))
    const [, options] = jest.mocked(toast.success).mock.calls.at(-1) as unknown as [
      string,
      { action: { onClick: () => void } },
    ]
    options.action.onClick()
    await waitFor(() => expect(contents.get("c.txt")).toBe("a"))
    expect(await screen.findByTestId("granted-entry-c.txt")).toBeInTheDocument()
  })

  it("says why a creation failed and keeps the dialog open", async () => {
    const { fs } = fakeGrantedWorkspaceFs({ "a.txt": "a" })
    render(<GrantedWorkspaceBrowser workspace={READ_WRITE} fs={fs} />)
    await userEvent.click(await screen.findByTestId("granted-workspace-new-file"))
    await userEvent.type(screen.getByTestId("granted-entry-name-input"), "a.txt")
    await userEvent.click(screen.getByTestId("granted-entry-name-submit"))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(screen.getByTestId("granted-entry-name-dialog")).toBeInTheDocument()
  })

  it("offers no change and a read-only editor with a read grant alone", async () => {
    const { fs } = fakeGrantedWorkspaceFs({ "a.txt": "a" })
    render(
      <GrantedWorkspaceBrowser
        workspace={{ ...READ_WRITE, capabilities: ["files.read"] }}
        fs={fs}
      />
    )
    const row = await screen.findByTestId("granted-entry-a.txt")
    expect(within(row).queryByRole("button", { name: /Actions/ })).toBeNull()
    expect(screen.queryByTestId("granted-workspace-new-file")).toBeNull()
    await userEvent.click(screen.getByTestId("granted-entry-open-a.txt"))
    expect(await screen.findByTestId("editor")).toHaveAttribute("readonly")
    expect(screen.getByTestId("granted-file-read-only")).toBeInTheDocument()
    expect(screen.queryByTestId("granted-file-save")).toBeNull()
  })

  it("does not try to list a workspace it may only write to", () => {
    const { fs } = fakeGrantedWorkspaceFs({})
    render(
      <GrantedWorkspaceBrowser
        workspace={{ ...READ_WRITE, capabilities: ["files.write"] }}
        fs={fs}
      />
    )
    expect(screen.getByTestId("granted-workspace-write-only")).toBeInTheDocument()
    expect(fs.listDir).not.toHaveBeenCalled()
  })

  it("previews an image, and refuses a file too large to open", async () => {
    const { fs } = fakeGrantedWorkspaceFs({})
    const big: WorkspaceEntry = {
      relPath: "dump.log",
      absolutePath: "/host/dump.log",
      isDir: false,
      size: 50 * 1024 * 1024,
      mtimeMs: null,
    }
    const logo: WorkspaceEntry = {
      relPath: "logo.png",
      absolutePath: "/host/logo.png",
      isDir: false,
      size: 3,
      mtimeMs: null,
    }
    fs.listDir.mockResolvedValue([big, logo])
    render(<GrantedWorkspaceBrowser workspace={READ_WRITE} fs={fs} />)

    await userEvent.click(await screen.findByTestId("granted-entry-open-logo.png"))
    expect(await screen.findByTestId("granted-file-image")).toHaveAttribute(
      "src",
      "data:image/png;base64,aW1n"
    )
    await userEvent.click(screen.getByTestId("granted-file-close"))
    await userEvent.click(await screen.findByTestId("granted-entry-open-dump.log"))
    expect(await screen.findByTestId("granted-file-too-large")).toBeInTheDocument()
    expect(fs.readText).not.toHaveBeenCalled()
  })

  it("shows the Host's refusal when a folder cannot be listed", async () => {
    const { fs } = fakeGrantedWorkspaceFs({})
    fs.listDir.mockRejectedValueOnce(new Error("missing_workspace_grant"))
    render(<GrantedWorkspaceBrowser workspace={READ_WRITE} fs={fs} />)
    expect(await screen.findByTestId("granted-workspace-list-error")).toHaveTextContent(
      "missing_workspace_grant"
    )
  })
})
