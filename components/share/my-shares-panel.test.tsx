import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { render, screen, fireEvent, waitFor } from "@testing-library/react"
import { MySharesPanel } from "./my-shares-panel"
import { recordSharedLink, markSharedLinkRevoked } from "@/lib/db/shared-links"
import { getDb } from "@/lib/db/schema"

// revokeShareLink (client) hits the network + flips the Dexie row. Here we stub
// the network half and keep the real Dexie mark so useLiveQuery refreshes. The
// full client behaviour is covered in lib/share/client.test.ts.
const revokeShareLink = jest.fn((code: string) => markSharedLinkRevoked(code))
const getShareStats = jest.fn()
jest.mock("@/lib/share/client", () => ({
  ShareOwnerSyncError: class ShareOwnerSyncError extends Error {
    constructor(readonly remote: string) {
      super(remote)
    }
  },
  revokeShareLink: (code: string) => revokeShareLink(code),
  getShareStats: (code: string) => getShareStats(code),
}))

const openExternal = jest.fn()
jest.mock("@/lib/tauri/opener", () => ({
  openExternal: (...a: unknown[]) => openExternal(...a),
}))

const loadOptions = jest.fn()
const extendShareLink = jest.fn()
jest.mock("@/lib/share/renew", () => ({
  loadShareRenewalOptions: (...a: unknown[]) => loadOptions(...a),
  extendShareLink: (...a: unknown[]) => extendShareLink(...a),
}))

const toastError = jest.fn()
const toastSuccess = jest.fn()
jest.mock("sonner", () => ({
  toast: {
    success: (...a: unknown[]) => toastSuccess(...a),
    error: (...a: unknown[]) => toastError(...a),
  },
}))

const restoreDb = setupDbTestFixture()
beforeEach(async () => {
  await restoreDb()
  await getDb().sharedLinks.clear()
  jest.clearAllMocks()
  loadOptions.mockResolvedValue([{ ttlSeconds: 604800, expiresAt: 1_900_000_000_000 }])
  Object.assign(navigator, { clipboard: { writeText: jest.fn().mockResolvedValue(undefined) } })
  // Cold Dexie open walks every schema version and can exceed 5s.
}, 30_000)

async function seed(overrides: Partial<Parameters<typeof recordSharedLink>[0]> = {}) {
  await recordSharedLink({
    code: "AbC",
    kind: "chat-html",
    title: "My chat",
    url: "https://share.test/v/AbC#k=K",
    createdAt: 1_700_000_000_000,
    burnAfterRead: false,
    hasPassphrase: false,
    ...overrides,
  })
}

