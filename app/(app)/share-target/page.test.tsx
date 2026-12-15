/**
 * @jest-environment jsdom
 */

import { render, screen, fireEvent, act, waitFor, within } from "@testing-library/react"

// ---- Module mocks ----

jest.mock("next-intl", () => ({
  // Tests below assert on resolved strings (e.g. "Share from example.com")
  // produced by next-intl interpolation. Keep the mock dumb (returns the
  // key path) but resolve a couple of known templates so the params test
  // can verify the hostname substitution path is reached.
  useTranslations: () => (key: string, params?: Record<string, unknown>) => {
    if (key === "derivedTitle.fromUrl" && params && typeof params.hostname === "string") {
      return `Share from ${params.hostname as string}`
    }
    return key
  },
}))

const routerBackMock = jest.fn()
const routerReplaceMock = jest.fn()
let mockParams = new URLSearchParams("")
jest.mock("next/navigation", () => ({
  useRouter: () => ({
    back: routerBackMock,
    replace: routerReplaceMock,
  }),
  useSearchParams: () => mockParams,
}))

let mockSessions: Array<{ id: string; title?: string | null }> = []
jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: () => mockSessions,
}))

const listSessionsMock = jest.fn(async () => mockSessions)
const createSessionMock = jest.fn(async (partial?: { title?: string }, _scope?: unknown) => ({
  id: "new-session-id",
  title: partial?.title ?? "New chat",
  createdAt: 0,
  updatedAt: 0,
  kind: "direct" as const,
}))
jest.mock("@/lib/db/sessions", () => ({
  listSessions: () => listSessionsMock(),
  createSession: (partial?: unknown, scope?: unknown) => createSessionMock(partial as never, scope),
}))

const commitMessageDeltaMock: jest.Mock = jest.fn(async () => undefined)
const stampSessionLastMessageMock: jest.Mock = jest.fn(async () => undefined)
jest.mock("@/lib/db/messages", () => ({
  commitMessageDelta: (...args: unknown[]) => commitMessageDeltaMock(...args),
  stampSessionLastMessage: (...args: unknown[]) => stampSessionLastMessageMock(...args),
}))
jest.mock("@/lib/db/schema", () => ({
  captureDatabaseScope: () => ({
    databaseName: "cognia-test",
    databaseEpoch: 1,
    isActive: () => mockScopeActive,
    assertActive: () => {
      if (!mockScopeActive) {
        const err = new Error("database scope changed")
        err.name = "DatabaseScopeChangedError"
        throw err
      }
    },
  }),
}))

let mockPlatform: "tauri" | "mobile" | "web" = "mobile"
let mockMobileRuntimeMode: "paired" | "standalone" | undefined = "paired"
let mockRuntimeTarget: { id?: string; kind: string } | null = { id: "host-a", kind: "companion" }
let mockHasWebTarget = false
jest.mock("@/hooks/use-platform", () => ({ usePlatform: () => mockPlatform }))
jest.mock("@/hooks/use-runtime-snapshot", () => ({
  useRuntimeSnapshot: () => ({ target: mockRuntimeTarget }),
}))
jest.mock("@/lib/platform/web-companion", () => ({
  ...jest.requireActual("@/lib/platform/web-companion"),
  hasWebCompanionTarget: () => mockHasWebTarget,
}))
const requestSessionMessagesReloadMock = jest.fn()
jest.mock("@/stores/chat", () => ({
  useChatStore: {
    getState: () => ({
      requestSessionMessagesReload: requestSessionMessagesReloadMock,
    }),
  },
}))
// The page reads the chosen mode through the runtime module's hook; nothing
// else on this page loads that module (or the settings store behind it).
jest.mock("@/lib/runtime/standalone-mode", () => ({
  useMobileRuntimeMode: () => mockMobileRuntimeMode,
}))

const setDraftMock: jest.Mock = jest.fn(async () => undefined)
const getDraftMock: jest.Mock = jest.fn(async () => null)
jest.mock("@/lib/db/chat-drafts", () => ({
  setDraft: (...args: unknown[]) => setDraftMock(...args),
  getDraft: (...args: unknown[]) => getDraftMock(...args),
}))

// The shell's copies of a share's files (F6).
const takeSharedFilesMock: jest.Mock = jest.fn()
const releaseSharedFilesMock: jest.Mock = jest.fn(async () => true)
const readSharedFileMock: jest.Mock = jest.fn()
jest.mock("@/lib/capacitor/share-intake", () => ({
  takeSharedFiles: (...args: unknown[]) => takeSharedFilesMock(...args),
  releaseSharedFiles: (...args: unknown[]) => releaseSharedFilesMock(...args),
  readSharedFile: (...args: unknown[]) => readSharedFileMock(...args),
}))

const enqueueMock: jest.Mock = jest.fn(async () => undefined)
const enqueueOnceMock: jest.Mock = jest.fn(async () => ({ alreadyQueued: false }))
// The page pins every action to the route active when it was tapped. Flip this
// to simulate an account/Host switch after the scope was captured.
let mockScopeActive = true
const mockScope = {
  accountId: "acct_a",
  targetId: "host-a",
  assertActive: () => {
    if (!mockScopeActive) throw new Error("outbound_queue_scope_changed")
  },
}
jest.mock("@/lib/db/mobile-outbound-queue", () => ({
  captureOutboundQueueScope: () => mockScope,
  enqueueInScope: (scope: typeof mockScope, arg: unknown) => {
    scope.assertActive()
    return enqueueMock(arg)
  },
  enqueueOnceInScope: (scope: typeof mockScope, arg: unknown) => {
    scope.assertActive()
    enqueueOnceMock(arg)
    return enqueueMock(arg)
  },
}))

