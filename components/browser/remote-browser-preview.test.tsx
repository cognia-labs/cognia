/** @jest-environment jsdom */
import { selectOption } from "@/lib/testing/select-option"
import userEvent from "@testing-library/user-event"
import {
  act,
  fireEvent,
  render as renderReact,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { TooltipProvider } from "@/components/ui/tooltip"

const render = (ui: React.ReactElement) => renderReact(ui, { wrapper: TooltipProvider })

// The remote toolbar used to be a flat row of ten controls with no responsive
// behaviour at all, so it overflowed in the chat rail. It now shares the pane's
// measured tiering; jsdom has no layout, so a test dictates the width.
let mockToolbarWidth = 0
jest.mock("@/hooks/use-element-width", () => ({ useElementWidth: () => mockToolbarWidth }))
jest.mock("@/components/ui/popover")
let mockConfiguredGrants = [{ domain: "example.com" }]
let mockProfiles: Array<{ id: string; selected: boolean }> = []
jest.mock("dexie-react-hooks", () => ({ useLiveQuery: () => mockConfiguredGrants }))

jest.mock("next-intl", () => ({
  useTranslations: (namespace: string) => (key: string) => `${namespace}.${key}`,
}))

const transportCall = jest.fn()
const issueCompanionSocketTicket = jest.fn().mockResolvedValue({
  ticket: "once",
  expiresAt: Date.now() + 60_000,
})
jest.mock("@/lib/tauri/transport-instance", () => ({
  transport: { call: (...args: unknown[]) => transportCall(...args) },
}))
jest.mock("@/lib/tauri/transport-companion", () => ({
  getCompanionConfigGeneration: () => 0,
  issueCompanionSocketTicket: (...args: unknown[]) => issueCompanionSocketTicket(...args),
}))
jest.mock("@/lib/tauri/admin-lease", () => ({
  ...jest.requireActual("@/lib/tauri/admin-lease"),
  issueHostAdminLease: jest.fn(),
}))
// Where the frame stream connects and who signs its ticket. A desktop driving a
// remote host resolves here rather than through the companion cache.
let mockStreamEndpoint: Record<string, unknown> | null = { baseUrl: "https://cloud.example.com" }
let mockRuntimeStatus: Record<string, unknown> | null = {
  compiled: true,
  enabled: true,
  configured: true,
  healthy: true,
}
jest.mock("@/lib/tauri/companion-endpoint", () => ({
  defaultCompanionEndpointResolver: () => Promise.resolve(mockStreamEndpoint),
}))
const issueSocketTicket = jest.fn().mockResolvedValue({
  ticket: "once-remote",
  expiresAt: Date.now() + 60_000,
})
jest.mock("@/lib/tauri/companion-auth", () => ({
  issueSocketTicket: (...args: unknown[]) => issueSocketTicket(...args),
}))
jest.mock("@/lib/platform/web-companion", () => ({
  buildTimeServerUrl: () => null,
}))
jest.mock("@/lib/db/browser-profiles", () => ({
  listBrowserDomainGrants: (workspaceId: string) =>
    Promise.resolve(
      workspaceId.startsWith("external-service:") ? [{ domain: "shop.test" }] : mockConfiguredGrants
    ),
  listBrowserProfiles: () => Promise.resolve(mockProfiles),
  touchBrowserProfile: jest.fn().mockResolvedValue(undefined),
}))
const sendScreenshotBytes = jest.fn().mockResolvedValue(true)
const sendComment = jest.fn().mockResolvedValue(true)
const sendText = jest.fn().mockResolvedValue(true)
jest.mock("@/hooks/browser/use-selection-to-chat", () => ({
  useSelectionToChat: () => ({ sendScreenshotBytes, sendComment, sendText }),
}))
jest.mock("@/components/browser/browser-recorder-panel", () => ({
  BrowserRecorderPanel: ({ canRecord, canReplay }: { canRecord: boolean; canReplay: boolean }) => (
    <div
      data-testid="remote-browser-recorder"
      data-record={String(canRecord)}
      data-replay={String(canReplay)}
    />
  ),
}))
const openExternal = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/tauri/opener", () => ({
  openExternal: (...args: unknown[]) => openExternal(...args),
}))

const navigate = jest.fn().mockResolvedValue(undefined)
const back = jest.fn().mockResolvedValue(undefined)
const forward = jest.fn().mockResolvedValue(undefined)
const reload = jest.fn().mockResolvedValue(undefined)
const activatePage = jest.fn().mockResolvedValue(undefined)
const closePage = jest.fn().mockResolvedValue(undefined)
const setZoom = jest.fn().mockResolvedValue({ ok: true, zoom: 1.1 })
const find = jest.fn().mockResolvedValue({ matches: 2, index: 0 })
const findClear = jest.fn().mockResolvedValue(undefined)
const screenshot = jest.fn().mockResolvedValue({
  bytes: "REMOTE_PNG",
  width: 1280,
  height: 720,
})
const snapshot = jest.fn().mockResolvedValue({
  generation: 1,
  url: "https://example.com/current",
  title: "Current",
  nodes: [
    {
      ref: "e1",
      role: "button",
      name: "Buy",
      tag: "button",
      rect: { x: 40, y: 40, width: 20, height: 20 },
      value: null,
      state: { disabled: false, checked: null, expanded: null },
    },
  ],
})
const evaluate = jest.fn().mockResolvedValue({
  ok: true,
  value: JSON.stringify({
    ok: true,
    selection: {
      paneId: "remote",
      selector: "#buy",
      domPath: "body > button",
      tagName: "BUTTON",
      id: "buy",
      classes: null,
      rect: { x: 40, y: 40, width: 20, height: 20 },
      outerHTML: '<button id="buy">Buy</button>',
      text: "Buy",
      pageUrl: "https://example.com/current",
      pageTitle: "Current",
    },
  }),
})
const listPages = jest
  .fn()
  .mockResolvedValue([{ id: "page-1", url: "https://example.com", title: "Example", active: true }])
const downloadsList = jest.fn().mockResolvedValue([])
jest.mock("@/lib/browser/remote-chromium-engine", () => ({
  REMOTE_BROWSER_APPROVAL_OPERATIONS: [
    "browser_session_ensure",
    "browser_session_close",
    "browser_navigate",
  ],
  RemoteChromiumEngine: jest.fn().mockImplementation(() => ({
    navigate,
    back,
    forward,
    reload,
    activatePage,
    closePage,
    listPages,
    downloads: downloadsList,
    setZoom,
    find,
    findClear,
    screenshot,
    snapshot,
    evaluate,
  })),
}))
// History dropdown renders inline via the shared manual mock.
jest.mock("@/components/ui/dropdown-menu")
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
// The visit store, faked in memory: `useBrowserHistory` writes each arrival
// through `recordBrowserVisit`, and the menu reads them back via `useRecentPages`.
let mockVisited: string[] = []
const mockClearRecent = jest.fn()
jest.mock("@/lib/db/browser-history", () => ({
  recordBrowserVisit: jest.fn(async (url: string) => {
    mockVisited = [url, ...mockVisited.filter((visited) => visited !== url)]
  }),
}))
jest.mock("@/hooks/browser/use-recent-pages", () => ({
  useRecentPages: () => ({ recent: mockVisited, clear: mockClearRecent }),
}))
// The rings' own behaviour is use-browser-devtools.test.ts's; here only the
// poll this surface asks for matters.
let mockDevtoolsPoll: { intervalMs?: number; source?: object } | null | undefined
jest.mock("@/hooks/browser/use-browser-devtools", () => ({
  useBrowserDevtools: (options?: { poll?: { intervalMs?: number; source?: object } | null }) => {
    mockDevtoolsPoll = options?.poll
    return {
      console: [],
      network: [],
      problemCount: 0,
      failedRequests: 0,
      clearConsole: jest.fn(),
      clearNetwork: jest.fn(),
    }
  },
}))

