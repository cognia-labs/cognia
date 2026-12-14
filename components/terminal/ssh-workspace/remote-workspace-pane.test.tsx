import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type { SshWorkspaceTrustView } from "@/hooks/terminal/use-ssh-workspace-trust"
import type { LightweightSshWorkspaceHandle } from "@/lib/terminal/lightweight-ssh-workspace"
import type { SessionSshWorkspaceBinding } from "@/lib/terminal/ssh-workspace-binding"

let mockUnavailable: "not-desktop" | "remote-host" | null = null
jest.mock("@/lib/terminal/lightweight-ssh-workspace", () => ({
  ...jest.requireActual("@/lib/terminal/lightweight-ssh-workspace"),
  lightweightSshWorkspaceUnavailable: () => mockUnavailable,
}))

let mockTrust: SshWorkspaceTrustView
jest.mock("@/hooks/terminal/use-ssh-workspace-trust", () => ({
  useSshWorkspaceTrust: () => mockTrust,
}))
jest.mock("./ssh-workspace-trust-control", () => ({
  SshWorkspaceTrustControl: () => <div data-testid="mock-trust-control" />,
}))

let treeProps: Record<string, unknown> = {}
jest.mock("@/components/editor/project/project-file-tree", () => ({
  ProjectFileTree: (props: Record<string, unknown>) => {
    treeProps = props
    return <div data-testid="mock-tree" data-read-only={String(props.readOnly)} />
  },
}))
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
      data-testid="mock-editor"
      value={value}
      readOnly={readOnly}
      onChange={(event) => onChange(event.target.value)}
    />
  ),
}))

const mockToast = { success: jest.fn(), error: jest.fn() }
jest.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => mockToast.success(...args),
    error: (...args: unknown[]) => mockToast.error(...args),
  },
}))

import { REMOTE_EDITOR_READ_LIMIT, RemoteWorkspacePane } from "./remote-workspace-pane"

const BINDING: SessionSshWorkspaceBinding = {
  kind: "ssh",
  profileId: "ssh-1",
  remoteRoot: "/srv/app",
}

function trustView(state: "trusted" | "restricted"): SshWorkspaceTrustView {
  return {
    profile: { id: "ssh-1", name: "Build box" } as SshWorkspaceTrustView["profile"],
    profileProblem: null,
    trust: { state, key: "k", fingerprints: ["SHA256:a"] },
    pending: false,
    error: null,
    refresh: jest.fn(),
    trustFolder: jest.fn(async () => true),
    revokeFolder: jest.fn(async () => true),
  }
}

function makeHandle(patch: Partial<LightweightSshWorkspaceHandle> = {}) {
  const treeDeps = { listDir: jest.fn() }
  const handle = {
    binding: BINDING,
    remoteRoot: "/srv/app",
    stat: jest.fn(async () => ({ size: 12 })),
    readFile: jest.fn(async () => "hello world\n"),
    writeFile: jest.fn(async () => {}),
    fileTreeDeps: jest.fn(() => treeDeps),
    ...patch,
  } as unknown as LightweightSshWorkspaceHandle
  return { handle, treeDeps }
}

beforeEach(() => {
  mockUnavailable = null
  mockTrust = trustView("trusted")
  treeProps = {}
  mockToast.success.mockClear()
  mockToast.error.mockClear()
})

async function openReadme() {
  act(() => (treeProps.onOpenFile as (rel: string) => void)("README.md"))
  await screen.findByTestId("mock-editor")
}