const toastSuccessMock: jest.Mock = jest.fn()
const toastErrorMock: jest.Mock = jest.fn()
const toastWarningMock: jest.Mock = jest.fn()
jest.mock("sonner", () => ({
  toast: {
    success: (arg: unknown) => toastSuccessMock(arg),
    error: (arg: unknown) => toastErrorMock(arg),
    warning: (arg: unknown) => toastWarningMock(arg),
  },
}))

let mockKeyboard: { keyboardHeight: number; isVisible: boolean } = {
  keyboardHeight: 0,
  isVisible: false,
}
jest.mock("@/hooks/ui/use-keyboard-insets", () => ({
  useKeyboardInsets: () => mockKeyboard,
}))

import ShareTargetPage from "./page"

beforeEach(() => {
  routerBackMock.mockClear()
  routerReplaceMock.mockClear()
  enqueueMock.mockClear()
  enqueueOnceMock.mockClear()
  mockScopeActive = true
  localStorage.clear()
  createSessionMock.mockClear()
  setDraftMock.mockClear()
  commitMessageDeltaMock.mockClear()
  stampSessionLastMessageMock.mockClear()
  requestSessionMessagesReloadMock.mockClear()
  mockPlatform = "mobile"
  mockMobileRuntimeMode = "paired"
  mockRuntimeTarget = { id: "host-a", kind: "companion" }
  mockHasWebTarget = false
  getDraftMock.mockReset().mockResolvedValue(null)
  takeSharedFilesMock.mockReset()
  releaseSharedFilesMock.mockClear()
  readSharedFileMock.mockReset()
  toastSuccessMock.mockClear()
  toastErrorMock.mockClear()
  toastWarningMock.mockClear()
  mockSessions = []
  mockParams = new URLSearchParams("")
  mockKeyboard = { keyboardHeight: 0, isVisible: false }
})

function setParams(query: string) {
  mockParams = new URLSearchParams(query)
}