import { toast } from "sonner"
import type { RemoteBrowserStream, RemoteBrowserStreamOptions } from "@/lib/browser/remote-stream"
import { RemoteBrowserPreview } from "./remote-browser-preview"
import { RemoteChromiumEngine } from "@/lib/browser/remote-chromium-engine"
import { HostConsentRequiredError, issueHostAdminLease } from "@/lib/tauri/admin-lease"
import {
  __resetRuntimeSnapshotForTesting,
  setRuntimeSnapshot,
} from "@/lib/runtime/runtime-snapshot-store"

jest.mock("@/lib/browser/remote-stream", () => ({
  ...jest.requireActual("@/lib/browser/remote-stream"),
  RemoteBrowserStream: jest.fn((options: RemoteBrowserStreamOptions) => createStream(options)),
}))

let streamOptions: RemoteBrowserStreamOptions | null = null
const takeover = jest.fn()
const sendInput = jest.fn((_input: Parameters<RemoteBrowserStream["sendInput"]>[0]) => true)
const connect = jest.fn().mockResolvedValue(undefined)
const close = jest.fn()
const createStream = (options: RemoteBrowserStreamOptions) => {
  streamOptions = options
  return { connect, close, takeover, sendInput }
}

beforeAll(() => {
  Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
    configurable: true,
    value: () => ({ drawImage: jest.fn(), clearRect: jest.fn() }),
  })
})

beforeEach(() => {
  __resetRuntimeSnapshotForTesting()
  jest.clearAllMocks()
  mockDevtoolsPoll = undefined
  mockVisited = []
  mockClearRecent.mockResolvedValue(true)
  streamOptions = null
  mockStreamEndpoint = { baseUrl: "https://cloud.example.com" }
  mockRuntimeStatus = { compiled: true, enabled: true, configured: true, healthy: true }
  mockConfiguredGrants = [{ domain: "example.com" }]
  mockProfiles = []
  transportCall.mockImplementation((name: string) => {
    if (name === "browser_capability") {
      return Promise.resolve({
        capabilities: ["browser"],
        operations: [
          "browser_selection_for_ref",
          "browser_download_save",
          "browser_download_delete",
        ],
      })
    }
    if (name === "browser_runtime_status") {
      return Promise.resolve(mockRuntimeStatus)
    }
    if (name === "browser_session_ensure") {
      return Promise.resolve({
        id: "browser-1",
        state: "ready",
        pages: [{ id: "page-1", url: "about:blank", title: "", active: true }],
        activePageId: "page-1",
      })
    }
    return Promise.resolve(undefined)
  })
})

const PICKED = { width: 100, height: 100 }

