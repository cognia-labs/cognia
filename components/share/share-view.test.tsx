/** @jest-environment jsdom */
import React from "react"
import { render, screen, fireEvent, waitFor } from "@testing-library/react"
import { PUBLIC_SHARE_VIEW_SOURCE, ShareView, type ShareViewSource } from "./share-view"
import { loadShare, decryptEnvelope, openShare } from "@/lib/share/load"
import type { SharePayload } from "@/lib/share/types"
import { WEBSITE_URL } from "@/lib/constants/external-urls"
import { loadMessages, preloadMessages } from "@/i18n/messages"

const mockDefaultShareBaseUrl = jest.fn(() => "https://share.default")
jest.mock("@/lib/share/default-endpoint", () => ({
  defaultShareBaseUrl: () => mockDefaultShareBaseUrl(),
}))

// The public page's payload mounts under a full-catalog gate. The translations
// themselves come from the global next-intl mock (jest.setup.ts).
jest.mock("@/i18n/messages", () => ({
  startupMessages: { en: {}, "zh-CN": {} },
  loadMessages: jest.fn(),
  preloadMessages: jest.fn(),
}))
jest.mock("next/navigation", () => ({
  usePathname: () => "/share/view",
  useSearchParams: () => new URLSearchParams(window.location.search),
}))

jest.mock("@/lib/share/load", () => ({
  loadShare: jest.fn(),
  decryptEnvelope: jest.fn(),
  openShare: jest.fn(),
}))

jest.mock("@/components/share/payload-view", () => ({
  PayloadView: ({
    payload,
    canImport,
    files,
  }: {
    payload: SharePayload
    canImport?: boolean
    files?: { code: string; readTicket?: string }
  }) => (
    <div
      data-testid="payload"
      data-title={payload.title}
      data-can-import={String(canImport)}
      data-files={files ? `${files.code}:${files.readTicket}` : ""}
    >
      {payload.kind}
    </div>
  ),
}))

const mockLoadShare = loadShare as jest.MockedFunction<typeof loadShare>
const mockOpen = openShare as jest.MockedFunction<typeof openShare>
const mockDecrypt = decryptEnvelope as jest.MockedFunction<typeof decryptEnvelope>

const PAYLOAD: SharePayload = {
  kind: "chat-md",
  mime: "text/markdown",
  data: "# x",
  encoding: "utf8",
}

function appSource(canImport: boolean | Error = false): ShareViewSource {
  return {
    mode: "app",
    readBaseUrl: jest.fn(async () => "https://x"),
    resolveCanImport: jest.fn(async () => {
      if (canImport instanceof Error) throw canImport
      return canImport
    }),
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(loadMessages).mockResolvedValue({} as never)
  mockDefaultShareBaseUrl.mockReturnValue("https://share.default")
  window.history.replaceState(null, "", "/share/view")
})