describe("ShareTargetPage", () => {
  it("renders the header and intro when params present", () => {
    setParams("text=hello")
    mockSessions = [{ id: "s1", title: "Alpha" }]
    render(<ShareTargetPage />)
    expect(screen.getByText("title")).toBeInTheDocument()
    expect(screen.getByText("intro")).toBeInTheDocument()
  })

  it("renders the preview Card with received text", () => {
    setParams("text=hello%20world")
    mockSessions = [{ id: "s1", title: "Alpha" }]
    render(<ShareTargetPage />)
    const preview = screen.getByTestId("share-target-preview")
    expect(within(preview).getByText("hello world")).toBeInTheDocument()
  })

  it("renders a safe anchor when url param is present", () => {
    setParams("url=https%3A%2F%2Fexample.com%2Fpath")
    mockSessions = [{ id: "s1", title: "Alpha" }]
    render(<ShareTargetPage />)
    const link = screen.getByRole("link", { name: /example\.com/i }) as HTMLAnchorElement
    expect(link.href).toBe("https://example.com/path")
    expect(link.getAttribute("rel")).toBe("noopener noreferrer")
  })

  it("filters sessions by the search input", () => {
    setParams("text=hello")
    mockSessions = [
      { id: "s1", title: "Alpha chat" },
      { id: "s2", title: "Beta talk" },
    ]
    render(<ShareTargetPage />)
    expect(screen.getByText("Alpha chat")).toBeInTheDocument()
    expect(screen.getByText("Beta talk")).toBeInTheDocument()

    fireEvent.change(screen.getByTestId("share-target-search"), {
      target: { value: "alp" },
    })
    expect(screen.getByText("Alpha chat")).toBeInTheDocument()
    expect(screen.queryByText("Beta talk")).not.toBeInTheDocument()
  })

  it("falls back to the session id when title is missing", () => {
    setParams("text=hello")
    mockSessions = [{ id: "s-no-title", title: null }]
    render(<ShareTargetPage />)
    expect(screen.getByText("s-no-title")).toBeInTheDocument()
  })

  it("enqueues a connector_send job and shows a toast on pick", async () => {
    setParams("text=hello&url=https%3A%2F%2Fa.example")
    mockSessions = [{ id: "s1", title: "Alpha" }]
    render(<ShareTargetPage />)

    await act(async () => {
      fireEvent.click(screen.getByTestId("share-target-pick-s1"))
    })

    expect(enqueueMock).toHaveBeenCalledTimes(1)
    const arg = (enqueueMock.mock.calls[0] as unknown[])[0] as {
      command: string
      payload: { sessionId: string; segments: Array<{ type: string; text: string }> }
      label: string
    }
    expect(arg.command).toBe("connector_send")
    expect(arg.payload.sessionId).toBe("s1")
    expect(arg.payload.segments[0]!.type).toBe("text")
    expect(arg.payload.segments[0]!.text).toBe("hello\nhttps://a.example")
    expect(arg.label).toBe("Share → Alpha")
    expect(toastSuccessMock).toHaveBeenCalledWith("queuedToast")
    expect(routerReplaceMock).toHaveBeenCalledWith("/")
  })

  it("uses the session id in the label when title is missing", async () => {
    setParams("text=hi")
    mockSessions = [{ id: "s-x", title: null }]
    render(<ShareTargetPage />)

    await act(async () => {
      fireEvent.click(screen.getByTestId("share-target-pick-s-x"))
    })

    const arg = (enqueueMock.mock.calls[0] as unknown[])[0] as { label: string }
    expect(arg.label).toBe("Share → s-x")
  })

  it("ignores a second click while the first enqueue is pending (busy guard)", async () => {
    setParams("text=hello")
    mockSessions = [{ id: "s1", title: "Alpha" }]
    // Make enqueue resolve only when we release it.
    let release: () => void = () => {}
    const blocker = new Promise<void>((resolve) => {
      release = resolve
    })
    enqueueMock.mockImplementationOnce(async () => {
      await blocker
    })
    render(<ShareTargetPage />)
    const btn = screen.getByTestId("share-target-pick-s1")
    await act(async () => {
      fireEvent.click(btn)
    })
    await act(async () => {
      fireEvent.click(btn)
    })
    expect(enqueueMock).toHaveBeenCalledTimes(1)
    await act(async () => {
      release()
      await Promise.resolve()
    })
  })

  it("renders the Empty block when no sessions are available", () => {
    setParams("text=hello")
    mockSessions = []
    render(<ShareTargetPage />)
    expect(screen.getByTestId("share-target-empty")).toBeInTheDocument()
    expect(screen.getByText("noConversations")).toBeInTheDocument()
    expect(screen.getByText("noConversationsDescription")).toBeInTheDocument()
  })

  it("auto-redirects to / when neither text nor url params are present", () => {
    jest.useFakeTimers()
    try {
      setParams("")
      mockSessions = []
      render(<ShareTargetPage />)
      expect(routerReplaceMock).not.toHaveBeenCalled()
      act(() => {
        jest.advanceTimersByTime(800)
      })
      expect(routerReplaceMock).toHaveBeenCalledWith("/")
    } finally {
      jest.useRealTimers()
    }
  })

  it("cancels the auto-redirect timer on unmount", () => {
    jest.useFakeTimers()
    try {
      setParams("")
      const { unmount } = render(<ShareTargetPage />)
      unmount()
      act(() => {
        jest.advanceTimersByTime(2000)
      })
      expect(routerReplaceMock).not.toHaveBeenCalled()
    } finally {
      jest.useRealTimers()
    }
  })

  it("invokes router.back when the back button is clicked", () => {
    setParams("text=hello")
    render(<ShareTargetPage />)
    fireEvent.click(screen.getByTestId("share-target-back"))
    expect(routerBackMock).toHaveBeenCalled()
  })

  it("applies the keyboard inset padding when the soft keyboard is open", () => {
    setParams("text=hello")
    mockKeyboard = { keyboardHeight: 240, isVisible: true }
    render(<ShareTargetPage />)
    const main = screen.getByTestId("share-target-page")
    expect(main.style.paddingBottom).toBe("256px")
  })

  it("uses an undefined padding when the keyboard is hidden", () => {
    setParams("text=hello")
    mockKeyboard = { keyboardHeight: 0, isVisible: false }
    render(<ShareTargetPage />)
    const main = screen.getByTestId("share-target-page")
    expect(main.style.paddingBottom).toBe("")
  })

  it("disables session buttons when body is empty (e.g., neither text nor url)", () => {
    // Body is empty when both text and url are absent, but the page would
    // auto-redirect — to verify the disabled branch deterministically we
    // freeze the redirect by using fake timers.
    jest.useFakeTimers()
    try {
      setParams("")
      mockSessions = [{ id: "s1", title: "Alpha" }]
      render(<ShareTargetPage />)
      const btn = screen.getByTestId("share-target-pick-s1") as HTMLButtonElement
      expect(btn.disabled).toBe(true)
    } finally {
      jest.useRealTimers()
    }
  })

  // ── New session / Inbox draft ──────────────────────────────────────────

  it("renders the new-session and inbox-draft target buttons", () => {
    setParams("text=hello")
    mockSessions = [{ id: "s1", title: "Alpha" }]
    render(<ShareTargetPage />)
    expect(screen.getByTestId("share-target-new-session")).toBeInTheDocument()
    expect(screen.getByTestId("share-target-inbox-draft")).toBeInTheDocument()
  })

  it("disables both quick-action buttons when there is no body", () => {
    setParams("")
    mockSessions = [{ id: "s1", title: "Alpha" }]
    render(<ShareTargetPage />)
    const newBtn = screen.getByTestId("share-target-new-session") as HTMLButtonElement
    const draftBtn = screen.getByTestId("share-target-inbox-draft") as HTMLButtonElement
    expect(newBtn.disabled).toBe(true)
    expect(draftBtn.disabled).toBe(true)
  })

  it("creates a new session and enqueues a send when 'New session' is picked", async () => {
    setParams("text=hello%20there&url=https%3A%2F%2Fa.example")
    mockSessions = [{ id: "s1", title: "Alpha" }]
    render(<ShareTargetPage />)
    await act(async () => {
      fireEvent.click(screen.getByTestId("share-target-new-session"))
    })
    expect(createSessionMock).toHaveBeenCalledTimes(1)
    expect(enqueueMock).toHaveBeenCalledTimes(1)
    const arg = (enqueueMock.mock.calls[0] as unknown[])[0] as {
      payload: { sessionId: string; segments: Array<{ text: string }> }
    }
    expect(arg.payload.sessionId).toBe("new-session-id")
    expect(arg.payload.segments[0]!.text).toBe("hello there\nhttps://a.example")
    expect(routerReplaceMock).toHaveBeenCalledWith("/?session=new-session-id")
  })

  it("derives a title from the first line of text", async () => {
    setParams("text=" + encodeURIComponent("First line\nSecond line continues here"))
    mockSessions = []
    render(<ShareTargetPage />)
    await act(async () => {
      fireEvent.click(screen.getByTestId("share-target-new-session"))
    })
    const arg = createSessionMock.mock.calls[0]?.[0] as { title: string }
    expect(arg.title).toBe("First line")
  })

  it("falls back to hostname-based title when only url is shared", async () => {
    setParams("url=https%3A%2F%2Fexample.com%2Fdocs")
    mockSessions = []
    render(<ShareTargetPage />)
    await act(async () => {
      fireEvent.click(screen.getByTestId("share-target-new-session"))
    })
    const arg = createSessionMock.mock.calls[0]?.[0] as { title: string }
    expect(arg.title).toBe("Share from example.com")
  })

  it("saves a chat draft and skips enqueue for 'Inbox draft'", async () => {
    setParams("text=hello%20world")
    mockSessions = []
    render(<ShareTargetPage />)
    await act(async () => {
      fireEvent.click(screen.getByTestId("share-target-inbox-draft"))
    })
    expect(createSessionMock).toHaveBeenCalledTimes(1)
    expect(createSessionMock.mock.calls[0][1]).toBe(mockScope)
    expect(setDraftMock).toHaveBeenCalledWith("new-session-id", "hello world", [], {
      requireStored: true,
    })
    expect(enqueueMock).not.toHaveBeenCalled()
    expect(toastSuccessMock).toHaveBeenCalledWith("draftSavedToast")
  })

  it("surfaces createSession failure as a toast.error", async () => {
    setParams("text=hello")
    mockSessions = []
    createSessionMock.mockRejectedValueOnce(new Error("dexie locked"))
    render(<ShareTargetPage />)
    await act(async () => {
      fireEvent.click(screen.getByTestId("share-target-new-session"))
    })
    expect(toastErrorMock).toHaveBeenCalledWith("createSessionFailed")
  })
})