/** The canvas in `box`, with a frame of the page painted on it. */
async function paintedCanvas(
  box = { width: 800, height: 600 },
  frame = { width: 800, height: 600, sequence: 5 }
) {
  const canvas = screen.getByRole("application", { name: "browser.remote.canvas" })
  jest
    .spyOn(canvas, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(0, 0, box.width, box.height))
  const decode = globalThis.createImageBitmap
  globalThis.createImageBitmap = jest.fn().mockResolvedValue({ ...frame, close: jest.fn() })
  try {
    await act(async () => {
      streamOptions?.onFrame?.({
        version: 1,
        codec: "jpeg",
        timestamp: 0,
        jpeg: new Uint8Array([1]),
        ...frame,
      })
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  } finally {
    globalThis.createImageBitmap = decode
  }
  return canvas
}

function press(canvas: HTMLElement, clientX: number, clientY: number, init: MouseEventInit = {}) {
  fireEvent.pointerDown(canvas, { buttons: 1, clientX, clientY })
  fireEvent.mouseDown(canvas, { buttons: 1, detail: 1, clientX, clientY, ...init })
}

it("navigates one initial request once and keeps the same connection after a page change", async () => {
  const props = {
    chatSessionId: "a",
    workspaceId: "work",
    initialUrl: "https://example.com",
    requestedUrl: "https://example.com",
    requestNonce: 0,
    createStream,
  }
  const view = render(<RemoteBrowserPreview {...props} />)
  await waitFor(() => expect(connect).toHaveBeenCalledTimes(1))
  expect(navigate).toHaveBeenCalledTimes(1)
  view.rerender(<RemoteBrowserPreview {...props} initialUrl="https://example.com/next" />)
  await act(async () => {})
  expect(connect).toHaveBeenCalledTimes(1)
  expect(navigate).toHaveBeenCalledTimes(1)
})
it("does not create a stream when endpoint resolution finishes after teardown", async () => {
  let finish!: (value: Record<string, unknown>) => void
  const pending = new Promise<Record<string, unknown>>((resolve) => {
    finish = resolve
  })
  const resolved = jest.fn()
  mockStreamEndpoint = {
    then: (resolve: (v: unknown) => void) => {
      resolved()
      void pending.then(resolve)
    },
  }
  const view = render(
    <RemoteBrowserPreview chatSessionId="a" workspaceId="work" createStream={createStream} />
  )
  await waitFor(() => expect(resolved).toHaveBeenCalled())
  view.unmount()
  await act(async () => finish({ baseUrl: "https://example.com" }))
  expect(connect).not.toHaveBeenCalled()
})
it("requires an explicit authorization gesture and exposes host consent before creating a session", async () => {
  setRuntimeSnapshot({
    target: { id: "host-1", kind: "companion", hostKind: "desktop", platform: "web" },
    connectionState: "online",
    vaultState: "unlocked",
  })
  const issue = jest.mocked(issueHostAdminLease)
  issue.mockRejectedValueOnce(
    new HostConsentRequiredError("REMOTE_CONSENT_REQUIRED (code K7Q2)", "K7Q2")
  )
  issue.mockResolvedValueOnce({
    token: "browser-lease",
    operations: ["browser_session_ensure", "browser_session_close", "browser_navigate"],
    expiresAt: Date.now() + 600_000,
  })
  render(
    <RemoteBrowserPreview
      chatSessionId="chat-approval"
      initialUrl="https://example.com/"
      requestedUrl="https://example.com/"
      requestNonce={1}
      workspaceId="workspace-1"
      createStream={createStream}
    />
  )
  const authorize = await screen.findByRole("button", { name: "browser.remote.approval.authorize" })
  expect(issue).not.toHaveBeenCalled()
  expect(transportCall).not.toHaveBeenCalledWith("browser_session_ensure", expect.anything())
  fireEvent.click(authorize)
  await screen.findByText("browser.remote.approval.pending")
  expect(connect).not.toHaveBeenCalled()
  fireEvent.click(authorize)
  await waitFor(() => expect(connect).toHaveBeenCalled())
  expect(navigate.mock.calls).toEqual([["https://example.com/"]])
  expect(issue).toHaveBeenLastCalledWith(
    ["browser_session_ensure", "browser_session_close", "browser_navigate"],
    600,
    expect.anything()
  )
  expect(transportCall).toHaveBeenCalledWith(
    "browser_session_ensure",
    expect.objectContaining({ adminLease: "browser-lease" })
  )
  expect(transportCall).toHaveBeenCalledWith("browser_runtime_status", {
    workspaceId: "workspace-1",
  })
  await act(async () => streamOptions?.onState?.("connected"))
  const caller = jest.mocked(RemoteChromiumEngine).mock.calls.at(-1)?.[1]
  transportCall.mockRejectedValueOnce(
    Object.assign(new Error("expired lease"), { code: "interactive_approval_required" })
  )
  await act(async () => {
    await expect(
      caller!.call("browser_navigate", { url: "https://example.com" })
    ).rejects.toMatchObject({ code: "interactive_approval_required" })
  })
  expect(screen.getByRole("status")).toHaveTextContent("browser.remote.approval.required")
  expect(issue).toHaveBeenCalledTimes(2)
})

it("ensures a user-gated session and connects through a one-time ticket", async () => {
  render(
    <RemoteBrowserPreview
      chatSessionId="chat-1"
      parentChatSessionId="parent-1"
      workspaceId="workspace-1"
      initialUrl="https://example.com"
      createStream={createStream}
    />
  )

  await waitFor(() => expect(connect).toHaveBeenCalled())
  expect(transportCall).toHaveBeenCalledWith("browser_session_ensure", {
    chatSessionId: "chat-1",
    parentChatSessionId: "parent-1",
    workspaceId: "workspace-1",
    backendPreference: "remote-chromium",
    userEnabled: true,
    domainGrants: ["example.com"],
  })
  expect(navigate).toHaveBeenCalledWith("https://example.com")
  await expect(streamOptions?.issueTicket()).resolves.toEqual(
    expect.objectContaining({ ticket: "once" })
  )
  expect(issueCompanionSocketTicket).toHaveBeenCalledWith({
    channel: "browser",
    sessionId: "browser-1",
  })
})

it("opens a connected website with that website's own profile and domains", async () => {
  render(
    <RemoteBrowserPreview
      chatSessionId="website:s1"
      workspaceId="workspace-1"
      grantWorkspaceId="external-service:s1"
      profileId="site-profile"
      createStream={createStream}
    />
  )
  await waitFor(() =>
    expect(transportCall).toHaveBeenCalledWith(
      "browser_session_ensure",
      expect.objectContaining({
        chatSessionId: "website:s1",
        workspaceId: "workspace-1",
        profileId: "site-profile",
        domainGrants: ["shop.test"],
      })
    )
  )
})

it("shows failed navigation while connected and retries the same address", async () => {
  render(
    <RemoteBrowserPreview
      chatSessionId="chat-1"
      workspaceId="workspace-1"
      createStream={createStream}
    />
  )
  await waitFor(() => expect(connect).toHaveBeenCalled())
  navigate.mockRejectedValueOnce(new Error("net::ERR_CONNECTION_REFUSED"))
  await act(async () => streamOptions?.onState?.("connected"))
  const input = screen.getByRole("textbox", { name: "browser.url.placeholder" })
  fireEvent.change(input, { target: { value: "https://failed.example/" } })
  fireEvent.submit(input.closest("form")!)
  await waitFor(() =>
    expect(screen.getByRole("alert")).toHaveTextContent("https://failed.example/")
  )
  fireEvent.click(screen.getByRole("button", { name: "browser.loadError.retry" }))
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull())
  expect(navigate).toHaveBeenLastCalledWith("https://failed.example/")
})

it("keeps a failed startup address when the runtime remains on a blank page", async () => {
  navigate.mockRejectedValueOnce(new Error("domain_blocked"))
  listPages.mockResolvedValueOnce([{ id: "page-1", url: "about:blank", title: "", active: true }])
  render(
    <RemoteBrowserPreview
      chatSessionId="chat-1"
      workspaceId="workspace-1"
      initialUrl="https://failed.example/"
      createStream={createStream}
    />
  )
  await waitFor(() => expect(connect).toHaveBeenCalled())
  await act(async () => streamOptions?.onState?.("connected"))
  expect(screen.getByRole("textbox", { name: "browser.url.placeholder" })).toHaveValue(
    "https://failed.example/"
  )
  expect(screen.getByRole("alert")).toHaveTextContent("https://failed.example/")
})

it("follows an address the host states after connecting", async () => {
  const { rerender } = render(
    <RemoteBrowserPreview
      chatSessionId="chat-1"
      workspaceId="workspace-1"
      createStream={createStream}
    />
  )
  await waitFor(() => expect(connect).toHaveBeenCalled())
  navigate.mockClear()

  rerender(
    <RemoteBrowserPreview
      chatSessionId="chat-1"
      workspaceId="workspace-1"
      requestedUrl="https://example.com/clicked"
      createStream={createStream}
    />
  )
  await waitFor(() => expect(navigate).toHaveBeenCalledWith("https://example.com/clicked"))
  expect(screen.getByRole("textbox", { name: "browser.url.placeholder" })).toHaveValue(
    "https://example.com/clicked"
  )
})

it("navigates again when the host re-states the address it already applied", async () => {
  // A repeat of the same link is a second request, not a duplicate: the user
  // has browsed on inside the surface since. Deduplicating on the address alone
  // made that click do nothing at all.
  const { rerender } = render(
    <RemoteBrowserPreview
      chatSessionId="chat-1"
      workspaceId="workspace-1"
      requestedUrl="https://example.com/clicked"
      requestNonce={1}
      createStream={createStream}
    />
  )
  await waitFor(() => expect(navigate).toHaveBeenCalledWith("https://example.com/clicked"))
  navigate.mockClear()

  rerender(
    <RemoteBrowserPreview
      chatSessionId="chat-1"
      workspaceId="workspace-1"
      requestedUrl="https://example.com/clicked"
      requestNonce={2}
      createStream={createStream}
    />
  )
  await waitFor(() => expect(navigate).toHaveBeenCalledWith("https://example.com/clicked"))
})

it("does not replay a delivered request when the stream reconnects", async () => {
  // The effect waits for an engine so a link clicked before the stream
  // finished connecting still arrives. A reconnect swaps that engine, and
  // without a delivered marker the address was navigated a second time,
  // dragging the user back from wherever they had browsed to since.
  const { rerender } = render(
    <RemoteBrowserPreview
      chatSessionId="chat-1"
      workspaceId="workspace-1"
      requestedUrl="https://example.com/clicked"
      requestNonce={1}
      createStream={createStream}
    />
  )
  await waitFor(() => expect(navigate).toHaveBeenCalledWith("https://example.com/clicked"))
  await waitFor(() => expect(connect).toHaveBeenCalledTimes(1))
  const oldStream = streamOptions
  navigate.mockClear()

  // `profileId` is a dependency of the connect effect, so changing it tears the
  // engine down and stands a new one up, which is what a reconnect does.
  rerender(
    <RemoteBrowserPreview
      chatSessionId="chat-1"
      workspaceId="workspace-1"
      profileId="profile-2"
      requestedUrl="https://example.com/clicked"
      requestNonce={1}
      createStream={createStream}
    />
  )
  await waitFor(() => expect(connect).toHaveBeenCalledTimes(2))
  expect(streamOptions).not.toBe(oldStream)
  act(() => {
    oldStream?.onEvent?.({
      kind: "pages.changed",
      pages: [
        { id: "stale", url: "https://stale.example/", title: "Closed session page", active: true },
      ],
      activePageId: "stale",
    })
    oldStream?.onLease?.({ epoch: 1, controller: { kind: "human", id: "old-controller" } })
  })
  expect(screen.queryByRole("button", { name: "Closed session page" })).toBeNull()
  expect(screen.queryByRole("button", { name: "browser.remote.humanControl" })).toBeNull()

  expect(navigate).not.toHaveBeenCalledWith("https://example.com/clicked")
})

it("takes human control before forwarding pointer input", async () => {
  render(
    <RemoteBrowserPreview
      chatSessionId="chat-1"
      workspaceId="workspace-1"
      createStream={createStream}
    />
  )
  await waitFor(() => expect(connect).toHaveBeenCalled())
  fireEvent.click(screen.getByRole("button", { name: "browser.remote.takeover" }))
  expect(takeover).toHaveBeenCalled()

  act(() => {
    streamOptions?.onLease?.({ epoch: 3, controller: { kind: "human", id: "device-1" } })
  })
  const canvas = await paintedCanvas()
  press(canvas, 400, 300)
  expect(sendInput).toHaveBeenCalledWith({
    kind: "mouse",
    payload: expect.objectContaining({ type: "mousePressed", button: "left" }),
    pageId: "page-1",
    frameSequence: 5,
  })
  expect(screen.getByTestId("remote-browser-click-pointer")).toHaveStyle({
    left: "50%",
    top: "50%",
  })
})

it("automatically binds a team child session to its parent browser", async () => {
  render(
    <RemoteBrowserPreview
      chatSessionId="team-1::char::designer::turn-1"
      workspaceId="workspace-1"
      createStream={createStream}
    />
  )
  await waitFor(() =>
    expect(transportCall).toHaveBeenCalledWith(
      "browser_session_ensure",
      expect.objectContaining({
        chatSessionId: "team-1::char::designer::turn-1",
        parentChatSessionId: "team-1",
      })
    )
  )
})

it("zooms and searches the remote page through the engine", async () => {
  render(
    <RemoteBrowserPreview
      chatSessionId="chat-1"
      workspaceId="workspace-1"
      createStream={createStream}
    />
  )
  await waitFor(() => expect(streamOptions).not.toBeNull())
  // Controls enable once the stream reports connected.
  await act(async () => streamOptions?.onState?.("connected"))
  fireEvent.click(screen.getByRole("button", { name: "browser.zoom.in" }))
  await waitFor(() => expect(setZoom).toHaveBeenCalledWith(1.1))
  fireEvent.click(screen.getByRole("button", { name: "browser.remote.find" }))
  fireEvent.change(screen.getByPlaceholderText("browser.find.placeholder"), {
    target: { value: "abc" },
  })
  await waitFor(() => expect(find).toHaveBeenCalledWith("abc", { forward: true }))
})

it("reuses the shared navigation controls with the remote engine", async () => {
  render(
    <RemoteBrowserPreview
      chatSessionId="chat-1"
      workspaceId="workspace-1"
      createStream={createStream}
    />
  )
  await waitFor(() => expect(streamOptions).not.toBeNull())
  await act(async () => streamOptions?.onState?.("connected"))

  // Back and forward are enabled from the modelled history stack now, so the
  // remote has to have actually been somewhere twice.
  const arriveAt = (url: string) =>
    act(() =>
      streamOptions?.onEvent?.({
        kind: "pages.changed",
        activePageId: "page-1",
        pages: [{ id: "page-1", url, title: url, active: true }],
      })
    )
  arriveAt("https://example.com/one")
  arriveAt("https://example.com/two")

  fireEvent.click(screen.getByRole("button", { name: "browser.actions.back" }))
  fireEvent.click(screen.getByRole("button", { name: "browser.actions.forward" }))
  fireEvent.click(screen.getByRole("button", { name: "browser.actions.reload" }))

  await waitFor(() => {
    expect(back).toHaveBeenCalledTimes(1)
    expect(forward).toHaveBeenCalledTimes(1)
    expect(reload).toHaveBeenCalledTimes(1)
  })
})

it("forwards wheel input while the human owns the remote lease", async () => {
  render(
    <RemoteBrowserPreview
      chatSessionId="chat-1"
      workspaceId="workspace-1"
      createStream={createStream}
    />
  )
  await waitFor(() => expect(streamOptions).not.toBeNull())
  act(() => {
    streamOptions?.onLease?.({ epoch: 3, controller: { kind: "human", id: "device-1" } })
  })

  fireEvent.wheel(await paintedCanvas(), { deltaX: 4, deltaY: 120 })

  expect(sendInput).toHaveBeenCalledWith(
    expect.objectContaining({
      kind: "mouse",
      payload: expect.objectContaining({
        type: "mouseWheel",
        deltaX: 4,
        deltaY: 120,
        x: expect.any(Number),
        y: expect.any(Number),
        modifiers: 0,
      }),
    })
  )
})

it("keeps the address bar synchronized with in-page remote navigation", async () => {
  render(
    <RemoteBrowserPreview
      chatSessionId="chat-1"
      workspaceId="workspace-1"
      createStream={createStream}
    />
  )
  await waitFor(() => expect(streamOptions).not.toBeNull())

  act(() => {
    streamOptions?.onEvent?.({
      kind: "pages.changed",
      pages: [
        {
          id: "page-1",
          url: "https://example.com/after-click",
          title: "After",
          active: true,
        },
      ],
      activePageId: "page-1",
    })
  })

  expect(screen.getByRole("textbox", { name: "browser.url.placeholder" })).toHaveValue(
    "https://example.com/after-click"
  )
})

it("captures through the remote engine and reuses the chat screenshot pipeline", async () => {
  render(
    <RemoteBrowserPreview
      chatSessionId="chat-1"
      workspaceId="workspace-1"
      createStream={createStream}
    />
  )
  await waitFor(() => expect(streamOptions).not.toBeNull())
  await act(async () => {
    streamOptions?.onState?.("connected")
    streamOptions?.onEvent?.({
      kind: "pages.changed",
      pages: [
        {
          id: "page-1",
          url: "https://example.com/current",
          title: "Current",
          active: true,
        },
      ],
      activePageId: "page-1",
    })
  })

  fireEvent.click(screen.getByRole("button", { name: "browser.actions.screenshot" }))

  await waitFor(() =>
    expect(sendScreenshotBytes).toHaveBeenCalledWith("REMOTE_PNG", {
      sessionId: "chat-1",
      pageUrl: "https://example.com/current",
    })
  )
})

it("opens the active remote page through the shared external opener", async () => {
  render(
    <RemoteBrowserPreview
      chatSessionId="chat-1"
      workspaceId="workspace-1"
      createStream={createStream}
    />
  )
  await waitFor(() => expect(streamOptions).not.toBeNull())
  act(() => {
    streamOptions?.onEvent?.({
      kind: "pages.changed",
      pages: [
        {
          id: "page-1",
          url: "https://example.com/current",
          title: "Current",
          active: true,
        },
      ],
      activePageId: "page-1",
    })
  })

  fireEvent.click(screen.getByRole("button", { name: "browser.actions.openExternal" }))

  expect(openExternal).toHaveBeenCalledWith("https://example.com/current")
})

it("selects a remote element by snapshot ref and sends it through the shared comment pipeline", async () => {
  render(
    <RemoteBrowserPreview
      chatSessionId="chat-1"
      workspaceId="workspace-1"
      createStream={createStream}
    />
  )
  await waitFor(() => expect(streamOptions).not.toBeNull())
  await act(async () => streamOptions?.onState?.("connected"))

  fireEvent.click(screen.getByRole("button", { name: "browser.actions.selectElement" }))
  const canvas = await paintedCanvas(PICKED, { ...PICKED, sequence: 5 })
  await act(async () => {
    press(canvas, 50, 50)
    await Promise.resolve()
    await Promise.resolve()
  })

  expect(snapshot).toHaveBeenCalledWith({ includeText: true })
  expect(evaluate).toHaveBeenCalledWith('window.__cogniaSelectionForRef("e1")')
  expect(screen.getByRole("textbox", { name: "browser.comment.title" })).toBeInTheDocument()
  expect(sendInput).not.toHaveBeenCalled()

  fireEvent.change(screen.getByRole("textbox", { name: "browser.comment.title" }), {
    target: { value: "Make this clearer" },
  })
  fireEvent.click(screen.getByRole("button", { name: "browser.comment.send" }))

  await waitFor(() =>
    expect(sendComment).toHaveBeenCalledWith(
      expect.objectContaining({ selector: "#buy" }),
      "Make this clearer",
      { sessionId: "chat-1" }
    )
  )
})

it("switches and closes pages through the host-neutral engine", async () => {
  // Two reads see both pages: the one on connect, and the refresh that follows
  // the switch. Only then is there a second page left to close.
  listPages
    .mockResolvedValueOnce([
      { id: "page-1", url: "https://example.com", title: "Example", active: true },
      { id: "page-2", url: "https://example.com/two", title: "Two", active: false },
    ])
    .mockResolvedValueOnce([
      { id: "page-1", url: "https://example.com", title: "Example", active: false },
      { id: "page-2", url: "https://example.com/two", title: "Two", active: true },
    ])
  render(
    <RemoteBrowserPreview
      chatSessionId="chat-1"
      workspaceId="workspace-1"
      createStream={createStream}
    />
  )
  await screen.findByRole("button", { name: "Two" })
  fireEvent.click(screen.getByRole("button", { name: "Two" }))
  await waitFor(() => expect(activatePage).toHaveBeenCalledWith("page-2"))
  fireEvent.click(screen.getAllByRole("button", { name: "browser.remote.closePage" })[1])
  await waitFor(() => expect(closePage).toHaveBeenCalled())
})

it("packs its secondary controls away in a narrow rail", async () => {
  mockToolbarWidth = 300
  try {
    render(
      <RemoteBrowserPreview
        chatSessionId="chat-1"
        workspaceId="workspace-1"
        createStream={createStream}
      />
    )
    await waitFor(() => expect(streamOptions).not.toBeNull())
    const bar = screen.getByTestId("browser-toolbar")
    expect(bar).toHaveAttribute("data-tier", "compact")
    // Inline at this width would overflow; they live behind the "⋯" instead.
    // (The manual popover mock renders its content inline, so scope the check
    // to the popover body rather than asserting absence from the whole bar.)
    fireEvent.click(screen.getByTestId("browser-toolbar-more"))
    const popover = screen.getByTestId("popover-content")
    expect(
      within(popover).getByRole("button", { name: "browser.actions.screenshot" })
    ).toBeInTheDocument()
    expect(
      within(popover).getByRole("button", { name: "browser.actions.openExternal" })
    ).toBeInTheDocument()
  } finally {
    mockToolbarWidth = 0
  }
})

// A desktop driving a remote host keeps its identity in the remote-host store,
// so reading only the companion cache resolved null and the stream threw
// `browser_companion_unconfigured` before it ever opened.
it("signs its ticket with the resolved endpoint when one carries a device", async () => {
  mockStreamEndpoint = { baseUrl: "https://host.example", deviceId: "device-1" }
  render(
    <RemoteBrowserPreview
      chatSessionId="chat-1"
      workspaceId="workspace-1"
      createStream={createStream}
    />
  )
  await waitFor(() => expect(streamOptions).not.toBeNull())
  expect(streamOptions?.serverBaseUrl).toBe("https://host.example")
  await streamOptions?.issueTicket()
  expect(issueSocketTicket).toHaveBeenCalledWith(
    expect.objectContaining({ deviceId: "device-1" }),
    { channel: "browser", sessionId: "browser-1" }
  )
  expect(issueCompanionSocketTicket).not.toHaveBeenCalled()
})

/**
 * Modelled on what the gateway actually does, not on a stub that answers
 * everything. On a build without `workspace-runtime-exec`, `browser_capability`
 * and `browser_session_ensure` are refused with `browser_disabled`; only
 * `browser_runtime_status` answers. This test used to let the capability probe
 * succeed, so it stayed green while the production path rendered a bare error
 * code and the sentence explaining "not compiled" was unreachable.
 */
it("reports why the runtime is unusable instead of assuming health", async () => {
  mockRuntimeStatus = {
    compiled: false,
    enabled: false,
    configured: false,
    healthy: false,
    reason: "workspace-runtime-exec is not compiled",
  }
  transportCall.mockImplementation((name: string) => {
    if (name === "browser_runtime_status") return Promise.resolve(mockRuntimeStatus)
    return Promise.reject(new Error("browser_disabled"))
  })
  render(
    <RemoteBrowserPreview
      chatSessionId="chat-1"
      workspaceId="workspace-1"
      createStream={createStream}
    />
  )
  // This suite's intl mock renders the key alone, without its values.
  await screen.findByText("browser.remote.runtimeUnavailable")
  // And it stopped there rather than collecting a second, worse failure from
  // the calls that cannot succeed without the runtime.
  expect(transportCall).not.toHaveBeenCalledWith("browser_session_ensure", expect.anything())
})

it("keeps the requested address recoverable before a remote session exists", async () => {
  mockRuntimeStatus = { compiled: false, enabled: false, configured: false, healthy: false }
  const onBackendChange = jest.fn()
  render(
    <RemoteBrowserPreview
      chatSessionId="chat-1"
      workspaceId="workspace-1"
      requestedUrl="https://example.com/requested"
      onBackendChange={onBackendChange}
      createStream={createStream}
    />
  )
  const alert = await screen.findByRole("alert")
  expect(alert).toHaveTextContent("https://example.com/requested")
  fireEvent.click(within(alert).getByRole("button", { name: "browser.actions.openExternal" }))
  expect(openExternal).toHaveBeenCalledWith("https://example.com/requested")
  fireEvent.click(within(alert).getByRole("button", { name: "browser.backend.embedded" }))
  expect(onBackendChange).toHaveBeenCalledWith("embedded")
  mockRuntimeStatus = { compiled: true, enabled: true, configured: true, healthy: true }
  fireEvent.click(within(alert).getByRole("button", { name: "browser.loadError.retry" }))
  await waitFor(() => expect(connect).toHaveBeenCalled())
  expect(navigate).toHaveBeenCalledWith("https://example.com/requested")
})

it("retains one connection with the default stream factory across ordinary renders", async () => {
  const { rerender } = render(
    <RemoteBrowserPreview chatSessionId="chat-1" workspaceId="workspace-1" />
  )
  await waitFor(() => expect(connect).toHaveBeenCalledTimes(1))
  await act(async () => streamOptions?.onState?.("connected"))
  rerender(<RemoteBrowserPreview chatSessionId="chat-1" workspaceId="workspace-1" />)
  fireEvent.change(screen.getByRole("textbox", { name: "browser.url.placeholder" }), {
    target: { value: "https://example.com/draft" },
  })
  expect(
    transportCall.mock.calls.filter(([name]) => name === "browser_session_ensure")
  ).toHaveLength(1)
})

it.each([false, true])(
  "applies changed grants after confirmation and restores the committed address (navigation failure: %s)",
  async (navigationFails) => {
    const user = userEvent.setup()
    const props = {
      chatSessionId: "chat-1",
      workspaceId: "workspace-1",
      requestedUrl: "https://example.com/original",
      createStream,
    }
    const { rerender } = render(<RemoteBrowserPreview {...props} />)
    await waitFor(() => expect(connect).toHaveBeenCalled())
    await act(async () => streamOptions?.onState?.("connected"))
    mockConfiguredGrants = [{ domain: "example.com" }, { domain: "cdn.example.com" }]
    rerender(<RemoteBrowserPreview {...props} />)
    expect(
      transportCall.mock.calls.filter(([name]) => name === "browser_session_ensure")
    ).toHaveLength(1)
    await user.click(screen.getByRole("button", { name: "browser.remote.grants.reconnect" }))
    const dialog = screen.getByRole("alertdialog")
    expect(dialog).toHaveTextContent("browser.remote.grants.ephemeralHint")
    await user.click(within(dialog).getByRole("button", { name: "browser.remote.grants.cancel" }))
    expect(transportCall).not.toHaveBeenCalledWith("browser_session_close", expect.anything())
    let finishClose: () => void = () => {}
    fireEvent.change(screen.getByRole("textbox", { name: "browser.url.placeholder" }), {
      target: { value: "https://unsubmitted.example/" },
    })
    transportCall.mockImplementation((name: string) => {
      if (name === "browser_session_close")
        return new Promise<void>((resolve) => {
          finishClose = resolve
        })
      if (name === "browser_runtime_status") return Promise.resolve(mockRuntimeStatus)
      if (name === "browser_capability") return Promise.resolve({ capabilities: ["browser"] })
      if (name === "browser_session_ensure")
        return Promise.resolve({ id: "browser-2", state: "ready", pages: [], activePageId: null })
      return Promise.resolve(undefined)
    })
    await user.click(screen.getByRole("button", { name: "browser.remote.grants.reconnect" }))
    await user.click(screen.getByRole("button", { name: "browser.remote.grants.confirm" }))
    expect(transportCall).toHaveBeenCalledWith("browser_session_close", {
      browserSessionId: "browser-1",
    })
    expect(
      transportCall.mock.calls.filter(([name]) => name === "browser_session_ensure")
    ).toHaveLength(1)
    if (navigationFails) navigate.mockRejectedValueOnce(new Error("domain_blocked"))
    await act(async () => finishClose())
    await waitFor(() =>
      expect(
        transportCall.mock.calls.filter(([name]) => name === "browser_session_ensure")
      ).toHaveLength(2)
    )
    await waitFor(() => expect(connect).toHaveBeenCalledTimes(2))
    expect(transportCall).toHaveBeenLastCalledWith(
      "browser_session_ensure",
      expect.objectContaining({
        domainGrants: ["example.com", "cdn.example.com"],
      })
    )
    expect(navigate).toHaveBeenLastCalledWith("https://example.com/")
    expect(screen.getByRole("textbox", { name: "browser.url.placeholder" })).toHaveValue(
      navigationFails ? "https://example.com/" : "https://example.com"
    )
  }
)

it("keeps the running profile when permission reconnect follows a changed default profile", async () => {
  mockProfiles = [{ id: "signed-in", selected: true }]
  const user = userEvent.setup()
  const props = { chatSessionId: "chat-1", workspaceId: "workspace-1", createStream }
  const { rerender } = render(<RemoteBrowserPreview {...props} />)
  await waitFor(() => expect(connect).toHaveBeenCalled())
  await act(async () => streamOptions?.onState?.("connected"))
  mockProfiles = [{ id: "another-profile", selected: true }]
  mockConfiguredGrants = [{ domain: "example.com" }, { domain: "cdn.example.com" }]
  rerender(<RemoteBrowserPreview {...props} />)
  await user.click(screen.getByRole("button", { name: "browser.remote.grants.reconnect" }))
  const dialog = screen.getByRole("alertdialog")
  expect(dialog).toHaveTextContent("browser.remote.grants.persistentHint")
  await user.click(within(dialog).getByRole("button", { name: "browser.remote.grants.confirm" }))
  await waitFor(() => expect(connect).toHaveBeenCalledTimes(2))
  expect(transportCall).toHaveBeenCalledWith(
    "browser_session_ensure",
    expect.objectContaining({
      profileId: "signed-in",
      domainGrants: ["example.com", "cdn.example.com"],
    })
  )
  mockProfiles = []
})

it("does not publish an unsubmitted address draft as the page location", async () => {
  const onNavigated = jest.fn()
  render(
    <RemoteBrowserPreview
      chatSessionId="chat-1"
      workspaceId="workspace-1"
      initialUrl="https://example.com/"
      onNavigated={onNavigated}
      createStream={createStream}
    />
  )
  await waitFor(() => expect(connect).toHaveBeenCalled())
  await act(async () => streamOptions?.onState?.("connected"))
  onNavigated.mockClear()
  fireEvent.change(screen.getByRole("textbox", { name: "browser.url.placeholder" }), {
    target: { value: "https://draft.example/" },
  })
  expect(onNavigated).not.toHaveBeenCalled()
})

// The remote preview used to carry a bare recorder section and no console or
// network readout at all; it now shares the pane's single collapsible strip.
it("carries the same collapsible tools strip as the embedded pane", async () => {
  render(
    <RemoteBrowserPreview
      chatSessionId="chat-1"
      workspaceId="workspace-1"
      createStream={createStream}
    />
  )
  const dock = await screen.findByTestId("browser-tools-dock")
  expect(dock).toHaveAttribute("data-expanded", "false")
  fireEvent.click(screen.getByTestId("browser-tools-toggle"))
  expect(screen.getByTestId("remote-browser-recorder")).toBeInTheDocument()
})

it.each([
  [[], "false", "false"],
  [["browser_recording_control"], "true", "false"],
  [["browser_recording_control", "browser_recording_ref"], "true", "true"],
])("offers of the recorder what the runtime has: %j", async (offered, record, replay) => {
  const answer = transportCall.getMockImplementation()
  transportCall.mockImplementation((name: string, ...rest: unknown[]) =>
    name === "browser_capability"
      ? Promise.resolve({ capabilities: ["browser"], operations: offered })
      : answer?.(name, ...rest)
  )
  render(
    <RemoteBrowserPreview
      chatSessionId="chat-1"
      workspaceId="workspace-1"
      createStream={createStream}
    />
  )
  fireEvent.click(await screen.findByTestId("browser-tools-toggle"))
  const recorder = screen.getByTestId("remote-browser-recorder")
  await waitFor(() => expect(recorder).toHaveAttribute("data-record", record))
  expect(recorder).toHaveAttribute("data-replay", replay)
})

/** Connect, arm select mode, and pick the snapshot's button onto the canvas. */
async function pickElement() {
  await waitFor(() => expect(streamOptions).not.toBeNull())
  await act(async () => streamOptions?.onState?.("connected"))
  fireEvent.click(screen.getByRole("button", { name: "browser.actions.selectElement" }))
  const canvas = await paintedCanvas(PICKED, { ...PICKED, sequence: 5 })
  await act(async () => {
    press(canvas, 50, 50)
    await Promise.resolve()
    await Promise.resolve()
  })
  return screen.getByRole("textbox", { name: "browser.comment.title" })
}

// The same keyboard contract and the same outcomes as the embedded pane.
describe("commenting on a remote element", () => {
  it("sends with Ctrl+Enter, confirms, and closes the box", async () => {
    render(
      <RemoteBrowserPreview
        chatSessionId="chat-1"
        workspaceId="workspace-1"
        createStream={createStream}
      />
    )
    const field = await pickElement()
    expect(screen.getByText("browser.comment.hint")).toBeInTheDocument()
    fireEvent.change(field, { target: { value: "Tighten this" } })
    fireEvent.keyDown(field, { key: "Enter", ctrlKey: true })

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("browser.comment.sent"))
    expect(screen.queryByRole("textbox", { name: "browser.comment.title" })).toBeNull()
  })

  it("says why when the comment could not be delivered, and keeps the draft", async () => {
    sendComment.mockResolvedValueOnce(false)
    render(
      <RemoteBrowserPreview
        chatSessionId="chat-1"
        workspaceId="workspace-1"
        createStream={createStream}
      />
    )
    const field = await pickElement()
    fireEvent.change(field, { target: { value: "Tighten this" } })
    fireEvent.click(screen.getByRole("button", { name: "browser.comment.send" }))

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("browser.comment.noSession"))
    expect(screen.getByRole("textbox", { name: "browser.comment.title" })).toHaveValue(
      "Tighten this"
    )
  })

  it("reports a failed send instead of an unhandled rejection", async () => {
    sendComment.mockRejectedValueOnce(new Error("offline"))
    render(
      <RemoteBrowserPreview
        chatSessionId="chat-1"
        workspaceId="workspace-1"
        createStream={createStream}
      />
    )
    const field = await pickElement()
    fireEvent.change(field, { target: { value: "Tighten this" } })
    fireEvent.click(screen.getByRole("button", { name: "browser.comment.send" }))

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("browser.comment.failed"))
  })

  it("dismisses the box on Escape", async () => {
    render(
      <RemoteBrowserPreview
        chatSessionId="chat-1"
        workspaceId="workspace-1"
        createStream={createStream}
      />
    )
    const field = await pickElement()
    fireEvent.keyDown(field, { key: "Escape" })
    expect(screen.queryByRole("textbox", { name: "browser.comment.title" })).toBeNull()
  })
})

