import { cleanup, render, screen, fireEvent, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { ShareLinkDialog } from "./share-link-dialog"
import type { SharePayload } from "@/lib/share/types"

const mockOrganization = jest.fn()
jest.mock("@/lib/share/organization", () => ({
  resolveOrganizationShareEndpoint: () => mockOrganization(),
}))
const mockCreate = jest.fn()
const mockRevoke = jest.fn()

jest.mock("@/lib/share/client", () => {
  class ShareNotConfiguredError extends Error {
    constructor() {
      super("not configured")
      this.name = "ShareNotConfiguredError"
    }
  }
  class SharePayloadTooLargeError extends Error {}
  class ShareRequestError extends Error {
    constructor(readonly status: number) {
      super(`HTTP ${status}`)
    }
  }
  class ShareFilesTooLargeError extends Error {}
  class ShareFilesUploadError extends Error {
    constructor(
      readonly revoked: boolean,
      readonly cause: unknown,
      readonly code: string = "DRAFT"
    ) {
      super("upload failed")
    }
  }
  class ShareLocalRecordError extends Error {
    constructor(
      readonly revoked: boolean,
      readonly code: string,
      readonly cause: unknown
    ) {
      super("record failed")
    }
  }
  return {
    createShareLink: (...a: unknown[]) => mockCreate(...a),
    revokeShareLink: (...a: unknown[]) => mockRevoke(...a),
    ShareOwnerSyncError: class ShareOwnerSyncError extends Error {},
    ShareNotConfiguredError,
    SharePayloadTooLargeError,
    ShareRequestError,
    ShareFilesTooLargeError,
    ShareFilesUploadError,
    ShareLocalRecordError,
  }
})

const mockSelection = jest.fn()
jest.mock("@/hooks/share/use-share-file-selection", () => ({
  useShareFileSelection: (...a: unknown[]) => mockSelection(...a),
}))
const mockPolicy = jest.fn()
jest.mock("@/lib/filespace/policy", () => ({
  ...jest.requireActual("@/lib/filespace/policy"),
  loadEffectiveFileSharingPolicy: (...a: unknown[]) => mockPolicy(...a),
}))
const mockAuthorize = jest.fn()
jest.mock("@/lib/collab/shared-session-access", () => ({
  ...jest.requireActual("@/lib/collab/shared-session-access"),
  assertSharedSessionFileShare: (...a: unknown[]) => mockAuthorize(...a),
}))

import {
  ShareFilesUploadError,
  ShareLocalRecordError,
  ShareNotConfiguredError,
  SharePayloadTooLargeError,
  ShareRequestError,
} from "@/lib/share/client"
import { ShareFileChangedError } from "@/lib/share/blobs"
import { DEFAULT_FILE_SHARING_POLICY } from "@/lib/filespace/policy"
import type { FileSpacePath } from "@/types/filespace"

const PAYLOAD: SharePayload = {
  kind: "chat-html",
  mime: "text/html",
  data: "<p/>",
  encoding: "utf8",
  title: "T",
}
const buildPayload = () => PAYLOAD

const NO_SELECTION = {
  loaded: undefined,
  expanded: { files: [], skippedSensitive: 0, truncated: false, issues: [] },
  pending: false,
  failed: false,
}

beforeEach(() => {
  jest.clearAllMocks()
  mockOrganization.mockResolvedValue(null)
  mockSelection.mockReturnValue(NO_SELECTION)
  mockPolicy.mockResolvedValue({
    policy: DEFAULT_FILE_SHARING_POLICY,
    local: DEFAULT_FILE_SHARING_POLICY,
  })
  mockAuthorize.mockResolvedValue(null)
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: jest.fn().mockResolvedValue(undefined) },
  })
})

function open(props: Partial<React.ComponentProps<typeof ShareLinkDialog>> = {}) {
  return render(
    <ShareLinkDialog buildPayload={buildPayload} open onOpenChange={() => {}} {...props} />
  )
}