describe("shared title", () => {
  it("keeps the title the sharer sent, which the page used to drop", () => {
    // The web manifest declares `title` alongside `text` and `url`. An article
    // share carries the headline there, and reading only two of the three
    // threw away the one line that says what was shared.
    setParams("title=Some%20Headline&url=https%3A%2F%2Fexample.com%2Fa")
    mockSessions = [{ id: "s1", title: "Alpha" }]
    render(<ShareTargetPage />)
    const preview = screen.getByTestId("share-target-preview")
    expect(preview).toHaveTextContent("Some Headline")
    expect(preview).toHaveTextContent("https://example.com/a")
  })

  it("carries the title into the composed body, ahead of the text", async () => {
    setParams("title=Some%20Headline&text=body&url=https%3A%2F%2Fa.example")
    mockSessions = [{ id: "s1", title: "Alpha" }]
    render(<ShareTargetPage />)
    await act(async () => {
      fireEvent.click(screen.getByTestId("share-target-pick-s1"))
    })
    const arg = (enqueueMock.mock.calls[0] as unknown[])[0] as {
      payload: { segments: Array<{ text: string }> }
    }
    expect(arg.payload.segments[0]!.text).toBe("Some Headline\nbody\nhttps://a.example")
  })

  it("does not stutter when the text already opens with the title", async () => {
    // What a "share selection" flow produces: the sharer sends the same string
    // as both title and body. The preview still labels both fields, but the
    // message that gets sent must not say it twice.
    setParams("title=hello&text=hello%20world")
    mockSessions = [{ id: "s1", title: "Alpha" }]
    render(<ShareTargetPage />)
    await act(async () => {
      fireEvent.click(screen.getByTestId("share-target-pick-s1"))
    })
    const arg = (enqueueMock.mock.calls[0] as unknown[])[0] as {
      payload: { segments: Array<{ text: string }> }
    }
    expect(arg.payload.segments[0]!.text).toBe("hello world")
  })

  it("names the new session after the shared title rather than guessing", async () => {
    setParams("title=Some%20Headline&url=https%3A%2F%2Fexample.com%2Fa")
    mockSessions = []
    render(<ShareTargetPage />)
    fireEvent.click(screen.getByTestId("share-target-new-session"))
    await waitFor(() => expect(createSessionMock).toHaveBeenCalled())
    expect(createSessionMock).toHaveBeenCalledWith({ title: "Some Headline" }, mockScope)
  })

  it("still falls back to the url hostname when no title was sent", async () => {
    setParams("url=https%3A%2F%2Fexample.com%2Fa")
    mockSessions = []
    render(<ShareTargetPage />)
    fireEvent.click(screen.getByTestId("share-target-new-session"))
    await waitFor(() => expect(createSessionMock).toHaveBeenCalled())
    // The suite's `t` mock interpolates, so this is the rendered sentence.
    expect(createSessionMock.mock.calls[0][0]).toEqual({
      title: "Share from example.com",
    })
  })
})