// The key existed in no locale, so the badge rendered its own lookup path.
it("labels the connection state in words", async () => {
  render(
    <RemoteBrowserPreview
      chatSessionId="chat-1"
      workspaceId="workspace-1"
      createStream={createStream}
    />
  )
  await waitFor(() => expect(streamOptions).not.toBeNull())
  act(() => streamOptions?.onState?.("reconnecting"))
  expect(screen.getByText("browser.remote.connection.reconnecting")).toBeInTheDocument()
})

// A landscape frame letterboxed in a tall rail: the picture sits in the middle
// band, and a click on its centre is the page's centre, not a point 3/4 down.
it("maps pointer input through the letterbox to page pixels", async () => {
  render(
    <RemoteBrowserPreview
      chatSessionId="chat-1"
      workspaceId="workspace-1"
      createStream={createStream}
    />
  )
  await waitFor(() => expect(streamOptions).not.toBeNull())
  act(() => {
    streamOptions?.onLease?.({ epoch: 1, controller: { kind: "human", id: "device-1" } })
  })
  const canvas = await paintedCanvas(
    { width: 300, height: 600 },
    { width: 1280, height: 720, sequence: 1 }
  )
  press(canvas, 150, 300)
  expect(sendInput).toHaveBeenCalledWith(
    expect.objectContaining({
      payload: expect.objectContaining({ type: "mousePressed", x: 640, y: 360 }),
    })
  )
  fireEvent.pointerUp(canvas, { clientX: 150, clientY: 300 })
  sendInput.mockClear()
  // Above the picture there is no page.
  press(canvas, 150, 100)
  expect(sendInput).not.toHaveBeenCalled()
})