describe("RemoteWorkspacePane", () => {
  it("roots the tree at the remote folder through the facade's deps and badges it", () => {
    const { handle, treeDeps } = makeHandle()
    render(<RemoteWorkspacePane binding={BINDING} open={() => handle} />)
    expect(treeProps.rootPath).toBe("/srv/app")
    expect(treeProps.deps).toBe(treeDeps)
    expect(screen.getByText("Build box:/srv/app")).toBeInTheDocument()
    expect(screen.getByTestId("remote-workspace-badge")).toHaveTextContent(/No Sandbox/)
    expect(screen.getByTestId("mock-trust-control")).toBeInTheDocument()
  })

  it("edits and saves a file through the facade in a trusted folder", async () => {
    const { handle } = makeHandle()
    render(<RemoteWorkspacePane binding={BINDING} open={() => handle} />)
    expect(screen.getByTestId("mock-tree")).toHaveAttribute("data-read-only", "false")
    await openReadme()
    expect(handle.readFile).toHaveBeenCalledWith("README.md", {
      maxBytes: REMOTE_EDITOR_READ_LIMIT,
    })
    expect(screen.getByTestId("remote-workspace-save")).toBeDisabled()
    fireEvent.change(screen.getByTestId("mock-editor"), { target: { value: "changed" } })
    await userEvent.click(screen.getByTestId("remote-workspace-save"))
    await waitFor(() => expect(handle.writeFile).toHaveBeenCalledWith("README.md", "changed"))
    expect(mockToast.success).toHaveBeenCalled()
  })

  it("keeps a restricted folder's tree and editor read-only, with no save", async () => {
    mockTrust = trustView("restricted")
    const { handle } = makeHandle()
    render(<RemoteWorkspacePane binding={BINDING} open={() => handle} />)
    expect(screen.getByTestId("mock-tree")).toHaveAttribute("data-read-only", "true")
    await openReadme()
    expect(screen.getByTestId("mock-editor")).toHaveAttribute("readonly")
    expect(screen.queryByTestId("remote-workspace-save")).toBeNull()
    expect(screen.getByTestId("remote-workspace-read-only")).toBeInTheDocument()
  })

  it("explains a write the facade refused for trust", async () => {
    const refusal = Object.assign(new Error("untrusted"), {
      code: "lightweight_ssh_workspace_untrusted",
      retryable: false,
    })
    const { handle } = makeHandle({ writeFile: jest.fn(async () => Promise.reject(refusal)) })
    render(<RemoteWorkspacePane binding={BINDING} open={() => handle} />)
    await openReadme()
    fireEvent.change(screen.getByTestId("mock-editor"), { target: { value: "x" } })
    await userEvent.click(screen.getByTestId("remote-workspace-save"))
    await waitFor(() => expect(mockToast.error).toHaveBeenCalled())
    expect(String(mockToast.error.mock.calls[0][0])).toMatch(/not trusted/i)
  })

  it("names a file too large to open and does not read it", async () => {
    const { handle } = makeHandle({
      stat: jest.fn(async () => ({ size: REMOTE_EDITOR_READ_LIMIT + 1 })) as never,
    })
    render(<RemoteWorkspacePane binding={BINDING} open={() => handle} />)
    act(() => (treeProps.onOpenFile as (rel: string) => void)("big.log"))
    await screen.findByText(/too large/i)
    expect(handle.readFile).not.toHaveBeenCalled()
  })

  it("does not show a binary file as text", async () => {
    const { handle } = makeHandle({ readFile: jest.fn(async () => "PK\u0000\u0003") })
    render(<RemoteWorkspacePane binding={BINDING} open={() => handle} />)
    act(() => (treeProps.onOpenFile as (rel: string) => void)("a.zip"))
    await screen.findByText(/not text/i)
    expect(screen.queryByTestId("mock-editor")).toBeNull()
  })

  it("shows a path outside the root as refused rather than a raw error", async () => {
    const escape = Object.assign(new Error("outside"), {
      code: "remote_workspace_outside_root",
      retryable: false,
    })
    const { handle } = makeHandle({ stat: jest.fn(async () => Promise.reject(escape)) as never })
    render(<RemoteWorkspacePane binding={BINDING} open={() => handle} />)
    act(() => (treeProps.onOpenFile as (rel: string) => void)("link"))
    await screen.findByText(/outside the workspace folder/i)
  })

  it("reports tree failures with the facade's refusal codes", () => {
    const { handle } = makeHandle()
    render(<RemoteWorkspacePane binding={BINDING} open={() => handle} />)
    act(() =>
      (treeProps.onFailure as (f: unknown, o: string, p: string) => void)(
        { kind: "refused", detail: "x", code: "lightweight_ssh_workspace_untrusted" },
        "create",
        "new.txt"
      )
    )
    expect(screen.getByTestId("remote-workspace-notice")).toHaveTextContent(/not trusted/i)
    act(() =>
      (treeProps.onFailure as (f: unknown, o: string, p: string) => void)(
        { kind: "denied", detail: null, code: null },
        "list",
        "secrets"
      )
    )
    expect(screen.getByTestId("remote-workspace-notice")).toHaveTextContent("secrets")
  })

  it("says why off the desktop, and when another Host is driving it", () => {
    mockUnavailable = "not-desktop"
    const { handle } = makeHandle()
    const { rerender } = render(<RemoteWorkspacePane binding={BINDING} open={() => handle} />)
    expect(screen.getByTestId("remote-workspace-unavailable")).toBeInTheDocument()
    mockUnavailable = "remote-host"
    rerender(<RemoteWorkspacePane binding={BINDING} open={() => handle} />)
    expect(screen.getByTestId("remote-workspace-unavailable")).toHaveTextContent(/another/i)
    expect(screen.queryByTestId("mock-tree")).toBeNull()
  })

  it("shows why a binding cannot be opened", () => {
    render(
      <RemoteWorkspacePane
        binding={BINDING}
        open={() => {
          throw new Error("bad root")
        }}
      />
    )
    expect(screen.getByTestId("remote-workspace-invalid")).toHaveTextContent("bad root")
  })

  it("keeps one handle while the binding names the same folder", () => {
    const { handle } = makeHandle()
    const open = jest.fn(() => handle)
    const { rerender } = render(<RemoteWorkspacePane binding={{ ...BINDING }} open={open} />)
    rerender(<RemoteWorkspacePane binding={{ ...BINDING }} open={open} />)
    expect(open).toHaveBeenCalledTimes(1)
  })
})