describe("scope and replay safety", () => {
  const SHARE_ID = "3f2b1c9e-7a44-4d0b-9b8f-2c1d5e6f7a80"
  const finished = () =>
    (
      JSON.parse(localStorage.getItem("cognia.share-intent.finished") ?? "[]") as Array<{
        id: string
      }>
    ).map((entry) => entry.id)

  it("does not queue to the new Host when the Host switches while the session is created", async () => {
    mockParams = new URLSearchParams("text=hello")
    mockSessions = []
    createSessionMock.mockImplementationOnce(async (partial?: { title?: string }) => {
      mockScopeActive = false
      return {
        id: "host-a-session",
        title: partial?.title ?? "New chat",
        createdAt: 0,
        updatedAt: 0,
        kind: "direct" as const,
      }
    })
    render(<ShareTargetPage />)
    await act(async () => {
      fireEvent.click(screen.getByTestId("share-target-new-session"))
    })
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith("scopeChanged"))
    expect(enqueueMock).not.toHaveBeenCalled()
    expect(routerReplaceMock).not.toHaveBeenCalled()
  })

  it("does not save the draft into the new account when the scope changes", async () => {
    mockParams = new URLSearchParams("text=hello")
    mockSessions = []
    createSessionMock.mockImplementationOnce(async () => {
      mockScopeActive = false
      return { id: "s", title: "t", createdAt: 0, updatedAt: 0, kind: "direct" as const }
    })
    render(<ShareTargetPage />)
    await act(async () => {
      fireEvent.click(screen.getByTestId("share-target-inbox-draft"))
    })
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith("scopeChanged"))
    expect(setDraftMock).not.toHaveBeenCalled()
  })

  it("queues a share with an id once and marks it finished", async () => {
    mockParams = new URLSearchParams(`text=hello&shareId=${SHARE_ID}`)
    mockSessions = [{ id: "s1", title: "Alpha" }]
    render(<ShareTargetPage />)
    await act(async () => {
      fireEvent.click(screen.getByText("Alpha"))
    })
    await waitFor(() => expect(enqueueOnceMock).toHaveBeenCalledTimes(1))
    expect(enqueueOnceMock.mock.calls[0][0]).toMatchObject({
      id: `share-${SHARE_ID}`,
      idempotencyKey: `share-${SHARE_ID}`,
      command: "connector_send",
    })
    expect(finished()).toEqual([SHARE_ID])
  })

  it("leaves a share unfinished when queueing fails so it can be retried", async () => {
    mockParams = new URLSearchParams(`text=hello&shareId=${SHARE_ID}`)
    mockSessions = [{ id: "s1", title: "Alpha" }]
    enqueueMock.mockRejectedValueOnce(new Error("disk full"))
    render(<ShareTargetPage />)
    await act(async () => {
      fireEvent.click(screen.getByText("Alpha"))
    })
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith("queueFailed"))
    expect(finished()).toEqual([])
    expect(routerReplaceMock).not.toHaveBeenCalled()
  })

  it("marks a dismissed share finished", () => {
    mockParams = new URLSearchParams(`text=hello&shareId=${SHARE_ID}`)
    render(<ShareTargetPage />)
    fireEvent.click(screen.getByTestId("share-target-back"))
    expect(routerBackMock).toHaveBeenCalled()
    expect(finished()).toEqual([SHARE_ID])
  })
})