describe("engine switch", () => {
  it("offers the way back to the embedded engine when the host allows it", async () => {
    const onBackendChange = jest.fn()
    render(
      <RemoteBrowserPreview
        chatSessionId="chat-1"
        workspaceId="workspace-1"
        createStream={createStream}
        onBackendChange={onBackendChange}
      />
    )
    await waitFor(() => expect(streamOptions).not.toBeNull())
    const select = within(screen.getByTestId("popover-content")).getByRole("combobox", {
      name: "browser.backend.label",
    })
    expect(select).toHaveValue("remote")
    await selectOption(select, "embedded")
    expect(onBackendChange).toHaveBeenCalledWith("embedded")
  })

  // ADR-0201: the desktop hands in its full four-engine switch instead.
  it("draws the desktop's engine switch in place of the two-way select", async () => {
    render(
      <RemoteBrowserPreview
        chatSessionId="chat-1"
        workspaceId="workspace-1"
        createStream={createStream}
        onBackendChange={jest.fn()}
        backendSwitcher={<div data-testid="desktop-switcher" />}
      />
    )
    await waitFor(() => expect(streamOptions).not.toBeNull())
    const overflow = within(screen.getByTestId("popover-content"))
    expect(overflow.getByTestId("desktop-switcher")).toBeInTheDocument()
    expect(overflow.queryByRole("combobox", { name: "browser.backend.label" })).toBeNull()
  })

  // Off the desktop there is no other engine to go back to.
  it("offers no switch when the host has nothing to switch to", async () => {
    render(
      <RemoteBrowserPreview
        chatSessionId="chat-1"
        workspaceId="workspace-1"
        createStream={createStream}
      />
    )
    await waitFor(() => expect(streamOptions).not.toBeNull())
    expect(screen.queryByRole("combobox", { name: "browser.backend.label" })).toBeNull()
  })
})