describe("ShareView", () => {
  it("defaults to the public endpoint and permissions when the server page supplies no source", async () => {
    window.history.replaceState(null, "", "/share/view?c=code#k=key")
    mockLoadShare.mockResolvedValue({
      status: "ready",
      payload: { ...PAYLOAD, kind: "chat-template", title: "Public template" },
    })
    const previous = document.title
    const { unmount } = render(<ShareView />)
    expect(await screen.findByTestId("payload")).toHaveAttribute("data-can-import", "false")
    expect(screen.getByTestId("share-view-root")).toHaveAttribute("data-share-view-mode", "public")
    expect(mockLoadShare).toHaveBeenCalledWith(
      "https://share.default",
      "?c=code",
      "#k=key",
      expect.any(Function),
      expect.any(AbortSignal)
    )
    expect(document.title).toBe("Public template · cognia")
    unmount()
    expect(document.title).toBe(previous)
  })

  it.each(["chat-text", "chat-json", "chat-md"] as const)(
    "gives a public %s a reading surface after decryption",
    async (kind) => {
      mockLoadShare.mockResolvedValue({
        status: "ready",
        payload: { ...PAYLOAD, kind, title: "Signal log" },
      })
      render(<ShareView source={PUBLIC_SHARE_VIEW_SOURCE} />)
      const reader = await screen.findByRole("region", { name: "Signal log" })
      const body =
        kind === "chat-md" ? await screen.findByTestId("payload") : await screen.findByText("# x")
      expect(reader).toContainElement(body)
      expect(reader).toHaveTextContent("End-to-end encrypted")
      expect(screen.getByRole("heading", { name: "Signal log" })).toBeVisible()
      expect(body).not.toHaveAttribute("data-title")
      expect(screen.getAllByRole("heading", { name: "Signal log" })).toHaveLength(1)
      expect(mockLoadShare).toHaveBeenCalledTimes(1)
    }
  )

  it("uses a localized fallback only for the public reader", async () => {
    mockLoadShare.mockResolvedValue({ status: "ready", payload: PAYLOAD })
    const { unmount } = render(<ShareView source={PUBLIC_SHARE_VIEW_SOURCE} />)
    expect(await screen.findByRole("heading", { name: "Shared conversation" })).toBeInTheDocument()
    unmount()
    mockLoadShare.mockResolvedValue({
      status: "ready",
      payload: { ...PAYLOAD, title: "Import preview" },
    })
    render(<ShareView source={appSource()} />)
    expect(await screen.findByTestId("payload")).toHaveAttribute("data-title", "Import preview")
    expect(screen.queryByRole("region")).toBeNull()
  })

  it("keeps embedded content outside the reading surface", async () => {
    mockLoadShare.mockResolvedValue({
      status: "ready",
      payload: { ...PAYLOAD, kind: "chat-html", title: "Signal log" },
    })
    render(<ShareView source={PUBLIC_SHARE_VIEW_SOURCE} />)
    await screen.findByTestId("payload")
    expect(screen.queryByRole("region", { name: "Signal log" })).toBeNull()
  })

  it("renders the payload once loaded, from the source's endpoint", async () => {
    mockLoadShare.mockResolvedValue({ status: "ready", payload: PAYLOAD })
    const source = appSource()
    render(<ShareView source={source} />)
    await waitFor(() => expect(screen.getByTestId("payload")).toHaveTextContent("chat-md"))
    expect(mockLoadShare).toHaveBeenCalledWith(
      "https://x",
      expect.any(String),
      expect.any(String),
      expect.any(Function),
      expect.any(AbortSignal)
    )
    expect(screen.getByTestId("share-view-root")).toHaveAttribute("data-share-view-mode", "app")
  })

  it("fills the column it is placed in rather than shrinking to its content", async () => {
    mockLoadShare.mockResolvedValue({ status: "ready", payload: PAYLOAD })
    render(<ShareView source={appSource()} />)
    await waitFor(() => expect(screen.getByTestId("payload")).toBeInTheDocument())
    expect(screen.getByTestId("share-view-root")).toHaveClass("w-full", "min-w-0")
  })

  it("shows the unavailable state", async () => {
    mockLoadShare.mockResolvedValue({ status: "unavailable" })
    render(<ShareView source={appSource()} />)
    await waitFor(() =>
      expect(screen.getByText("This link is no longer available")).toBeInTheDocument()
    )
    expect(screen.getByRole("banner")).toBeInTheDocument()
    expect(screen.getByRole("main")).toBeInTheDocument()
    expect(screen.getByRole("contentinfo")).toBeInTheDocument()
  })

  it("maps an error reason to a translated message", async () => {
    mockLoadShare.mockResolvedValue({ status: "error", reason: "invalid-key" })
    render(<ShareView source={appSource()} />)
    await waitFor(() =>
      expect(screen.getByText("This link is invalid or its key is wrong.")).toBeInTheDocument()
    )
  })

  it("reports a network error when the source cannot name an endpoint", async () => {
    const source = appSource()
    jest.mocked(source.readBaseUrl).mockRejectedValue(new Error("no settings"))
    render(<ShareView source={source} />)
    await waitFor(() => expect(mockLoadShare).not.toHaveBeenCalled())
    expect(await screen.findByRole("heading", { level: 1 })).toBeInTheDocument()
  })

  it("hands the payload view the file access the envelope read produced", async () => {
    const files = {
      baseUrl: "https://x",
      code: "c1",
      readTicket: "t1",
      material: new Uint8Array(32),
    }
    mockLoadShare.mockResolvedValue({ status: "ready", payload: PAYLOAD, files })
    render(<ShareView source={appSource()} />)
    await waitFor(() =>
      expect(screen.getByTestId("payload")).toHaveAttribute("data-files", "c1:t1")
    )
  })

  it("keeps the read ticket through a passphrase retry", async () => {
    const envelope = { v: 1 } as never
    const read = { baseUrl: "https://x", code: "c1", readTicket: "t1" }
    mockLoadShare.mockResolvedValue({ status: "passphrase", envelope, key: "k", wrong: true, read })
    mockDecrypt.mockResolvedValue({ status: "ready", payload: PAYLOAD })
    render(<ShareView source={appSource()} />)
    await waitFor(() => expect(screen.getByText("Passphrase required")).toBeInTheDocument())
    expect(screen.getByLabelText("Passphrase")).toHaveAttribute("aria-invalid", "true")
    fireEvent.change(screen.getByLabelText("Passphrase"), { target: { value: "pw" } })
    fireEvent.click(screen.getByText("Unlock"))
    await waitFor(() => expect(screen.getByTestId("payload")).toBeInTheDocument())
    expect(mockDecrypt).toHaveBeenCalledWith(envelope, "k", "pw", read)
  })

  it("prompts for a passphrase and decrypts on submit", async () => {
    const envelope = { v: 1 } as never
    mockLoadShare.mockResolvedValue({ status: "passphrase", envelope, key: "k" })
    mockDecrypt.mockResolvedValue({ status: "ready", payload: PAYLOAD })

    render(<ShareView source={appSource()} />)
    await waitFor(() => expect(screen.getByText("Passphrase required")).toBeInTheDocument())

    expect(screen.getByLabelText("Passphrase")).toHaveClass(
      "bg-[var(--control-bg,var(--control-fill))]",
      "focus-visible:border-(--control-edge-focus)"
    )
    expect(screen.getByRole("button", { name: "Unlock" })).toHaveClass("focus-visible:ring-4")

    fireEvent.change(screen.getByLabelText("Passphrase"), { target: { value: "hunter2" } })
    fireEvent.click(screen.getByText("Unlock"))

    await waitFor(() => expect(screen.getByTestId("payload")).toBeInTheDocument())
    expect(mockDecrypt).toHaveBeenCalledWith(envelope, "k", "hunter2", undefined)
  })

  describe("the app copy (/share/import)", () => {
    it("renders the payload in the app's own messages, with no second catalog", async () => {
      mockLoadShare.mockResolvedValue({ status: "ready", payload: PAYLOAD })
      render(<ShareView source={appSource()} />)
      await waitFor(() => expect(screen.getByTestId("payload")).toBeInTheDocument())
      expect(preloadMessages).not.toHaveBeenCalled()
      expect(loadMessages).not.toHaveBeenCalled()
    })

    it("links the brand and the call to action to the app home, and offers no app to open", async () => {
      mockLoadShare.mockResolvedValue({ status: "unavailable" })
      render(<ShareView source={appSource()} />)
      await waitFor(() => expect(mockLoadShare).toHaveBeenCalled())
      expect(screen.getByRole("link", { name: /make your own/i })).toHaveAttribute("href", "/")
      const links = screen.getAllByRole("link")
      expect(links).toHaveLength(2)
      for (const link of links) expect(link).toHaveAttribute("href", "/")
      expect(screen.queryByTestId("share-open-in-app")).toBeNull()
    })

    it("passes the in-app verdict down to the payload view", async () => {
      mockLoadShare.mockResolvedValue({ status: "ready", payload: PAYLOAD })
      render(<ShareView source={appSource(true)} />)
      await waitFor(() =>
        expect(screen.getByTestId("payload")).toHaveAttribute("data-can-import", "true")
      )
    })

    it("defaults to no import, and stays there when the verdict cannot be resolved", async () => {
      mockLoadShare.mockResolvedValue({ status: "ready", payload: PAYLOAD })
      render(<ShareView source={appSource(new Error("no settings"))} />)
      await waitFor(() => expect(screen.getByTestId("payload")).toBeInTheDocument())
      expect(screen.getByTestId("payload")).toHaveAttribute("data-can-import", "false")
    })
  })

  // ADR-0037, "The anonymous visitor": the public page reads without an
  // account, so it has no settings row, keyring or library, and reading the
  // first two would open a database in the visitor's browser.
  describe("the public page (/share/view)", () => {
    it("reads from the build-time endpoint and offers no import", async () => {
      mockLoadShare.mockResolvedValue({ status: "ready", payload: PAYLOAD })
      render(<ShareView source={PUBLIC_SHARE_VIEW_SOURCE} />)
      await waitFor(() => expect(screen.getByTestId("payload")).toHaveTextContent("chat-md"))
      expect(mockLoadShare).toHaveBeenCalledTimes(1)
      expect(mockLoadShare).toHaveBeenCalledWith(
        "https://share.default",
        expect.any(String),
        expect.any(String),
        expect.any(Function),
        expect.any(AbortSignal)
      )
      expect(screen.getByTestId("payload")).toHaveAttribute("data-can-import", "false")
      expect(screen.getByTestId("share-view-root")).toHaveAttribute(
        "data-share-view-mode",
        "public"
      )
    })

    it("on the public share host, links to the product site and offers no app", async () => {
      // There `/` redirects back to the viewer (public/_worker.js), so a link
      // to it reloaded this very page and prefetched the app's home payload.
      mockDefaultShareBaseUrl.mockReturnValue(window.location.origin)
      mockLoadShare.mockResolvedValue({ status: "unavailable" })
      render(<ShareView source={PUBLIC_SHARE_VIEW_SOURCE} />)
      await waitFor(() => expect(mockLoadShare).toHaveBeenCalled())
      expect(screen.getByRole("link", { name: /make your own/i })).toHaveAttribute(
        "href",
        WEBSITE_URL
      )
      const links = screen.getAllByRole("link")
      expect(links).toHaveLength(2)
      for (const link of links) expect(link).toHaveAttribute("href", WEBSITE_URL)
      expect(screen.queryByTestId("share-open-in-app")).toBeNull()
    })

    it("where the app serves the origin, opens the same link in the app copy", async () => {
      // The build-time share endpoint is another origin: this page is the app's
      // deployment, so an account here can import what the link carries.
      window.history.replaceState(null, "", "/share/view?c=code-1#k=key-1")
      mockLoadShare.mockResolvedValue({ status: "ready", payload: PAYLOAD })
      render(<ShareView source={PUBLIC_SHARE_VIEW_SOURCE} />)
      const open = await screen.findByRole("link", { name: "Open in Cognia" })
      expect(open).toHaveAttribute("href", "/share/import?c=code-1&source=public#k=key-1")
      expect(screen.getByRole("link", { name: /make your own/i })).toHaveAttribute("href", "/")
      // The public page itself still offers nothing to import.
      await waitFor(() =>
        expect(screen.getByTestId("payload")).toHaveAttribute("data-can-import", "false")
      )
    })

    // The page renders from the `share` scope alone (i18n/route-messages.ts):
    // a gone, broken or locked link costs no full catalog. A payload reads the
    // chat, A2UI, workflow and template namespaces, so it waits for every one.
    const VALID_SHARE_KEY = "A".repeat(43)

    it("mounts a ready payload only once the full catalog has arrived", async () => {
      window.history.replaceState(null, "", `/share/view?c=code-1#k=${VALID_SHARE_KEY}`)
      let deliver: (messages: never) => void = () => {}
      jest.mocked(loadMessages).mockReturnValue(new Promise((resolve) => (deliver = resolve)))
      mockLoadShare.mockResolvedValue({ status: "ready", payload: PAYLOAD })
      render(<ShareView source={PUBLIC_SHARE_VIEW_SOURCE} />)
      expect(preloadMessages).not.toHaveBeenCalled()
      await waitFor(() => expect(loadMessages).toHaveBeenCalledWith("en"))
      expect(screen.queryByTestId("payload")).toBeNull()
      expect(screen.getByText("Decrypting…")).toBeInTheDocument()
      deliver({} as never)
      await waitFor(() => expect(screen.getByTestId("payload")).toBeInTheDocument())
    })

    it("loads no full catalog for a link that is gone", async () => {
      window.history.replaceState(null, "", `/share/view?c=code-1#k=${VALID_SHARE_KEY}`)
      mockLoadShare.mockResolvedValue({ status: "unavailable" })
      render(<ShareView source={PUBLIC_SHARE_VIEW_SOURCE} />)
      await waitFor(() =>
        expect(screen.getByText("This link is no longer available")).toBeInTheDocument()
      )
      expect(loadMessages).not.toHaveBeenCalled()
      expect(preloadMessages).not.toHaveBeenCalled()
    })

    it("keeps the disclosure path for plain text with digital twin provenance", async () => {
      window.history.replaceState(null, "", `/share/view?c=code-1#k=${VALID_SHARE_KEY}`)
      mockLoadShare.mockResolvedValue({
        status: "ready",
        payload: {
          ...PAYLOAD,
          kind: "chat-text",
          provenance: [{ source: "digital-twin", sourceId: "twin", disclosure: "ai-generated" }],
        },
      })
      render(<ShareView source={PUBLIC_SHARE_VIEW_SOURCE} />)
      expect(await screen.findByTestId("payload")).toHaveTextContent("chat-text")
      expect(loadMessages).not.toHaveBeenCalled()
      expect(preloadMessages).not.toHaveBeenCalled()
    })

    it.each([
      ["bare URL", "/share/view", "not-a-link", "This is not a valid share link."],
      [
        "malformed key",
        "/share/view?c=code-1#k=not-a-valid-key",
        "invalid-key",
        "This link is invalid or its key is wrong.",
      ],
    ] as const)(
      "does not preload the full catalog on %s",
      async (_label, url, reason, expectedText) => {
        window.history.replaceState(null, "", url)
        mockLoadShare.mockResolvedValue({ status: "error", reason })
        render(<ShareView source={PUBLIC_SHARE_VIEW_SOURCE} />)
        await waitFor(() => expect(screen.getByText(expectedText)).toBeInTheDocument())
        expect(preloadMessages).not.toHaveBeenCalled()
        expect(loadMessages).not.toHaveBeenCalled()
      }
    )

    it("prerenders product-site links rather than / during SSR", async () => {
      const { renderToStaticMarkup } = await import("react-dom/server")
      const html = renderToStaticMarkup(<ShareView source={PUBLIC_SHARE_VIEW_SOURCE} />)
      expect(html).toContain(`href="${WEBSITE_URL}"`)
      expect(html).toContain('src="/apple-icon.png"')
      expect(html).toContain('role="status"')
      expect(html).toContain('data-share-state="loading"')
      expect(html).not.toContain('href="/"')
    })

    it("keeps the passphrase round-trip", async () => {
      const envelope = { v: 1 } as never
      mockLoadShare.mockResolvedValue({ status: "passphrase", envelope, key: "k" })
      mockDecrypt.mockResolvedValue({ status: "ready", payload: PAYLOAD })
      render(<ShareView source={PUBLIC_SHARE_VIEW_SOURCE} />)
      await waitFor(() => expect(screen.getByText("Passphrase required")).toBeInTheDocument())
      expect(screen.getByTestId("share-view-root")).toHaveAttribute(
        "data-share-state",
        "passphrase"
      )
      expect(screen.getByLabelText("Passphrase")).toHaveFocus()
      fireEvent.change(screen.getByLabelText("Passphrase"), { target: { value: "hunter2" } })
      fireEvent.click(screen.getByText("Unlock"))
      await waitFor(() => expect(screen.getByTestId("payload")).toBeInTheDocument())
      expect(mockDecrypt).toHaveBeenCalledWith(envelope, "k", "hunter2", undefined)
      expect(screen.getByTestId("share-view-root")).toHaveAttribute("data-share-state", "ready")
      expect(screen.queryByRole("status")).toBeNull()
    })
  })

  it("does not load the payload renderer with the page", () => {
    // Chat Markdown, A2UI and workflow renderers stay out of the public page's
    // initial scripts: the unavailable, passphrase and confirm states never
    // need them, and only a decrypted payload can select a renderer.
    let payloadLoaded = false
    jest.isolateModules(() => {
      jest.doMock("@/components/share/payload-view", () => {
        payloadLoaded = true
        return { PayloadView: () => null }
      })
      jest.requireActual("./share-view")
    })
    // doMock outlives isolateModules; restore the stub the other tests use.
    jest.doMock("@/components/share/payload-view", () => ({
      PayloadView: ({ payload }: { payload: SharePayload }) => (
        <div data-testid="payload">{payload.kind}</div>
      ),
    }))
    expect(payloadLoaded).toBe(false)
  })
})