describe("shared files (F6)", () => {
  const SHARE_ID = "3f2b1c9e-7a44-4d0b-9b8f-2c1d5e6f7a80"
  const finished = () =>
    (
      JSON.parse(localStorage.getItem("cognia.share-intent.finished") ?? "[]") as Array<{
        id: string
      }>
    ).map((entry) => entry.id)
  const photo = { name: "photo.jpg", mimeType: "image/jpeg", size: 3, path: "/c/item-0" }
  const notes = { name: "notes.pdf", mimeType: "application/pdf", size: 2, path: "/c/item-1" }
  const bytesOf = (size: number) => new Uint8Array(size).fill(7)

  beforeEach(() => {
    readSharedFileMock.mockImplementation(async (item: typeof photo) => ({
      name: item.name,
      mimeType: item.mimeType,
      size: item.size,
      bytes: bytesOf(item.size),
    }))
  })

  function share(query = "") {
    mockParams = new URLSearchParams(`shareId=${SHARE_ID}&files=1${query}`)
  }

  it("discards the previous intake synchronously when a second share reuses the route", async () => {
    share()
    takeSharedFilesMock.mockResolvedValueOnce({
      status: "ready",
      items: [photo],
      title: "Original",
    })
    const { rerender } = render(<ShareTargetPage />)
    await screen.findByTestId("share-target-file")
    mockParams = new URLSearchParams("shareId=9f2b1c9e-7a44-4d0b-9b8f-2c1d5e6f7a81&files=1")
    takeSharedFilesMock.mockReturnValueOnce(new Promise(() => {}))
    rerender(<ShareTargetPage />)
    expect(screen.queryByText("Original")).not.toBeInTheDocument()
    expect(screen.queryByTestId("share-target-file")).not.toBeInTheDocument()
    expect(screen.getByTestId("share-target-new-session")).toBeDisabled()
    mockParams = new URLSearchParams("text=plain")
    rerender(<ShareTargetPage />)
    expect(screen.getByTestId("share-target-new-session")).toBeEnabled()
    expect(screen.queryByTestId("share-target-file")).not.toBeInTheDocument()
  })

  it("keeps shell files when the destination disappeared during the draft save", async () => {
    share()
    mockSessions = [{ id: "s1", title: "Alpha" }]
    takeSharedFilesMock.mockResolvedValueOnce({ status: "ready", items: [photo] })
    setDraftMock.mockRejectedValueOnce(new Error("deleted"))
    render(<ShareTargetPage />)
    await screen.findByTestId("share-target-file")
    fireEvent.click(screen.getByTestId("share-target-pick-s1"))
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalled())
    expect(releaseSharedFilesMock).not.toHaveBeenCalled()
    expect(finished()).toEqual([])
    expect(routerReplaceMock).not.toHaveBeenCalled()
  })

  it("routes a text-only native inbox item as a text share and releases it after queueing", async () => {
    share()
    takeSharedFilesMock.mockResolvedValue({
      status: "ready",
      items: [],
      title: "News",
      text: "Today",
    })
    render(<ShareTargetPage />)
    const route = await screen.findByTestId("share-target-inbox-draft")
    expect(route).toBeEnabled()
    fireEvent.click(screen.getByTestId("share-target-new-session"))
    await waitFor(() => expect(releaseSharedFilesMock).toHaveBeenCalledWith(SHARE_ID))
    expect(enqueueOnceMock).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({ segments: [{ type: "text", text: "News\nToday" }] }),
      })
    )
    expect(enqueueOnceMock.mock.invocationCallOrder[0]).toBeLessThan(
      releaseSharedFilesMock.mock.invocationCallOrder[0]!
    )
    expect(setDraftMock).not.toHaveBeenCalled()
  })

  it("lists what arrived and what was left out, as drafts rather than sends", async () => {
    share("&text=look")
    takeSharedFilesMock.mockResolvedValue({
      status: "ready",
      items: [
        photo,
        { name: "huge.mov", mimeType: "video/quicktime", size: 99, skipped: "too_large" },
        { name: "seventh.png", mimeType: "image/png", skipped: "too_many" },
      ],
    })
    mockSessions = [{ id: "s1", title: "Alpha" }]
    render(<ShareTargetPage />)

    expect(screen.getByTestId("share-target-files-copying")).toBeInTheDocument()
    expect(screen.getByTestId("share-target-new-session")).toBeDisabled()
    expect(await screen.findByTestId("share-target-file")).toHaveTextContent("photo.jpg")
    expect(takeSharedFilesMock).toHaveBeenCalledWith(SHARE_ID)
    const skipped = screen.getAllByTestId("share-target-file-skipped")
    expect(skipped[0]).toHaveTextContent("huge.mov")
    expect(skipped[0]).toHaveTextContent("files.skipped.too_large")
    expect(skipped[1]).toHaveTextContent("files.skipped.too_many")
    expect(screen.getByText("files.intro")).toBeInTheDocument()
    expect(screen.queryByTestId("share-target-inbox-draft")).not.toBeInTheDocument()
    expect(screen.getByTestId("share-target-pick-s1")).toHaveTextContent("files.addCta")
    expect(screen.getByTestId("share-target-new-session")).not.toBeDisabled()
  })

  it("puts text and files in a new conversation's draft, then releases the copies", async () => {
    share("&text=look%20at%20this")
    takeSharedFilesMock.mockResolvedValue({ status: "ready", items: [photo, notes] })
    render(<ShareTargetPage />)
    await screen.findAllByTestId("share-target-file")

    await act(async () => {
      fireEvent.click(screen.getByTestId("share-target-new-session"))
    })

    await waitFor(() => expect(routerReplaceMock).toHaveBeenCalledWith("/?session=new-session-id"))
    expect(setDraftMock).toHaveBeenCalledWith(
      "new-session-id",
      "look at this",
      [
        { name: "photo.jpg", mediaType: "image/jpeg", size: 3, bytes: bytesOf(3) },
        { name: "notes.pdf", mediaType: "application/pdf", size: 2, bytes: bytesOf(2) },
      ],
      { requireStored: true }
    )
    expect(readSharedFileMock).toHaveBeenCalledWith(photo, { maxBytes: 10 * 1024 * 1024 })
    // Released only after the draft was written.
    expect(releaseSharedFilesMock).toHaveBeenCalledWith(SHARE_ID)
    expect(setDraftMock.mock.invocationCallOrder[0]).toBeLessThan(
      releaseSharedFilesMock.mock.invocationCallOrder[0]
    )
    expect(enqueueMock).not.toHaveBeenCalled()
    expect(finished()).toEqual([SHARE_ID])
    expect(toastSuccessMock).toHaveBeenCalledWith("files.addedToast")
  })

  it("names a new conversation after the first file when nothing else names it", async () => {
    share()
    takeSharedFilesMock.mockResolvedValue({ status: "ready", items: [photo] })
    render(<ShareTargetPage />)
    await screen.findByTestId("share-target-file")
    await act(async () => {
      fireEvent.click(screen.getByTestId("share-target-new-session"))
    })
    await waitFor(() =>
      expect(createSessionMock).toHaveBeenCalledWith({ title: "photo.jpg" }, mockScope)
    )
  })

  it("adds to an existing conversation after what its draft already holds", async () => {
    share("&text=more")
    takeSharedFilesMock.mockResolvedValue({ status: "ready", items: [photo] })
    const kept = { name: "photo.jpg", mediaType: "image/jpeg", size: 1, bytes: bytesOf(1) }
    getDraftMock.mockResolvedValue({ sessionId: "s1", text: "draft so far", attachments: [kept] })
    mockSessions = [{ id: "s1", title: "Alpha" }]
    render(<ShareTargetPage />)
    await screen.findByTestId("share-target-file")

    await act(async () => {
      fireEvent.click(screen.getByTestId("share-target-pick-s1"))
    })

    await waitFor(() => expect(routerReplaceMock).toHaveBeenCalledWith("/?session=s1"))
    expect(setDraftMock).toHaveBeenCalledWith(
      "s1",
      "draft so far\nmore",
      [kept, { name: "photo (2).jpg", mediaType: "image/jpeg", size: 3, bytes: bytesOf(3) }],
      { requireStored: true }
    )
    expect(createSessionMock).not.toHaveBeenCalled()
  })

  it("refuses to overfill a draft and keeps the copies", async () => {
    share()
    takeSharedFilesMock.mockResolvedValue({ status: "ready", items: [photo, notes] })
    const attachments = Array.from({ length: 5 }, (_, i) => ({
      name: `a${i}.png`,
      mediaType: "image/png",
      size: 1,
    }))
    getDraftMock.mockResolvedValue({ sessionId: "s1", text: "", attachments })
    mockSessions = [{ id: "s1", title: "Alpha" }]
    render(<ShareTargetPage />)
    await screen.findAllByTestId("share-target-file")

    await act(async () => {
      fireEvent.click(screen.getByTestId("share-target-pick-s1"))
    })

    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith("files.draftFull"))
    expect(setDraftMock).not.toHaveBeenCalled()
    expect(releaseSharedFilesMock).not.toHaveBeenCalled()
    expect(finished()).toEqual([])
  })

  it("writes nothing and keeps the copies when the account or Host switched", async () => {
    share()
    takeSharedFilesMock.mockResolvedValue({ status: "ready", items: [photo] })
    mockSessions = [{ id: "s1", title: "Alpha" }]
    getDraftMock.mockImplementation(async () => {
      mockScopeActive = false
      return null
    })
    render(<ShareTargetPage />)
    await screen.findByTestId("share-target-file")

    await act(async () => {
      fireEvent.click(screen.getByTestId("share-target-pick-s1"))
    })

    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith("scopeChanged"))
    expect(setDraftMock).not.toHaveBeenCalled()
    expect(releaseSharedFilesMock).not.toHaveBeenCalled()
    expect(finished()).toEqual([])
  })

  it("adds what it could read and says how many it left out", async () => {
    share()
    takeSharedFilesMock.mockResolvedValue({ status: "ready", items: [photo, notes] })
    readSharedFileMock.mockImplementation(async (item: typeof photo) => {
      if (item.name === "notes.pdf") throw new Error("gone")
      return { name: item.name, mimeType: item.mimeType, size: item.size, bytes: bytesOf(3) }
    })
    render(<ShareTargetPage />)
    await screen.findAllByTestId("share-target-file")

    await act(async () => {
      fireEvent.click(screen.getByTestId("share-target-new-session"))
    })

    await waitFor(() => expect(toastWarningMock).toHaveBeenCalledWith("files.someUnreadable"))
    expect(setDraftMock.mock.calls[0][2]).toHaveLength(1)
    expect(releaseSharedFilesMock).toHaveBeenCalledWith(SHARE_ID)
  })

  it("creates no conversation when none of the files could be read and there is no text", async () => {
    share()
    takeSharedFilesMock.mockResolvedValue({ status: "ready", items: [photo] })
    readSharedFileMock.mockRejectedValue(new Error("gone"))
    render(<ShareTargetPage />)
    await screen.findByTestId("share-target-file")

    await act(async () => {
      fireEvent.click(screen.getByTestId("share-target-new-session"))
    })

    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith("files.nothingReadable"))
    expect(createSessionMock).not.toHaveBeenCalled()
    expect(setDraftMock).not.toHaveBeenCalled()
    expect(finished()).toEqual([])
  })

  it("asks again while the shell is still copying", async () => {
    jest.useFakeTimers()
    try {
      share()
      takeSharedFilesMock
        .mockResolvedValueOnce({ status: "copying" })
        .mockResolvedValueOnce({ status: "ready", items: [photo] })
      render(<ShareTargetPage />)
      await act(async () => {
        await Promise.resolve()
      })
      expect(screen.getByTestId("share-target-files-copying")).toBeInTheDocument()
      await act(async () => {
        await jest.advanceTimersByTimeAsync(1_500)
      })
      expect(takeSharedFilesMock).toHaveBeenCalledTimes(2)
      expect(screen.getByTestId("share-target-file")).toHaveTextContent("photo.jpg")
    } finally {
      jest.useRealTimers()
    }
  })

  it("says when the copy was interrupted, stays put, and releases on dismiss", async () => {
    jest.useFakeTimers()
    try {
      share()
      takeSharedFilesMock.mockResolvedValue({ status: "interrupted" })
      render(<ShareTargetPage />)
      await act(async () => {
        await Promise.resolve()
      })
      expect(screen.getByTestId("share-target-files-failed")).toHaveTextContent("files.interrupted")
      expect(screen.getByTestId("share-target-new-session")).toBeDisabled()
      act(() => {
        jest.advanceTimersByTime(2_000)
      })
      // No auto-redirect for a share with files: it has to say what went wrong.
      expect(routerReplaceMock).not.toHaveBeenCalled()
      fireEvent.click(screen.getByTestId("share-target-back"))
      expect(releaseSharedFilesMock).toHaveBeenCalledWith(SHARE_ID)
      expect(finished()).toEqual([SHARE_ID])
    } finally {
      jest.useRealTimers()
    }
  })

  it("ignores files=1 without a shell-minted id", () => {
    mockParams = new URLSearchParams("text=hi&files=1&shareId=..%2F")
    render(<ShareTargetPage />)
    expect(screen.queryByTestId("share-target-files")).not.toBeInTheDocument()
    expect(takeSharedFilesMock).not.toHaveBeenCalled()
    expect(screen.getByTestId("share-target-inbox-draft")).toBeInTheDocument()
  })

  it("persists text shares locally as idempotent user messages in standalone Android and PWA modes (P01)", async () => {
    // Standalone Android (no Host queue consumer).
    mockPlatform = "mobile"
    mockMobileRuntimeMode = "standalone"
    mockRuntimeTarget = null
    mockSessions = [{ id: "s1", title: "Local chat" }]
    setParams(`text=hello+standalone&shareId=${SHARE_ID}`)
    render(<ShareTargetPage />)

    await act(async () => {
      fireEvent.click(screen.getByTestId("share-target-pick-s1"))
    })

    expect(enqueueMock).not.toHaveBeenCalled()
    expect(commitMessageDeltaMock).toHaveBeenCalledWith(
      "s1",
      expect.objectContaining({
        upserts: [
          expect.objectContaining({
            id: `share-msg-s1-${SHARE_ID}`,
            role: "user",
            parts: [{ type: "text", text: "hello standalone" }],
          }),
        ],
      })
    )
    expect(stampSessionLastMessageMock).toHaveBeenCalledWith(
      "s1",
      expect.objectContaining({
        parts: [{ type: "text", text: "hello standalone" }],
        createdAt: expect.any(Number),
      }),
      expect.objectContaining({ scope: expect.any(Object) })
    )
    expect(requestSessionMessagesReloadMock).toHaveBeenCalledWith("s1")
    expect(toastSuccessMock).toHaveBeenCalledWith("savedToast")
    expect(routerReplaceMock).toHaveBeenCalledWith("/?session=s1")

    // Standalone installed PWA (or self-hosted web build before pairing has a concrete target).
    commitMessageDeltaMock.mockClear()
    enqueueMock.mockClear()
    routerReplaceMock.mockClear()
    mockPlatform = "web"
    mockHasWebTarget = true
    mockRuntimeTarget = { id: "web-companion", kind: "companion" }
    setParams("text=pwa+note&url=https%3A%2F%2Fexample.com")
    render(<ShareTargetPage />)
    await act(async () => {
      fireEvent.click(screen.getAllByTestId("share-target-new-session")[1]!)
    })
    expect(enqueueMock).not.toHaveBeenCalled()
    expect(commitMessageDeltaMock).toHaveBeenCalledWith(
      "new-session-id",
      expect.objectContaining({
        upserts: [
          expect.objectContaining({
            role: "user",
            parts: [{ type: "text", text: "pwa note\nhttps://example.com" }],
          }),
        ],
      })
    )
    expect(routerReplaceMock).toHaveBeenCalledWith("/?session=new-session-id")
  })

  it("recovers persisted title, text, and url from Android intake manifest on launcher cold-start (P02)", async () => {
    // Launcher cold-start URL carries only shareId + files=1 (no text/title/url params).
    mockParams = new URLSearchParams(`shareId=${SHARE_ID}&files=1`)
    mockSessions = [{ id: "s1", title: "Alpha" }]
    takeSharedFilesMock.mockResolvedValue({
      status: "ready",
      title: "Trip receipt",
      text: "Please log this expense",
      url: "https://receipt.example/42",
      items: [
        {
          name: "receipt.png",
          mimeType: "image/png",
          size: 4,
          path: "/cache/share-intake/x/item-0",
        },
      ],
    })
    readSharedFileMock.mockResolvedValue({
      name: "receipt.png",
      mimeType: "image/png",
      size: 4,
      bytes: new Uint8Array([1, 2, 3, 4]),
    })

    render(<ShareTargetPage />)
    await waitFor(() => expect(screen.getByText("Trip receipt")).toBeInTheDocument())
    expect(screen.getByText("Please log this expense")).toBeInTheDocument()
    expect(screen.getByRole("link", { name: "https://receipt.example/42" })).toBeInTheDocument()

    await act(async () => {
      fireEvent.click(screen.getByTestId("share-target-pick-s1"))
    })

    expect(setDraftMock).toHaveBeenCalledWith(
      "s1",
      "Trip receipt\nPlease log this expense\nhttps://receipt.example/42",
      [expect.objectContaining({ name: "receipt.png", mediaType: "image/png" })],
      { requireStored: true }
    )
  })
})