it("polls the readouts at full rate only while the dock is open", async () => {
  render(
    <RemoteBrowserPreview
      chatSessionId="chat-1"
      workspaceId="workspace-1"
      createStream={createStream}
    />
  )
  await screen.findByTestId("browser-tools-dock")
  expect(mockDevtoolsPoll?.intervalMs).toBe(6_000)
  const source = mockDevtoolsPoll?.source
  expect(source).toBeDefined()
  fireEvent.click(screen.getByTestId("browser-tools-toggle"))
  expect(mockDevtoolsPoll?.intervalMs).toBe(1_500)
  expect(mockDevtoolsPoll?.source).toBe(source)
})

it("preserves double-click count, strips text on shortcut chords, handles IME and session.failed", async () => {
  render(
    <RemoteBrowserPreview
      chatSessionId="chat-1"
      workspaceId="workspace-1"
      createStream={createStream}
    />
  )
  await waitFor(() => expect(streamOptions).not.toBeNull())
  await act(async () => {
    streamOptions?.onState?.("connected")
    streamOptions?.onLease?.({ epoch: 4, controller: { kind: "human", id: "device-1" } })
  })
  const canvas = await paintedCanvas()
  press(canvas, 400, 300, { detail: 2, shiftKey: true })
  expect(sendInput).toHaveBeenCalledWith(
    expect.objectContaining({
      payload: expect.objectContaining({ type: "mousePressed", clickCount: 2, modifiers: 8 }),
    })
  )

  sendInput.mockClear()
  fireEvent.keyDown(canvas, { key: "c", code: "KeyC", ctrlKey: true })
  await waitFor(() =>
    expect(sendInput).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "key",
        payload: { type: "keyDown", key: "c", code: "KeyC", modifiers: 2 },
      })
    )
  )

  sendInput.mockClear()
  fireEvent.compositionStart(canvas)
  fireEvent.compositionEnd(canvas, { data: "你好" })
  await waitFor(() =>
    expect(sendInput).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "key",
        payload: { type: "char", text: "你好" },
      })
    )
  )

  act(() => {
    streamOptions?.onEvent?.({ kind: "session.failed", sessionId: "browser-1" })
  })
  expect(screen.getByRole("alert")).toBeInTheDocument()
})