describe("non-consuming gates", () => {
  it("waits for passphrase submission before fetching a protected single-view share", async () => {
    const request = { baseUrl: "https://x", code: "burn", key: "key" }
    mockLoadShare.mockResolvedValue({ status: "passphrase-pending", request, burnAfterRead: true })
    mockOpen.mockResolvedValue({ status: "ready", payload: PAYLOAD })
    render(
      <React.StrictMode>
        <ShareView source={PUBLIC_SHARE_VIEW_SOURCE} />
      </React.StrictMode>
    )
    await screen.findByRole("heading", { name: "Passphrase required" })
    expect(mockOpen).not.toHaveBeenCalled()
    expect(mockLoadShare).toHaveBeenCalledTimes(1)
    fireEvent.change(screen.getByLabelText("Passphrase"), { target: { value: "secret" } })
    fireEvent.click(screen.getByRole("button", { name: "Unlock" }))
    await waitFor(() => expect(mockOpen).toHaveBeenCalledWith(request, "secret"))
    expect(mockOpen).toHaveBeenCalledTimes(1)
  })

  it.each([PUBLIC_SHARE_VIEW_SOURCE, appSource()])(
    "opens a $mode limited-view share only on explicit confirmation",
    async (source) => {
      const request = { baseUrl: "https://x", code: "burn", key: "key" }
      mockLoadShare.mockResolvedValue({ status: "confirm", request })
      mockOpen.mockResolvedValue({ status: "ready", payload: PAYLOAD })
      render(<ShareView source={source} />)
      await screen.findByRole("button", { name: "Open share" })
      expect(screen.getByTestId("share-view-root")).toHaveAttribute("data-share-state", "confirm")
      expect(mockOpen).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole("button", { name: "Open share" }))
      await waitFor(() => expect(mockOpen).toHaveBeenCalledWith(request))
      expect(mockOpen).toHaveBeenCalledTimes(1)
      await screen.findByTestId("payload")
      expect(screen.getByTestId("share-view-root")).toHaveAttribute("data-share-state", "ready")
      expect(screen.queryByRole("button", { name: "Open share" })).toBeNull()
    }
  )
})