describe("MySharesPanel", () => {
  it("renders the empty state when there are no links", async () => {
    render(<MySharesPanel />)
    expect(await screen.findByText("You haven’t created any share links yet.")).toBeInTheDocument()
  })

  it("lists links with badges", async () => {
    await seed({ burnAfterRead: true, hasPassphrase: true })
    render(<MySharesPanel />)
    expect(await screen.findByText("My chat")).toBeInTheDocument()
    expect(screen.getByText("Burn after read")).toBeInTheDocument()
    expect(screen.getByText("Passphrase")).toBeInTheDocument()
  })

  it("copies a link", async () => {
    await seed()
    render(<MySharesPanel />)
    await screen.findByText("My chat")
    fireEvent.click(screen.getByRole("button", { name: "Copy" }))
    await waitFor(() =>
      expect(navigator.clipboard.writeText as jest.Mock).toHaveBeenCalledWith(
        "https://share.test/v/AbC#k=K"
      )
    )
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Copy" }).querySelector('[data-state="copied"]')
      ).toBeInTheDocument()
    )
  })

  it("keeps copied feedback isolated to the successful row", async () => {
    await seed()
    await seed({ code: "DeF", title: "Other chat", url: "https://share.test/v/DeF#k=K" })
    render(<MySharesPanel />)
    await screen.findByText("Other chat")
    const copyButtons = screen.getAllByRole("button", { name: "Copy" })

    fireEvent.click(copyButtons[0])
    await waitFor(() =>
      expect(copyButtons[0].querySelector('[data-state="copied"]')).toBeInTheDocument()
    )
    expect(copyButtons[1].querySelector('[data-state="copied"]')).toBeNull()
  })

  it("does not show copied feedback when the clipboard write fails", async () => {
    ;(navigator.clipboard.writeText as jest.Mock).mockRejectedValueOnce(new Error("denied"))
    await seed()
    render(<MySharesPanel />)
    await screen.findByText("My chat")
    const copyButton = screen.getByRole("button", { name: "Copy" })

    fireEvent.click(copyButton)
    await waitFor(() => expect(navigator.clipboard.writeText as jest.Mock).toHaveBeenCalled())
    expect(copyButton.querySelector('[data-state="copied"]')).toBeNull()
  })

  it("fetches and shows the view count on demand", async () => {
    getShareStats.mockResolvedValueOnce({ viewCount: 1, revoked: false })
    getShareStats.mockResolvedValue({ viewCount: 7, revoked: false })
    await seed()
    render(<MySharesPanel />)
    await screen.findByText("My chat")
    fireEvent.click(screen.getByRole("button", { name: "Check views" }))
    await waitFor(() => expect(getShareStats).toHaveBeenCalledWith("AbC"))
    expect(await screen.findByText("1 view")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Check views" }))
    expect(await screen.findByText("7 views")).toBeInTheDocument()
    getShareStats.mockResolvedValueOnce({ viewCount: 8, revoked: false, state: "exhausted" })
    fireEvent.click(screen.getByRole("button", { name: "Check views" }))
    expect(await screen.findByText("8 views")).toBeInTheDocument()
    expect(screen.getByText(/View limit reached/)).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Open" })).toBeNull()
    expect(screen.queryByRole("button", { name: "Copy" })).toBeNull()
    expect(screen.getByRole("button", { name: "Revoke" })).toBeEnabled()
  })

  it("marks a link unavailable on an authoritative missing response", async () => {
    getShareStats.mockResolvedValue(null)
    await seed()
    render(<MySharesPanel />)
    await screen.findByText("My chat")
    fireEvent.click(screen.getByRole("button", { name: "Check views" }))
    expect(await screen.findByText("Unavailable on the server")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Copy" })).toBeNull()
    expect(screen.getByRole("button", { name: "Check views" })).toBeEnabled()
  })

  it("toasts an error when stats fetch throws", async () => {
    getShareStats.mockRejectedValueOnce(new Error("network"))
    await seed()
    render(<MySharesPanel />)
    await screen.findByText("My chat")
    fireEvent.click(screen.getByRole("button", { name: "Check views" }))
    await waitFor(() => expect(toastError).toHaveBeenCalled())
  })

  it("shows the expiry timestamp for an expiring link", async () => {
    await seed({ expiresAt: 1_800_000_000_000 })
    render(<MySharesPanel />)
    const name = await screen.findByText("My chat")
    const meta = name.closest("li")?.querySelector("p")
    // The expiry branch renders a date, not the "Never" fallback.
    expect(meta?.textContent).not.toContain("Never")
  })

  it("does not promise Never when a legacy row has no expiry timestamp", async () => {
    await seed()
    render(<MySharesPanel />)
    const name = await screen.findByText("My chat")
    expect(name.closest("li")).toHaveTextContent("Expiry unavailable")
    expect(name.closest("li")).not.toHaveTextContent("Never")
  })

  it("labels workflow result links", async () => {
    await seed({ title: undefined, kind: "workflow-result" })
    render(<MySharesPanel />)
    expect(await screen.findAllByText("Workflow result")).not.toHaveLength(0)
  })

  it("labels a titleless link by its kind", async () => {
    await seed({ title: undefined, kind: "usage-card" })
    render(<MySharesPanel />)
    // Both the name slot and the badge show the kind label.
    expect(await screen.findAllByText("Usage card")).not.toHaveLength(0)
  })

  it("revokes a link and the list drops it", async () => {
    await seed()
    render(<MySharesPanel />)
    await screen.findByText("My chat")
    fireEvent.click(screen.getByRole("button", { name: "Revoke" }))
    await waitFor(() => expect(revokeShareLink).toHaveBeenCalledWith("AbC"))
    await waitFor(() =>
      expect(screen.getByText("You haven’t created any share links yet.")).toBeInTheDocument()
    )
    expect(toastSuccess).toHaveBeenCalledWith("Link revoked.")
  })

  it("keeps the row when revoking fails", async () => {
    revokeShareLink.mockRejectedValueOnce(new Error("network"))
    await seed()
    render(<MySharesPanel />)
    await screen.findByText("My chat")
    fireEvent.click(screen.getByRole("button", { name: "Revoke" }))
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(
        "Revocation could not be confirmed. Check the status or retry."
      )
    )
    expect(toastSuccess).not.toHaveBeenCalled()
    expect(screen.getByText("My chat")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Revoke" })).toBeEnabled()
  })

  it("opens a link with its key", async () => {
    await seed()
    render(<MySharesPanel />)
    await screen.findByText("My chat")
    fireEvent.click(screen.getByRole("button", { name: "Open" }))
    await waitFor(() => expect(openExternal).toHaveBeenCalledWith("https://share.test/v/AbC#k=K"))
  })

  it("does not copy or open a link whose key cannot be read", async () => {
    await seed({ url: "https://share.test/v/AbC" })
    render(<MySharesPanel />)
    await screen.findByText("My chat")
    fireEvent.click(screen.getByRole("button", { name: "Open" }))
    fireEvent.click(screen.getByRole("button", { name: "Copy" }))
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(2))
    expect(toastError).toHaveBeenCalledWith("Couldn’t read this link’s key on this device.")
    expect(openExternal).not.toHaveBeenCalled()
    expect(navigator.clipboard.writeText as jest.Mock).not.toHaveBeenCalled()
  })

  it("says when opening fails", async () => {
    openExternal.mockRejectedValueOnce(new Error("no handler"))
    await seed()
    render(<MySharesPanel />)
    await screen.findByText("My chat")
    fireEvent.click(screen.getByRole("button", { name: "Open" }))
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Couldn’t open the link."))
  })

  it("shows a page of links and the rest on demand (P09)", async () => {
    await getDb().sharedLinks.bulkPut(
      Array.from({ length: 51 }, (_, i) => ({
        id: `sl_${i}`,
        code: `C${i}`,
        kind: "chat-html" as const,
        title: `Link ${i}`,
        url: `https://share.test/v/C${i}`,
        createdAt: 1_000 + i,
        burnAfterRead: false,
        hasPassphrase: false,
        revoked: false,
      }))
    )
    render(<MySharesPanel />)
    expect(await screen.findByText("Link 50")).toBeInTheDocument()
    expect(screen.queryByText("Link 0")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Show more" }))
    expect(await screen.findByText("Link 0")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull()
  })

  it("lets the owner choose the proposed expiry and reports the returned expiry", async () => {
    extendShareLink.mockResolvedValueOnce(1_900_000_000_000)
    await seed({ expiresAt: Date.now() + 60000 })
    render(<MySharesPanel />)
    await screen.findByText("My chat")
    fireEvent.click(screen.getByRole("button", { name: "Extend expiry" }))
    expect(extendShareLink).not.toHaveBeenCalled()
    fireEvent.click(await screen.findByRole("button", { name: /Extend until/ }))
    await waitFor(() =>
      expect(extendShareLink).toHaveBeenCalledWith(
        "AbC",
        { ttlSeconds: 7 * 24 * 60 * 60, expiresAt: 1_900_000_000_000 },
        undefined,
        undefined,
        expect.any(String)
      )
    )
    await waitFor(() =>
      expect(toastSuccess).toHaveBeenCalledWith(
        `Expiry updated: ${new Date(1_900_000_000_000).toLocaleString("en")}.`
      )
    )
  })

  it("omits renewal for a legacy link without expiry", async () => {
    await seed()
    render(<MySharesPanel />)
    await screen.findByText("My chat")
    expect(screen.queryByRole("button", { name: "Extend expiry" })).toBeNull()
    expect(extendShareLink).not.toHaveBeenCalled()
  })

  it("does not report success for a no-op or a service ceiling below the current expiry", async () => {
    loadOptions.mockResolvedValueOnce([])
    await seed({ expiresAt: Date.now() + 1800000 })
    render(<MySharesPanel />)
    fireEvent.click(await screen.findByRole("button", { name: "Extend expiry" }))
    expect(await screen.findByText(/No later expiry/)).toBeInTheDocument()
    expect(toastSuccess).not.toHaveBeenCalled()
    expect(extendShareLink).not.toHaveBeenCalled()
  })

  it("only offers management for drafts, exhausted and expired links, and resumes pending revocation", async () => {
    await seed({ publication: "draft", revokePending: true })
    await seed({ code: "other", title: "Old", expiresAt: 10 })
    render(<MySharesPanel />)
    expect(await screen.findByText(/Withdrawal pending/)).toBeInTheDocument()
    expect(screen.getByText("Expired locally")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Copy" })).toBeNull()
    expect(screen.queryByRole("button", { name: "Extend expiry" })).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Retry pending withdrawals" }))
    await waitFor(() => expect(revokeShareLink.mock.calls).toEqual([["AbC"]]))
    await waitFor(() => expect(screen.queryByText("My chat")).toBeNull())
  })

  it("toasts an error when extending fails", async () => {
    extendShareLink.mockRejectedValueOnce(new Error("network"))
    await seed({ expiresAt: Date.now() + 60000 })
    render(<MySharesPanel />)
    await screen.findByText("My chat")
    fireEvent.click(screen.getByRole("button", { name: "Extend expiry" }))
    expect(extendShareLink).not.toHaveBeenCalled()
    fireEvent.click(await screen.findByRole("button", { name: /Extend until/ }))
    await waitFor(() => expect(toastError).toHaveBeenCalled())
  })

  it("toasts an error when extending rejects with a non-Error value", async () => {
    extendShareLink.mockRejectedValueOnce("boom")
    await seed({ expiresAt: Date.now() + 60000 })
    render(<MySharesPanel />)
    await screen.findByText("My chat")
    fireEvent.click(screen.getByRole("button", { name: "Extend expiry" }))
    expect(extendShareLink).not.toHaveBeenCalled()
    fireEvent.click(await screen.findByRole("button", { name: /Extend until/ }))
    await waitFor(() => expect(toastError).toHaveBeenCalled())
  })

  it("shows the specific policy refusal reason when renewing a file link is denied (#8)", async () => {
    const { FileShareRefusedError } = await import("@/lib/filespace/share-files")
    extendShareLink.mockRejectedValueOnce(new FileShareRefusedError("public-snapshots-disabled"))
    await seed({ kind: "file-bundle", hasFiles: true, expiresAt: Date.now() + 60000 })
    render(<MySharesPanel />)
    await screen.findByText("My chat")
    fireEvent.click(screen.getByRole("button", { name: "Extend expiry" }))
    expect(extendShareLink).not.toHaveBeenCalled()
    fireEvent.click(await screen.findByRole("button", { name: /Extend until/ }))
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(
        "Your file-sharing policy does not allow publishing files as links."
      )
    )
  })

  it("shows the files a link carries and the conversation it came from", async () => {
    await getDb().sessions.put({ id: "s1", title: "Refactor" } as never)
    await seed({
      files: [
        { path: "/workspace/a.txt", size: 1024, sha256: "aa" },
        { path: "/workspace/b.txt", size: 1024, sha256: "bb" },
      ],
      sessionId: "s1",
    })
    await seed({
      code: "DeF",
      title: "Gone",
      url: "https://share.test/v/DeF#k=K",
      sessionId: "gone",
    })
    await seed({ code: "GhI", title: "Plain", url: "https://share.test/v/GhI#k=K" })
    render(<MySharesPanel />)
    expect(await screen.findByText("2 files · 2.0 KB")).toBeInTheDocument()
    expect(await screen.findByText("From Refactor")).toBeInTheDocument()
    expect(screen.getByText("From a deleted conversation")).toBeInTheDocument()
    expect(screen.getAllByText(/^From /)).toHaveLength(2)
  })

  it("shows source conversations for multi-conversation batch links via sessionIds (S04)", async () => {
    await getDb().sessions.put({ id: "b1", title: "Alpha" } as never)
    await getDb().sessions.put({ id: "b2", title: "Beta" } as never)
    await seed({
      code: "BATCH1",
      title: "2 shared conversations",
      url: "https://share.test/v/BATCH1#k=K",
      sessionIds: ["b1", "b2"],
    })
    render(<MySharesPanel />)
    expect(await screen.findByText("From Alpha, Beta")).toBeInTheDocument()
  })
})