it("supports touch tap/drag scrolling, multi-device viewer badge, clipboard paste, and cloud downloads UI", async () => {
  mockToolbarWidth = 1000
  const readText = jest.fn().mockResolvedValue("copied from host")
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { readText },
  })
  transportCall.mockImplementation(async (name: string) => {
    if (name === "browser_runtime_status") return mockRuntimeStatus
    if (name === "browser_capability")
      return {
        capabilities: ["browser"],
        operations: ["browser_download_delete", "browser_download_save"],
      }
    if (name === "browser_session_ensure") {
      return {
        id: "browser-1",
        state: "ready",
        pages: [{ id: "page-1", url: "https://example.com", title: "Example", active: true }],
        activePageId: "page-1",
      }
    }
    if (name === "browser_download_save") {
      return {
        id: "dl-1",
        sessionId: "browser-1",
        filename: "report.pdf",
        size: 2048,
        state: "saved",
      }
    }
    if (name === "browser_download_delete") return { deleted: true, id: "dl-1" }
    return undefined
  })

  render(
    <RemoteBrowserPreview
      chatSessionId="chat-1"
      workspaceId="workspace-1"
      createStream={createStream}
    />
  )
  await waitFor(() => expect(streamOptions).not.toBeNull())
  await act(async () => {
    streamOptions?.onState?.("connected")
    streamOptions?.onLease?.({ epoch: 4, controller: { kind: "human", id: "device-1" } })
    streamOptions?.onViewers?.(2)
  })

  // Multi-device viewer badge
  expect(screen.getByTestId("remote-browser-viewers")).toBeInTheDocument()

  // Touch drag -> mouseWheel & touch tap -> mousePressed + mouseReleased
  const canvas = await paintedCanvas()
  expect(canvas.className).toContain("touch-none")
  sendInput.mockClear()
  fireEvent.pointerDown(canvas, { pointerId: 7, pointerType: "touch", clientX: 200, clientY: 300 })
  fireEvent.pointerMove(canvas, { pointerId: 7, pointerType: "touch", clientX: 200, clientY: 250 })
  fireEvent.pointerUp(canvas, { pointerId: 7, pointerType: "touch", clientX: 200, clientY: 250 })
  await waitFor(() =>
    expect(sendInput).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "mouse",
        payload: expect.objectContaining({ type: "mouseWheel", deltaX: 0, deltaY: 50 }),
      })
    )
  )

  sendInput.mockClear()
  fireEvent.pointerDown(canvas, { pointerId: 8, pointerType: "touch", clientX: 120, clientY: 140 })
  fireEvent.pointerUp(canvas, { pointerId: 8, pointerType: "touch", clientX: 120, clientY: 140 })
  await waitFor(() =>
    expect(sendInput.mock.calls.map(([arg]) => arg.payload.type)).toEqual([
      "mousePressed",
      "mouseReleased",
    ])
  )

  // Clipboard paste button
  sendInput.mockClear()
  fireEvent.click(screen.getByRole("button", { name: "browser.remote.clipboard.paste" }))
  await waitFor(() =>
    expect(sendInput).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "key",
        payload: { type: "char", text: "copied from host" },
      })
    )
  )

  // Cloud downloads live update, save to workspace, and delete
  act(() => {
    streamOptions?.onEvent?.({
      kind: "download.updated",
      download: {
        id: "dl-1",
        sessionId: "browser-1",
        filename: "report.pdf",
        size: 2048,
        state: "quarantined",
      },
    })
  })
  expect(screen.getByTestId("remote-browser-downloads-count")).toHaveTextContent("1")
  expect(screen.getByText("report.pdf")).toBeInTheDocument()

  fireEvent.click(screen.getByRole("button", { name: "browser.remote.downloads.save" }))
  await waitFor(() =>
    expect(transportCall).toHaveBeenCalledWith("browser_download_save", {
      browserSessionId: "browser-1",
      downloadId: "dl-1",
      targetPath: "report.pdf",
    })
  )

  fireEvent.click(screen.getByRole("button", { name: "browser.remote.downloads.delete" }))
  await waitFor(() =>
    expect(transportCall).toHaveBeenCalledWith("browser_download_delete", {
      browserSessionId: "browser-1",
      downloadId: "dl-1",
    })
  )
  await waitFor(() => expect(screen.queryByText("report.pdf")).not.toBeInTheDocument())
})