describe("reader navigation and claim boundaries", () => {
  const route = "/share/view?c=first"
  const key = "#k=" + "A".repeat(43)
  const secondKey = "#k=" + "B".repeat(43)
  const request = { baseUrl: "https://share.default", code: "first", key: "A".repeat(43) }

  it("reopens after a corrected fragment and clears the previous content on history traversal", async () => {
    window.history.replaceState(null, "", route)
    mockLoadShare
      .mockResolvedValueOnce({ status: "error", reason: "not-a-link" })
      .mockResolvedValueOnce({ status: "ready", payload: { ...PAYLOAD, title: "Fixed link" } })
      .mockResolvedValueOnce({ status: "error", reason: "not-a-link" })
    render(
      <React.StrictMode>
        <ShareView source={PUBLIC_SHARE_VIEW_SOURCE} />
      </React.StrictMode>
    )
    await screen.findByRole("heading", { name: "Can’t open this share" })
    window.history.pushState(null, "", route + key)
    fireEvent(window, new HashChangeEvent("hashchange"))
    expect(await screen.findByRole("heading", { name: "Fixed link" })).toBeVisible()
    expect(await screen.findByRole("link", { name: "Open in Cognia" })).toHaveAttribute(
      "href",
      "/share/import?c=first&source=public" + key
    )
    window.history.replaceState(null, "", route)
    fireEvent(window, new PopStateEvent("popstate"))
    await screen.findByRole("heading", { name: "Can’t open this share" })
    expect(screen.queryByText("Fixed link")).not.toBeInTheDocument()
    expect(document.title).not.toContain("Fixed link")
    expect(mockLoadShare).toHaveBeenCalledTimes(3)
  })

  it("keeps the newest link when the previous request completes later", async () => {
    let release!: (state: Awaited<ReturnType<typeof loadShare>>) => void
    window.history.replaceState(null, "", route + key)
    mockLoadShare
      .mockReturnValueOnce(
        new Promise((resolve) => {
          release = resolve
        })
      )
      .mockResolvedValueOnce({ status: "ready", payload: { ...PAYLOAD, title: "Second" } })
    render(<ShareView source={PUBLIC_SHARE_VIEW_SOURCE} />)
    await waitFor(() => expect(mockLoadShare).toHaveBeenCalledTimes(1))
    window.history.pushState(null, "", "/share/view?c=second" + secondKey)
    fireEvent(window, new PopStateEvent("popstate"))
    await screen.findByRole("heading", { name: "Second" })
    await React.act(async () =>
      release({ status: "ready", payload: { ...PAYLOAD, title: "First" } })
    )
    expect(screen.getByRole("heading", { name: "Second" })).toBeVisible()
    expect(screen.queryByText("First")).not.toBeInTheDocument()
    expect(screen.getByRole("link", { name: "Open in Cognia" })).toHaveAttribute(
      "href",
      "/share/import?c=second&source=public" + secondKey
    )
  })

  it("follows consecutive app links on the same mounted route without a stale passphrase response", async () => {
    const source = appSource()
    window.history.replaceState(null, "", "/share/import?c=first&source=app-link" + key)
    let finish!: (state: Awaited<ReturnType<typeof openShare>>) => void
    mockLoadShare
      .mockResolvedValueOnce({ status: "passphrase-pending", request, burnAfterRead: false })
      .mockResolvedValueOnce({ status: "unavailable" })
    mockOpen.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve
      })
    )
    const tree = render(<ShareView source={source} />)
    fireEvent.change(await screen.findByLabelText("Passphrase"), { target: { value: "secret" } })
    fireEvent.click(screen.getByRole("button", { name: "Unlock" }))
    window.history.pushState(null, "", "/share/import?c=second&source=app-link" + secondKey)
    tree.rerender(<ShareView source={source} />)
    await screen.findByRole("heading", { name: "This link is no longer available" })
    await React.act(async () => finish({ status: "ready", payload: PAYLOAD }))
    expect(screen.getByRole("heading", { name: "This link is no longer available" })).toBeVisible()
    expect(mockLoadShare.mock.calls[1]?.slice(0, 3)).toEqual([
      "https://x",
      "?c=second&source=app-link",
      secondKey,
    ])
  })

  it.each([
    [true, 1, /uses the link’s single view/i],
    [false, 1, /uses the link’s single view/i],
    [false, 2, /uses one of this link’s 2 views/i],
  ] as const)(
    "warns before protected burn=%s maxViews=%s, and hides handoff on submission",
    async (burnAfterRead, maxViews, warning) => {
      window.history.replaceState(null, "", route + key)
      mockLoadShare.mockResolvedValueOnce({
        status: "passphrase-pending",
        request,
        burnAfterRead,
        maxViews,
      })
      mockOpen.mockResolvedValueOnce({
        status: "passphrase",
        envelope: { v: 1 } as never,
        key: request.key,
        wrong: true,
      })
      mockDecrypt.mockResolvedValueOnce({ status: "ready", payload: PAYLOAD })
      render(<ShareView source={PUBLIC_SHARE_VIEW_SOURCE} />)
      expect(await screen.findByText(warning)).toBeVisible()
      expect(screen.getByRole("link", { name: "Open in Cognia" })).toBeVisible()
      expect(mockOpen).not.toHaveBeenCalled()
      fireEvent.change(screen.getByLabelText("Passphrase"), { target: { value: "wrong" } })
      fireEvent.click(screen.getByRole("button", { name: "Unlock" }))
      await screen.findByText(/didn’t work/)
      expect(screen.queryByRole("link", { name: "Open in Cognia" })).not.toBeInTheDocument()
      fireEvent.change(screen.getByLabelText("Passphrase"), { target: { value: "secret" } })
      fireEvent.click(screen.getByRole("button", { name: "Unlock" }))
      await screen.findByRole("heading", { name: "Shared conversation" })
      expect(screen.queryByRole("link", { name: "Open in Cognia" })).not.toBeInTheDocument()
      expect(mockOpen).toHaveBeenCalledTimes(1)
      expect(mockDecrypt).toHaveBeenCalledTimes(1)
    }
  )

  it("offers app import before confirming a counted link and drops the offer after reading", async () => {
    window.history.replaceState(null, "", route + key)
    mockLoadShare.mockResolvedValueOnce({ status: "confirm", request })
    mockOpen.mockResolvedValueOnce({ status: "ready", payload: PAYLOAD })
    render(<ShareView source={PUBLIC_SHARE_VIEW_SOURCE} />)
    expect(await screen.findByRole("link", { name: "Open in Cognia" })).toBeVisible()
    fireEvent.click(screen.getByRole("button", { name: "Open share" }))
    await screen.findByRole("heading", { name: "Shared conversation" })
    expect(screen.queryByRole("link", { name: "Open in Cognia" })).not.toBeInTheDocument()
  })

  it("recovers with the same receipt without repeating metadata", async () => {
    mockLoadShare.mockResolvedValueOnce({
      status: "error",
      reason: "network",
      retry: request,
      retryUntil: Date.now() + 60_000,
    })
    mockOpen.mockResolvedValueOnce({ status: "ready", payload: PAYLOAD })
    render(<ShareView source={PUBLIC_SHARE_VIEW_SOURCE} />)
    fireEvent.click(await screen.findByRole("button", { name: "Recover this view" }))
    await screen.findByRole("heading", { name: "Shared conversation" })
    expect(mockOpen).toHaveBeenCalledWith(request)
    expect(mockLoadShare).toHaveBeenCalledTimes(1)
  })

  it.each(["chat-text", "chat-json"] as const)(
    "renders %s without waiting for the rich renderer on a simple share",
    async (kind) => {
      mockLoadShare.mockResolvedValueOnce({
        status: "ready",
        payload: { ...PAYLOAD, kind, data: "A light payload" },
      })
      render(<ShareView source={PUBLIC_SHARE_VIEW_SOURCE} />)
      expect(await screen.findByText("A light payload")).toBeVisible()
      expect(screen.queryByTestId("payload")).toBeNull()
      expect(loadMessages).not.toHaveBeenCalled()
    }
  )
})