describe("ShareLinkDialog", () => {
  it("renders the lifecycle form", () => {
    open()
    expect(screen.getByText("Share via link")).toBeInTheDocument()
    expect(screen.getByText("Expires")).toBeInTheDocument()
    expect(screen.getByText("View limit")).toBeInTheDocument()
  })

  it("renders an artifact summary inside the pre-publish form", () => {
    open({ artifactSummary: <div>Alpha and Bravo</div> })

    expect(screen.getByText("Alpha and Bravo")).toBeInTheDocument()
  })

  it("creates a link with the default lifecycle and shows the url + qr", async () => {
    mockCreate.mockResolvedValue({
      code: "AbC",
      url: "https://share.test/v/AbC#k=KEY",
      expiresAt: 1,
    })
    open()
    fireEvent.click(screen.getByRole("button", { name: "Create link" }))

    await waitFor(() => expect(screen.getByText("Your share link is ready")).toBeInTheDocument())
    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: PAYLOAD,
        ttlSeconds: 604_800,
        maxViews: undefined,
        burnAfterRead: false,
        files: [],
      }),
      undefined
    )
    expect(screen.getByDisplayValue("https://share.test/v/AbC#k=KEY")).toBeInTheDocument()
  })

  it("offers the maximum of 30 days and displays the server's actual expiry", async () => {
    const user = userEvent.setup()
    const expiresAt = 1_900_000_000_000
    mockCreate.mockResolvedValue({ code: "M", url: "https://share.test/v/M#k=K", expiresAt })
    open()
    await user.click(screen.getAllByRole("combobox")[0])
    expect(screen.queryByRole("option", { name: "Never" })).not.toBeInTheDocument()
    await user.click(screen.getByRole("option", { name: "Up to 30 days" }))
    await user.click(screen.getByRole("button", { name: "Create link" }))
    await screen.findByText("Your share link is ready")
    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({ ttlSeconds: 2_592_000 }),
      undefined
    )
    expect(screen.getByText(`Expires: ${new Date(expiresAt).toLocaleString()}`)).toBeInTheDocument()
  })

  it("copies the link", async () => {
    mockCreate.mockResolvedValue({ code: "A", url: "https://share.test/v/A#k=K" })
    open()
    fireEvent.click(screen.getByRole("button", { name: "Create link" }))
    await screen.findByText("Your share link is ready")
    fireEvent.click(screen.getByRole("button", { name: "Copy" }))
    await waitFor(() =>
      expect(navigator.clipboard.writeText as jest.Mock).toHaveBeenCalledWith(
        "https://share.test/v/A#k=K"
      )
    )
  })

  it("revokes the created link", async () => {
    mockCreate.mockResolvedValue({ code: "Z", url: "https://share.test/v/Z#k=K" })
    mockRevoke.mockResolvedValue(undefined)
    open()
    fireEvent.click(screen.getByRole("button", { name: "Create link" }))
    await screen.findByText("Your share link is ready")
    fireEvent.click(screen.getByRole("button", { name: "Revoke" }))
    await waitFor(() => expect(mockRevoke).toHaveBeenCalledWith("Z"))
    expect(await screen.findByText("Link revoked")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Copy" })).toBeNull()
    expect(screen.queryByDisplayValue("https://share.test/v/Z#k=K")).toBeNull()
  })

  it("rejects fractional, empty and out-of-range view counts before creating", async () => {
    const user = userEvent.setup()
    open()
    await user.click(screen.getAllByRole("combobox")[1])
    await user.click(screen.getByRole("option", { name: "Limit views" }))
    const count = screen.getByRole("spinbutton", { name: "Max views" })
    const create = screen.getByRole("button", { name: "Create link" })
    for (const value of ["0.5", "1.5", "2147483648", "", "0"]) {
      fireEvent.change(count, { target: { value } })
      expect(count).toHaveAttribute("aria-invalid", "true")
      expect(create).toBeDisabled()
    }
    fireEvent.change(count, { target: { value: "1" } })
    expect(create).toBeEnabled()
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it("publishes personally by default and uses exactly the chosen organization when selected", async () => {
    const endpoint = {
      baseUrl: "https://same.test",
      uploadSecret: "",
      organization: { orgId: "acme", request: jest.fn() },
    }
    mockOrganization.mockResolvedValue(endpoint)
    mockCreate.mockResolvedValue({ code: "X", url: "https://same.test/share/view?c=X#k=K" })
    open()
    const choice = await screen.findByRole("checkbox", { name: /acme/ })
    expect(choice).not.toBeChecked()
    fireEvent.click(choice)
    fireEvent.click(screen.getByRole("button", { name: "Create link" }))
    await screen.findByText("Your share link is ready")
    expect(mockCreate.mock.calls[0][1]).toBe(endpoint)
  })

  it("prioritizes unresolved withdrawal on a file change and only offers recovery", async () => {
    mockCreate.mockRejectedValueOnce(
      new ShareFilesUploadError(false, new ShareFileChangedError("a.txt"), "DRAFT")
    )
    mockRevoke.mockResolvedValueOnce(undefined)
    open()
    fireEvent.click(screen.getByRole("button", { name: "Create link" }))
    expect(await screen.findByText(/withdrawal could not be confirmed.*a.txt/i)).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Create link" })).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Retry withdrawal" }))
    await screen.findByText("Link revoked")
    expect(mockRevoke).toHaveBeenCalledWith("DRAFT")
  })

  it("shows the unconfigured state and fires onConfigure", async () => {
    mockCreate.mockRejectedValue(new ShareNotConfiguredError())
    const onConfigure = jest.fn()
    open({ onConfigure })
    fireEvent.click(screen.getByRole("button", { name: "Create link" }))
    expect(await screen.findByText("Share service not set up")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Open settings" }))
    expect(onConfigure).toHaveBeenCalled()
  })

  it("shows a generic error when creation fails", async () => {
    mockCreate.mockRejectedValue(new Error("boom"))
    open()
    fireEvent.click(screen.getByRole("button", { name: "Create link" }))
    expect(await screen.findByText("Could not create the share link.")).toBeInTheDocument()
  })

  it.each([new SharePayloadTooLargeError(11, 10), new ShareRequestError(413, "too large")])(
    "explains how to recover from an oversized multi-image share",
    async (error) => {
      mockCreate.mockRejectedValue(error)
      open()
      fireEvent.click(screen.getByRole("button", { name: "Create link" }))
      expect(
        await screen.findByText("This share is too large. Remove some images or export it locally.")
      ).toBeInTheDocument()
    }
  )

  it("previews the payload locally without creating a link", async () => {
    open()
    fireEvent.click(screen.getByRole("button", { name: "Preview" }))
    // chat-html renders into the sandboxed iframe titled "Shared conversation".
    expect(await screen.findByTitle("Shared conversation")).toBeInTheDocument()
    expect(mockCreate).not.toHaveBeenCalled()
    // Closing the preview returns to the lifecycle form.
    fireEvent.click(screen.getByRole("button", { name: "Close preview" }))
    expect(screen.getByText("Expires")).toBeInTheDocument()
  })

  it("reuses the previewed payload and attachment manifest on create without rebuilding", async () => {
    const firstPayload: SharePayload = {
      kind: "chat-html",
      mime: "text/html",
      data: "<p>previewed version</p>",
      encoding: "utf8",
      title: "Version 1",
    }
    const secondPayload: SharePayload = {
      kind: "chat-html",
      mime: "text/html",
      data: "<p>newer unpreviewed message</p>",
      encoding: "utf8",
      title: "Version 2",
    }
    const attachment = {
      path: "/attachments/diagram.png",
      name: "diagram.png",
      mime: "image/png",
      open: jest.fn().mockResolvedValue({ size: 2048, read: jest.fn() }),
    }
    const revalidate = jest.fn().mockResolvedValue(undefined)
    const dynamicBuild = jest
      .fn()
      .mockResolvedValueOnce({ payload: firstPayload, attachments: [attachment], revalidate })
      .mockResolvedValueOnce({ payload: secondPayload, attachments: [] })
    mockCreate.mockResolvedValue({ code: "P1", url: "https://share.test/v/P1#k=K" })

    open({ buildPayload: dynamicBuild, sourceKey: "s1:v1" })
    fireEvent.click(screen.getByRole("button", { name: "Preview" }))
    expect(await screen.findByTitle("Shared conversation")).toBeInTheDocument()
    // Attachment manifest is visible in the preview before publishing.
    expect(screen.getByText("diagram.png")).toBeInTheDocument()

    // Clicking Create publishes the exact previewed build, not a fresh buildPayload() call.
    fireEvent.click(screen.getByRole("button", { name: "Create link" }))
    await screen.findByText("Your share link is ready")
    expect(dynamicBuild).toHaveBeenCalledTimes(1)
    expect(revalidate).toHaveBeenCalledTimes(1)
    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: firstPayload,
        files: [attachment],
      }),
      undefined
    )
  })

  it("invalidates an open preview when sourceKey changes so stale content cannot be published", async () => {
    const firstPayload: SharePayload = {
      kind: "chat-html",
      mime: "text/html",
      data: "<p>set A</p>",
      encoding: "utf8",
      title: "Set A",
    }
    const secondPayload: SharePayload = {
      kind: "chat-html",
      mime: "text/html",
      data: "<p>set B</p>",
      encoding: "utf8",
      title: "Set B",
    }
    const buildA = jest.fn().mockResolvedValue(firstPayload)
    const buildB = jest.fn().mockResolvedValue(secondPayload)
    mockCreate.mockResolvedValue({ code: "P2", url: "https://share.test/v/P2#k=K" })

    const { rerender } = open({ buildPayload: buildA, sourceKey: "set-a" })
    fireEvent.click(screen.getByRole("button", { name: "Preview" }))
    expect(await screen.findByTitle("Shared conversation")).toBeInTheDocument()

    // Source selection changes while preview is open: preview closes and resets.
    rerender(
      <ShareLinkDialog buildPayload={buildB} sourceKey="set-b" open onOpenChange={() => {}} />
    )
    await waitFor(() => expect(screen.queryByTitle("Shared conversation")).not.toBeInTheDocument())
    expect(screen.getByText("Expires")).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "Create link" }))
    await screen.findByText("Your share link is ready")
    expect(buildB).toHaveBeenCalledTimes(1)
    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({ payload: secondPayload }),
      undefined
    )
  })

  it("surfaces create failure immediately while viewing the preview and revoke failure on created view", async () => {
    mockCreate.mockRejectedValueOnce(new Error("boom"))
    open()
    fireEvent.click(screen.getByRole("button", { name: "Preview" }))
    expect(await screen.findByTitle("Shared conversation")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Create link" }))
    expect(await screen.findByText("Could not create the share link.")).toBeInTheDocument()

    mockCreate.mockResolvedValueOnce({ code: "R1", url: "https://share.test/v/R1#k=K" })
    mockRevoke.mockRejectedValueOnce(new Error("revoke-failed"))
    fireEvent.click(screen.getByRole("button", { name: "Create link" }))
    await screen.findByText("Your share link is ready")
    fireEvent.click(screen.getByRole("button", { name: "Revoke" }))
    expect(
      await screen.findByText("Revocation could not be confirmed. Check the status or retry.")
    ).toBeInTheDocument()
  })

  it("does not deadlock previewing when sourceKey changes mid-preview and resets on controlled close", async () => {
    let resolveSlow!: (v: SharePayload) => void
    const slowBuild = jest.fn(
      () =>
        new Promise<SharePayload>((resolve) => {
          resolveSlow = resolve
        })
    )
    const fastBuild = jest.fn(async () => ({ ...PAYLOAD, title: "Fresh" }))
    mockCreate.mockResolvedValue({ code: "OK", url: "https://share.test/v/OK#k=K" })

    const { rerender } = open({ buildPayload: slowBuild, sourceKey: "k1" })
    fireEvent.click(screen.getByRole("button", { name: "Preview" }))
    expect(screen.getByRole("button", { name: "Create link" })).toBeDisabled()

    // Change sourceKey while slowBuild is still pending.
    rerender(
      <ShareLinkDialog buildPayload={fastBuild} sourceKey="k2" open onOpenChange={() => {}} />
    )
    resolveSlow(PAYLOAD)

    // Previewing unlocks and Create becomes enabled again (no deadlock).
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Create link" })).not.toBeDisabled()
    )
    expect(screen.queryByTitle("Shared conversation")).not.toBeInTheDocument()

    // Preview under k2, close via controlled open={false}, reopen, and confirm reset.
    fireEvent.click(screen.getByRole("button", { name: "Preview" }))
    expect(await screen.findByTitle("Shared conversation")).toBeInTheDocument()
    rerender(
      <ShareLinkDialog
        buildPayload={fastBuild}
        sourceKey="k2"
        open={false}
        onOpenChange={() => {}}
      />
    )
    rerender(
      <ShareLinkDialog buildPayload={fastBuild} sourceKey="k2" open onOpenChange={() => {}} />
    )
    expect(screen.queryByTitle("Shared conversation")).not.toBeInTheDocument()
    expect(screen.getByText("Expires")).toBeInTheDocument()
  })

  it("switches to burn mode and passes burnAfterRead", async () => {
    mockCreate.mockResolvedValue({ code: "B", url: "https://share.test/v/B#k=K" })
    open()
    // Open the "View limit" select and choose burn-after-reading.
    fireEvent.click(screen.getByText("Unlimited"))
    fireEvent.click(await screen.findByText("Burn after reading"))
    fireEvent.click(screen.getByRole("button", { name: "Create link" }))
    await waitFor(() =>
      expect(mockCreate).toHaveBeenCalledWith(
        expect.objectContaining({ burnAfterRead: true }),
        undefined
      )
    )
  })

  describe("files (ADR-0222)", () => {
    const SESSION = { id: "s1" }
    const file = (path: string, sensitive = false) => ({
      path: path as FileSpacePath,
      name: path.slice(path.lastIndexOf("/") + 1),
      mime: "text/plain",
      size: 1024,
      sensitive,
      open: jest.fn(),
    })
    const selectionOf = (files: ReturnType<typeof file>[], extra = {}) => ({
      ...NO_SELECTION,
      loaded: null,
      expanded: { files, skippedSensitive: 0, truncated: false, issues: [], ...extra },
    })
    const BUNDLE: SharePayload = {
      kind: "file-bundle",
      mime: "application/json",
      data: "",
      encoding: "utf8",
    }

    it("carries the chosen files and records the source conversation", async () => {
      mockSelection.mockReturnValue(selectionOf([file("/workspace/a.txt")]))
      mockCreate.mockResolvedValue({ code: "F", url: "https://share.test/v/F#k=K" })
      open({
        buildPayload: () => BUNDLE,
        files: {
          session: SESSION,
          initialSelection: ["/workspace/a.txt" as FileSpacePath],
          required: true,
        },
      })
      expect(screen.getByText("1 file · 1.0 KB")).toBeInTheDocument()
      expect(screen.queryByRole("button", { name: "Preview" })).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole("button", { name: "Create link" }))
      await screen.findByText("Your share link is ready")
      expect(mockSelection).toHaveBeenCalledWith("s1", ["/workspace/a.txt"])
      expect(mockAuthorize).toHaveBeenCalledWith(SESSION)
      const [input] = mockCreate.mock.calls[0]
      expect(input).toMatchObject({ payload: BUNDLE, sessionId: "s1" })
      expect(input.files.map((f: { path: string }) => f.path)).toEqual(["/workspace/a.txt"])
      expect(screen.getByText("Carries 1 file.")).toBeInTheDocument()
    })

    it("needs at least one file for a file bundle", () => {
      open({ buildPayload: () => BUNDLE, files: { session: SESSION, required: true } })
      expect(screen.getByRole("button", { name: "Create link" })).toBeDisabled()
    })

    it("holds a credential-like file back until it is ticked by path", async () => {
      mockSelection.mockReturnValue(selectionOf([file("/workspace/.env", true)]))
      open({ files: { session: SESSION, initialSelection: ["/workspace" as FileSpacePath] } })
      expect(screen.getByText("These look like credentials")).toBeInTheDocument()
      expect(screen.getByText("0 files · 0 B")).toBeInTheDocument()
      fireEvent.click(screen.getByRole("checkbox", { name: "Include /workspace/.env" }))
      expect(screen.getByText("1 file · 1.0 KB")).toBeInTheDocument()
    })

    it("reports what a folder left out and why a path contributed nothing", () => {
      mockSelection.mockReturnValue(
        selectionOf([file("/workspace/a.txt")], {
          skippedSensitive: 2,
          issues: [{ path: "/roots/x", reason: "offline" }],
        })
      )
      open({ files: { session: SESSION, initialSelection: ["/workspace" as FileSpacePath] } })
      expect(
        screen.getByText(/2 files that look like credentials were left out/)
      ).toBeInTheDocument()
      expect(screen.getByText("/roots/x is on a host that is offline.")).toBeInTheDocument()
    })

    it("does not publish a folder whose list stops early, or one that could not be read", () => {
      mockSelection.mockReturnValue(
        selectionOf([file("/workspace/a.txt")], {
          truncated: true,
          issues: [{ path: "/workspace", reason: "too-deep" }],
        })
      )
      const initialSelection = ["/workspace" as FileSpacePath]
      open({ files: { session: SESSION, initialSelection } })
      expect(
        screen.getByText(/\/workspace has folders nested too deeply to list in full/)
      ).toBeInTheDocument()
      expect(screen.getByRole("button", { name: "Create link" })).toBeDisabled()

      cleanup()
      mockSelection.mockReturnValue({ ...NO_SELECTION, expanded: null, failed: true })
      open({ files: { session: SESSION, initialSelection } })
      expect(screen.getByText(/The chosen folders could not be read/)).toBeInTheDocument()
      expect(screen.getByRole("button", { name: "Create link" })).toBeDisabled()
    })

    it("offers only the lifetimes the policy allows once files are carried", async () => {
      const user = userEvent.setup()
      mockSelection.mockReturnValue(selectionOf([file("/workspace/a.txt")]))
      mockPolicy.mockResolvedValue({
        policy: { ...DEFAULT_FILE_SHARING_POLICY, maxSnapshotTtlSeconds: 86_400 },
        local: DEFAULT_FILE_SHARING_POLICY,
      })
      open({ files: { session: SESSION, initialSelection: ["/workspace/a.txt" as FileSpacePath] } })
      expect(
        await screen.findByText("Lifetimes are limited by your file-sharing policy.")
      ).toBeInTheDocument()
      await user.click(screen.getAllByRole("combobox")[0])
      expect(screen.queryByRole("option", { name: "In 7 days" })).not.toBeInTheDocument()
      expect(screen.getByRole("option", { name: "In 24 hours" })).toBeInTheDocument()
    })

    it("refuses when the policy forbids publishing files", async () => {
      mockSelection.mockReturnValue(selectionOf([file("/workspace/a.txt")]))
      mockPolicy.mockResolvedValue({
        policy: { ...DEFAULT_FILE_SHARING_POLICY, allowPublicSnapshots: false },
        local: DEFAULT_FILE_SHARING_POLICY,
      })
      open({ files: { session: SESSION, initialSelection: ["/workspace/a.txt" as FileSpacePath] } })
      expect(
        await screen.findByText(
          "Your file-sharing policy does not allow publishing files as links."
        )
      ).toBeInTheDocument()
      expect(screen.getByRole("button", { name: "Create link" })).toBeDisabled()
    })

    describe("cancelling an upload", () => {
      // Report progress, then fail as `createShareLink` does once aborted:
      // with the outcome of withdrawing the half-made link.
      const hangUntilAborted = (revoked: boolean) =>
        mockCreate.mockImplementation(
          (input: {
            signal: AbortSignal
            onProgress: (progress: Record<string, unknown>) => void
          }) => {
            input.onProgress({
              phase: "uploading",
              fileIndex: 0,
              fileCount: 1,
              path: "/workspace/a.txt",
              done: 0,
              total: 1024,
            })
            return new Promise((_, reject) =>
              input.signal.addEventListener("abort", () =>
                reject(new ShareFilesUploadError(revoked, new Error("aborted"), "abortedCode1"))
              )
            )
          }
        )

      it("says nothing stays published once the link is withdrawn", async () => {
        mockSelection.mockReturnValue(selectionOf([file("/workspace/a.txt")]))
        hangUntilAborted(true)
        open({
          files: { session: SESSION, initialSelection: ["/workspace/a.txt" as FileSpacePath] },
        })
        fireEvent.click(screen.getByRole("button", { name: "Create link" }))
        expect(await screen.findByText("Encrypting and uploading file 1 of 1…")).toBeInTheDocument()
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
        expect(
          await screen.findByText("Sharing was cancelled. Nothing stays published.")
        ).toBeInTheDocument()
      })

      it("reports uncertainty when withdrawing the cancelled upload failed", async () => {
        mockSelection.mockReturnValue(selectionOf([file("/workspace/a.txt")]))
        hangUntilAborted(false)
        open({
          files: { session: SESSION, initialSelection: ["/workspace/a.txt" as FileSpacePath] },
        })
        fireEvent.click(screen.getByRole("button", { name: "Create link" }))
        fireEvent.click(await screen.findByRole("button", { name: "Cancel" }))
        expect(
          await screen.findByText("Withdrawal could not be confirmed. Retry here or in My shares.")
        ).toBeInTheDocument()
      })
    })

    it("loads the policy when opened from its own trigger, not only when controlled", async () => {
      const user = userEvent.setup()
      mockSelection.mockReturnValue(selectionOf([file("/workspace/a.txt")]))
      mockPolicy.mockResolvedValue({
        policy: { ...DEFAULT_FILE_SHARING_POLICY, allowPublicSnapshots: false },
        local: DEFAULT_FILE_SHARING_POLICY,
      })
      render(
        <ShareLinkDialog
          buildPayload={buildPayload}
          files={{ session: SESSION, initialSelection: ["/workspace/a.txt" as FileSpacePath] }}
          trigger={<button type="button">Share it</button>}
        />
      )
      expect(mockPolicy).not.toHaveBeenCalled()
      await user.click(screen.getByRole("button", { name: "Share it" }))
      expect(
        await screen.findByText(
          "Your file-sharing policy does not allow publishing files as links."
        )
      ).toBeInTheDocument()
      expect(mockPolicy).toHaveBeenCalledTimes(1)
    })

    it("explains a refusal from the shared conversation's organization", async () => {
      const { SharedSessionAccessError } = jest.requireActual(
        "@/lib/collab/shared-session-access"
      ) as typeof import("@/lib/collab/shared-session-access")
      mockSelection.mockReturnValue(selectionOf([file("/workspace/a.txt")]))
      mockAuthorize.mockRejectedValue(new SharedSessionAccessError("forbidden"))
      open({ files: { session: SESSION, initialSelection: ["/workspace/a.txt" as FileSpacePath] } })
      fireEvent.click(screen.getByRole("button", { name: "Create link" }))
      expect(await screen.findByText(/your role or your organization’s policy/)).toBeInTheDocument()
      expect(mockCreate).not.toHaveBeenCalled()
    })

    it("says when a file changed under the upload or the link could not be withdrawn", async () => {
      mockSelection.mockReturnValue(selectionOf([file("/workspace/a.txt")]))
      mockCreate.mockRejectedValueOnce(
        new ShareFilesUploadError(
          true,
          new ShareFileChangedError("/workspace/a.txt"),
          "abortedCode1"
        )
      )
      open({ files: { session: SESSION, initialSelection: ["/workspace/a.txt" as FileSpacePath] } })
      fireEvent.click(screen.getByRole("button", { name: "Create link" }))
      expect(await screen.findByText(/changed while it was being shared/)).toBeInTheDocument()

      // Found while hashing: there is no upload to speak of (S02).
      mockCreate.mockRejectedValueOnce(new ShareFileChangedError("/workspace/a.txt"))
      fireEvent.click(screen.getByRole("button", { name: "Create link" }))
      expect(await screen.findByText(/a\.txt changed.*Nothing was uploaded/)).toBeInTheDocument()

      mockCreate.mockRejectedValueOnce(
        new ShareFilesUploadError(false, new Error("network"), "abortedCode1")
      )
      fireEvent.click(screen.getByRole("button", { name: "Create link" }))
      expect(await screen.findByText(/Retry here or in My shares/)).toBeInTheDocument()
    })

    it("hands a transcript's own attachments to the share", async () => {
      const attachment = {
        path: "/attachments/big.png",
        name: "big.png",
        mime: "image/png",
        open: jest.fn(),
      }
      mockCreate.mockResolvedValue({ code: "A", url: "https://share.test/v/A#k=K" })
      open({ buildPayload: async () => ({ payload: PAYLOAD, attachments: [attachment] }) })
      fireEvent.click(screen.getByRole("button", { name: "Create link" }))
      await screen.findByText("Your share link is ready")
      expect(mockCreate.mock.calls[0][0].files).toEqual([attachment])
      expect(mockPolicy).toHaveBeenCalled()
    })
  })

  describe("picked files (ADR-0223)", () => {
    const file = (path: string, sensitive = false) => ({
      path: path as FileSpacePath,
      name: path.slice(path.lastIndexOf("/") + 1),
      mime: "text/plain",
      size: 1024,
      sensitive,
      open: jest.fn(),
    })
    const BUNDLE: SharePayload = {
      kind: "file-bundle",
      mime: "application/json",
      data: "",
      encoding: "utf8",
      title: "2 files",
    }

    it("shares exactly the picked files, without a conversation, and reports what it carried", async () => {
      const onCreated = jest.fn()
      const picked = [file("/files/a.md"), file("/files/.env", true)]
      mockCreate.mockResolvedValue({ code: "P", url: "https://share.test/v/P#k=K" })
      open({ buildPayload: () => BUNDLE, picked: { files: picked }, onCreated })
      expect(screen.getByTestId("share-picked-files")).toBeInTheDocument()
      expect(screen.queryByRole("button", { name: "Preview" })).not.toBeInTheDocument()
      expect(screen.getByText("1 file · 1.0 KB")).toBeInTheDocument()
      fireEvent.click(screen.getByRole("button", { name: "Create link" }))
      await screen.findByText("Your share link is ready")

      expect(mockSelection).toHaveBeenCalledWith(null, [])
      expect(mockAuthorize).not.toHaveBeenCalled()
      expect(mockPolicy).toHaveBeenCalled()
      const [input] = mockCreate.mock.calls[0]
      expect(input).toMatchObject({ payload: BUNDLE })
      expect(input.sessionId).toBeUndefined()
      expect(input.files.map((f: { path: string }) => f.path)).toEqual(["/files/a.md"])
      expect(onCreated).toHaveBeenCalledWith({ code: "P", url: "https://share.test/v/P#k=K" }, [
        picked[0],
      ])
    })

    it("waits for the picked files and needs at least one", () => {
      const { rerender } = open({ buildPayload: () => BUNDLE, picked: { files: undefined } })
      expect(screen.getByRole("button", { name: "Create link" })).toBeDisabled()
      rerender(
        <ShareLinkDialog
          buildPayload={() => BUNDLE}
          open
          onOpenChange={() => {}}
          picked={{ files: [], unavailable: ["Gone"] }}
        />
      )
      expect(screen.getByRole("button", { name: "Create link" })).toBeDisabled()
    })

    it("limits the lifetime by policy and surfaces a refusal raised while building", async () => {
      const user = userEvent.setup()
      mockPolicy.mockResolvedValue({
        policy: { ...DEFAULT_FILE_SHARING_POLICY, maxSnapshotTtlSeconds: 86_400 },
        local: DEFAULT_FILE_SHARING_POLICY,
      })
      const { FileShareRefusedError } = jest.requireActual("@/lib/filespace/share-files")
      open({
        buildPayload: async () => {
          throw new FileShareRefusedError("shared-session-forbidden")
        },
        picked: { files: [file("/files/a.md")] },
      })
      expect(
        await screen.findByText("Lifetimes are limited by your file-sharing policy.")
      ).toBeInTheDocument()
      await user.click(screen.getAllByRole("combobox")[0])
      expect(screen.queryByRole("option", { name: "In 7 days" })).not.toBeInTheDocument()
      await user.keyboard("{Escape}")
      fireEvent.click(screen.getByRole("button", { name: "Create link" }))
      expect(
        await screen.findByText(/You can’t share files from this shared conversation/)
      ).toBeInTheDocument()
      expect(mockCreate).not.toHaveBeenCalled()
    })
  })

  it("shows unavailable media count on the created screen when publishing directly without preview (S03)", async () => {
    mockCreate.mockResolvedValue({ code: "DIR1", url: "https://share.test/share/view?c=DIR1#k=K" })
    open({
      buildPayload: () => ({ payload: PAYLOAD, attachments: [], unavailableMedia: 2 }),
    })
    fireEvent.click(screen.getByRole("button", { name: "Create link" }))
    await screen.findByText("Your share link is ready")
    expect(
      screen.getByText(/2 images are no longer stored on this device and are shared by name only/)
    ).toBeInTheDocument()
  })

  it("surfaces ShareLocalRecordError withdrawal status and offers a default settings link when unconfigured (S05)", async () => {
    mockCreate.mockRejectedValueOnce(new ShareLocalRecordError(true, "X1", new Error("db")))
    open()
    fireEvent.click(screen.getByRole("button", { name: "Create link" }))
    expect(
      await screen.findByText(/Could not save this link on this device, so the link was withdrawn/)
    ).toBeInTheDocument()

    mockCreate.mockRejectedValueOnce(new ShareNotConfiguredError())
    fireEvent.click(screen.getByRole("button", { name: "Create link" }))
    const cta = await screen.findByRole("link", { name: "Open settings" })
    expect(cta).toHaveAttribute("href", "/settings?section=data&dataTab=backup")
  })

  it("reuses the confirmed preview snapshot when retrying Create after a transient failure (S01)", async () => {
    let version = 0
    const dynamicBuild = jest.fn(() => {
      version += 1
      return { ...PAYLOAD, data: `<p>snapshot-${version}</p>` }
    })
    mockCreate
      .mockRejectedValueOnce(new Error("transient network error"))
      .mockResolvedValueOnce({ code: "RETRY1", url: "https://share.test/share/view?c=RETRY1#k=K" })

    open({ buildPayload: dynamicBuild, sourceKey: "stable-key" })
    fireEvent.click(screen.getByRole("button", { name: "Preview" }))
    await screen.findByText("Preview")
    expect(dynamicBuild).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole("button", { name: "Create link" }))
    await screen.findByText("Could not create the share link.")

    // Retry from the still-open preview must NOT rebuild snapshot-2.
    fireEvent.click(screen.getByRole("button", { name: "Create link" }))
    await screen.findByText("Your share link is ready")
    expect(dynamicBuild).toHaveBeenCalledTimes(1)
    expect(mockCreate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({ data: "<p>snapshot-1</p>" }),
      }),
      undefined
    )
  })

  it("keeps the management action without exposing an unconfirmed URL (S05,S11)", async () => {
    mockCreate.mockRejectedValueOnce(new ShareLocalRecordError(false, "ORPHAN", new Error("db")))
    open()
    fireEvent.click(screen.getByRole("button", { name: "Create link" }))
    expect(
      await screen.findByText(/Could not confirm publication or withdrawal/)
    ).toBeInTheDocument()
    expect(screen.queryByDisplayValue(/ORPHAN/)).toBeNull()
    expect(screen.getByRole("button", { name: "Retry withdrawal" })).toBeEnabled()
    expect(screen.queryByRole("button", { name: "Create link" })).toBeNull()
  })
})

it("requires confirmation of a shorter service lifetime before resubmitting (S20)", async () => {
  const { ShareDeploymentError } = await import("@/lib/share/capabilities")
  mockCreate.mockRejectedValueOnce(new ShareDeploymentError("ttl", 1800)).mockResolvedValueOnce({
    code: "short",
    url: "https://share.test/share/view?c=short#k=key",
    expiresAt: Date.now() + 1800000,
  })
  open()
  fireEvent.click(screen.getByRole("button", { name: "Create link" }))
  expect(await screen.findByText(/Choose a shorter lifetime/)).toBeInTheDocument()
  expect(screen.getAllByRole("combobox")[0]).toHaveTextContent("1,800 seconds")
  expect(mockCreate).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole("button", { name: "Create link" }))
  await screen.findByText("Your share link is ready")
  expect(mockCreate).toHaveBeenLastCalledWith(
    expect.objectContaining({ ttlSeconds: 1800 }),
    undefined
  )
})