it("uses the human epoch only on toolbar commands, leaving the chat adapter unchanged", async () => {
  render(<RemoteBrowserPreview chatSessionId="a" workspaceId="w" createStream={createStream} />)
  await waitFor(() => expect(connect).toHaveBeenCalled())
  const [agent, toolbar] = jest
    .mocked(RemoteChromiumEngine)
    .mock.calls.slice(-2)
    .map((args) => args[1]!)
  act(() => streamOptions?.onLease?.({ epoch: 8, controller: { kind: "human", id: "mine" } }))
  for (const op of ["browser_navigate", "browser_switch_page", "browser_set_zoom"]) {
    await toolbar.call(op, { browserSessionId: "browser-1" })
    expect(transportCall).toHaveBeenLastCalledWith(op, {
      browserSessionId: "browser-1",
      humanEpoch: 8,
    })
    await agent.call(op, { browserSessionId: "browser-1" })
    expect(transportCall).toHaveBeenLastCalledWith(op, { browserSessionId: "browser-1" })
  }
})
it("answers the correct page prompt after a stream event", async () => {
  render(<RemoteBrowserPreview chatSessionId="a" workspaceId="w" createStream={createStream} />)
  await waitFor(() => expect(connect).toHaveBeenCalled())
  act(() => {
    streamOptions?.onLease?.({ epoch: 5, controller: { kind: "human", id: "mine" } })
    streamOptions?.onEvent?.({
      kind: "dialog.opened",
      pageId: "page-1",
      dialog: { type: "prompt", message: "Enter a value", defaultValue: "initial" },
    })
  })
  const dialog = await screen.findByRole("alertdialog")
  const prompt = within(dialog).getByRole("textbox")
  expect(prompt).toHaveValue("initial")
  fireEvent.change(prompt, { target: { value: "edited" } })
  fireEvent.click(within(dialog).getByRole("button", { name: "browser.remote.dialog.accept" }))
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull())
  expect(transportCall).toHaveBeenCalledWith("browser_handle_dialog", {
    browserSessionId: "browser-1",
    accept: true,
    pageId: "page-1",
    promptText: "edited",
    humanEpoch: 5,
  })
})

it.each(["first connection", "reconnect"])(
  "restores a pending confirm on %s and lets the owner dismiss it",
  async (phase) => {
    render(<RemoteBrowserPreview chatSessionId="a" workspaceId="w" createStream={createStream} />)
    await waitFor(() => expect(connect).toHaveBeenCalled())
    listPages.mockResolvedValueOnce([
      {
        id: "page-1",
        url: "https://example.com",
        title: "Example",
        active: true,
        dialog: { type: "confirm", message: "Continue?" },
      },
    ])
    await act(async () => {
      if (phase === "reconnect") streamOptions?.onState?.("offline")
      streamOptions?.onState?.("connected")
    })
    const dialog = await screen.findByRole("alertdialog")
    fireEvent.click(within(dialog).getByRole("button", { name: "browser.remote.dialog.dismiss" }))
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull())
    expect(transportCall).toHaveBeenCalledWith("browser_handle_dialog", {
      browserSessionId: "browser-1",
      accept: false,
      pageId: "page-1",
    })
  }
)

it.each(["pointercancel", "lostpointercapture"])(
  "releases the pressed button once on %s",
  async (type) => {
    render(<RemoteBrowserPreview chatSessionId="a" workspaceId="w" createStream={createStream} />)
    await waitFor(() => expect(connect).toHaveBeenCalled())
    act(() => streamOptions?.onLease?.({ epoch: 1, controller: { kind: "human", id: "a" } }))
    const canvas = await paintedCanvas()
    press(canvas, 10, 10, { button: 2, buttons: 2 })
    fireEvent(canvas, new MouseEvent(type, { bubbles: true, button: 0, buttons: 0 }))
    fireEvent(canvas, new MouseEvent("lostpointercapture", { bubbles: true }))
    expect(sendInput.mock.calls.map(([v]) => [v.payload.type, v.payload.button])).toEqual([
      ["mousePressed", "right"],
      ["mouseReleased", "right"],
    ])
  }
)

it("ignores a slow initial page read when a reconnect has a newer dialog", async () => {
  render(<RemoteBrowserPreview chatSessionId="a" workspaceId="w" createStream={createStream} />)
  await waitFor(() => expect(connect).toHaveBeenCalled())
  let release!: () => void
  listPages.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = () => resolve([])
      })
  )
  await act(async () => streamOptions?.onState?.("connected"))
  listPages.mockResolvedValueOnce([
    {
      id: "page-1",
      url: "https://example.com",
      title: "Page",
      active: true,
      dialog: { type: "confirm", message: "New dialog" },
    },
  ])
  await act(async () => {
    streamOptions?.onState?.("offline")
    streamOptions?.onState?.("connected")
  })
  expect(screen.getByRole("alertdialog")).toHaveTextContent("New dialog")
  await act(async () => release())
  expect(screen.getByRole("alertdialog")).toHaveTextContent("New dialog")
})
