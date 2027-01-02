import { useEffect, useState } from "react"
import { act, fireEvent, render, screen } from "@testing-library/react"

import {
  __resetMobileBootForTesting,
  endMobileBootStage,
  markMobileBootSettled,
} from "@/lib/boot/mobile-boot-stages"
import {
  claimConnectionNotice,
  isConnectionNoticeClaimed,
} from "@/lib/runtime/connection-notice-claim"
import { SurfaceAvailabilityBoundary, exitFor } from "./surface-availability-boundary"

let pathname = "/remote-sessions"
let snapshot: Record<string, unknown>

jest.mock("next/navigation", () => ({
  usePathname: () => pathname,
}))

let compact = false
jest.mock("@/hooks/ui/use-compact-layout", () => ({
  useCompactLayout: () => compact,
}))

jest.mock("@/hooks/use-runtime-snapshot", () => ({
  useRuntimeSnapshot: () => snapshot,
}))

const lockAccountMock = jest.fn(async () => {})
jest.mock("@/stores/account/account-store", () => ({
  useAccountStore: { getState: () => ({ lock: lockAccountMock }) },
}))

let platform = "web"
jest.mock("@/hooks/use-platform", () => ({
  usePlatform: () => platform,
}))

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

beforeEach(() => {
  platform = "web"
  compact = false
  pathname = "/remote-sessions"
  snapshot = {
    target: { id: "web-standalone", kind: "standalone", platform: "web" },
    vaultState: "unlocked",
    connectionState: "online",
  }
})

it("returns an explanatory recovery page for a host-only standalone deep link", () => {
  render(
    <SurfaceAvailabilityBoundary>
      <div>browser implementation</div>
    </SurfaceAvailabilityBoundary>
  )

  expect(screen.queryByText("browser implementation")).not.toBeInTheDocument()
  expect(screen.getByText("states.unsupported")).toBeInTheDocument()
  expect(screen.getByRole("link", { name: "pairHost" })).toHaveAttribute("href", "/pair")
})

it("renders the lightweight browser without a paired host", () => {
  pathname = "/browser"
  render(
    <SurfaceAvailabilityBoundary>
      <div>Lightweight preview</div>
    </SurfaceAvailabilityBoundary>
  )
  expect(screen.getByText("Lightweight preview")).toBeVisible()
  expect(screen.queryByRole("link", { name: "pairHost" })).not.toBeInTheDocument()
})

it("names the page it is standing in for", () => {
  // The state line is generic; the page name is what the reader clicked.
  pathname = "/source-control"
  render(
    <SurfaceAvailabilityBoundary>
      <div>scm implementation</div>
    </SurfaceAvailabilityBoundary>
  )
  expect(screen.getByTestId("surface-unavailable-name")).toHaveTextContent("sourceControl")
})

it("lets the recovery page claim the whole content slot", () => {
  // The shell hands routes a flex-row slot. A `<main>` that neither grows nor
  // spans it shrinks to its own max-width and hugs the left edge, which is how
  // /performance ended up showing a narrow column against an empty page.
  render(
    <SurfaceAvailabilityBoundary>
      <div>browser implementation</div>
    </SurfaceAvailabilityBoundary>
  )

  const main = screen.getByRole("main")
  expect(main).toHaveClass("flex-1", "w-full")
})

it("sends a blocked /me sub-page back to /me, not into chat", () => {
  // The boundary replaces the whole route, page chrome included, so /me/terminal
  // lost its back arrow. The only exit left was a button that dropped the reader
  // into chat, one level past where they came from.
  pathname = "/me/terminal"
  render(
    <SurfaceAvailabilityBoundary>
      <div>terminal implementation</div>
    </SurfaceAvailabilityBoundary>
  )

  expect(screen.queryByText("terminal implementation")).not.toBeInTheDocument()
  expect(screen.getByRole("link", { name: "back" })).toHaveAttribute("href", "/me")
  expect(screen.queryByRole("link", { name: "backToChat" })).not.toBeInTheDocument()
})

it("still offers chat as the exit from a top-level capability route", () => {
  render(
    <SurfaceAvailabilityBoundary>
      <div>browser implementation</div>
    </SurfaceAvailabilityBoundary>
  )
  expect(screen.getByRole("link", { name: "backToChat" })).toHaveAttribute("href", "/")
})

it("on the phone shell, sends a hub-opened screen back to its hub, not into chat", () => {
  // Source Control is opened from Me; "Back to chat" dropped the reader into
  // a tab they never came from while the bar lit Me.
  compact = true
  pathname = "/source-control"
  render(
    <SurfaceAvailabilityBoundary>
      <div>scm implementation</div>
    </SurfaceAvailabilityBoundary>
  )
  expect(screen.getByRole("link", { name: "back" })).toHaveAttribute("href", "/me")
  expect(screen.queryByRole("link", { name: "backToChat" })).not.toBeInTheDocument()
})

describe("exitFor", () => {
  it("keeps chat as the desktop exit for top-level routes", () => {
    expect(exitFor("/source-control", false)).toEqual({ href: "/", label: "backToChat" })
  })
  it("keeps chat for routes the Chat tab owns on the phone", () => {
    expect(exitFor("/browser", true)).toEqual({ href: "/", label: "backToChat" })
  })
  it("sends a Discover-owned screen back to Discover on the phone", () => {
    expect(exitFor("/twin", true)).toEqual({ href: "/discover", label: "back" })
  })
  it("sends /me sub-pages to /me everywhere", () => {
    expect(exitFor("/me/terminal", false)).toEqual({ href: "/me", label: "back" })
  })
  // A blocked hub is its own tab's href; an exit to itself goes nowhere.
  it("never links a blocked hub back to itself", () => {
    for (const hub of ["/me", "/discover", "/workflows"]) {
      expect(exitFor(hub, true)).toEqual({ href: "/", label: "backToChat" })
    }
  })
})

it("keeps the standalone plugin library fully available without a read-only banner", () => {
  pathname = "/plugins"

  render(
    <SurfaceAvailabilityBoundary>
      <div>plugin library</div>
    </SurfaceAvailabilityBoundary>
  )

  expect(screen.queryByRole("status")).not.toBeInTheDocument()
  expect(screen.getByText("plugin library")).toBeInTheDocument()
})

it("keeps cached Companion content visible with an explicit read-only banner", () => {
  pathname = "/workflows/runs"
  snapshot = {
    target: {
      id: "companion-studio",
      kind: "companion",
      hostKind: "desktop",
      platform: "web",
    },
    vaultState: "unlocked",
    connectionState: "offline",
  }
  render(
    <SurfaceAvailabilityBoundary>
      <div>cached runs</div>
    </SurfaceAvailabilityBoundary>
  )

  // One line: the state, what it means here, the way back.
  expect(screen.getByRole("status")).toHaveTextContent("band.hostOffline · band.cacheOnly")
  expect(screen.getByTestId("surface-read-only-recovery")).toHaveAttribute(
    "href",
    "/pair?mode=recover&state=offline"
  )
  expect(screen.getByText("cached runs")).toBeInTheDocument()
})

it("leaves the read-only report to a route notice that claims the connection", () => {
  pathname = "/workflows/runs"
  snapshot = {
    target: {
      id: "companion-studio",
      kind: "companion",
      hostKind: "desktop",
      platform: "web",
    },
    vaultState: "unlocked",
    connectionState: "offline",
  }
  const release = claimConnectionNotice()
  try {
    render(
      <SurfaceAvailabilityBoundary>
        <div>cached runs</div>
      </SurfaceAvailabilityBoundary>
    )
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    expect(screen.getByText("cached runs")).toBeInTheDocument()
  } finally {
    act(release)
  }
})

// The claimant lives INSIDE this boundary (the chat's strip). If the claim
// changed the tree shape, the route would remount, the claimant would release,
// and the shape would flip back — "Maximum update depth exceeded".
it("does not remount the route when the connection claim toggles", () => {
  pathname = "/workflows/runs"
  snapshot = {
    target: {
      id: "companion-studio",
      kind: "companion",
      hostKind: "desktop",
      platform: "web",
    },
    vaultState: "unlocked",
    connectionState: "offline",
  }
  let mounts = 0
  function Route() {
    useEffect(() => {
      mounts += 1
    }, [])
    return <div>cached runs</div>
  }
  render(
    <SurfaceAvailabilityBoundary>
      <Route />
    </SurfaceAvailabilityBoundary>
  )
  expect(screen.getByRole("status")).toBeInTheDocument()
  let release!: () => void
  act(() => {
    release = claimConnectionNotice()
  })
  expect(screen.queryByRole("status")).not.toBeInTheDocument()
  act(() => release())
  expect(screen.getByRole("status")).toBeInTheDocument()
  expect(mounts).toBe(1)
})

it("does not intercept internal window routes", () => {
  pathname = "/pet-overlay"
  render(
    <SurfaceAvailabilityBoundary>
      <div>window harness</div>
    </SurfaceAvailabilityBoundary>
  )
  expect(screen.getByText("window harness")).toBeInTheDocument()
})

it.each(["left", "right"])(
  "keeps the %s offline sidebar beside the conversation below the notice",
  (side) => {
    pathname = "/"
    snapshot = {
      target: { id: "companion-studio", kind: "companion", hostKind: "desktop", platform: "web" },
      vaultState: "unlocked",
      connectionState: "offline",
    }
    render(
      <SurfaceAvailabilityBoundary>
        {side === "left" && <aside>Conversation sidebar</aside>}
        <main>Cached conversation</main>
        {side === "right" && <aside>Conversation sidebar</aside>}
      </SurfaceAvailabilityBoundary>
    )

    const sidebar = screen.getByRole("complementary")
    const contentRow = sidebar.parentElement!
    expect(screen.getByRole("main").parentElement).toBe(contentRow)
    expect(contentRow).toHaveClass("flex", "min-h-0", "min-w-0", "flex-1")
    expect(contentRow).not.toHaveClass("flex-col")
    expect(contentRow).not.toContainElement(screen.getByRole("status"))
  }
)

it.each([
  { vaultState: "unavailable", state: "requires-pairing", recovery: "pairHost", href: "/pair" },
  {
    vaultState: "unlocked",
    host: { compatible: false },
    state: "incompatible",
    recovery: "diagnose",
    href: "/me/diagnostics",
  },
])(
  "preserves $state recovery instead of rendering cached content",
  ({ state, recovery, href, ...runtime }) => {
    pathname = "/"
    snapshot = {
      target: { id: "companion-studio", kind: "companion", hostKind: "desktop", platform: "web" },
      connectionState: "offline",
      ...runtime,
    }
    render(
      <SurfaceAvailabilityBoundary>
        <div>Cached conversation</div>
      </SurfaceAvailabilityBoundary>
    )
    expect(screen.queryByText("Cached conversation")).not.toBeInTheDocument()
    expect(screen.getByText(`states.${state}`)).toBeInTheDocument()
    expect(screen.getByRole("link", { name: recovery })).toHaveAttribute("href", href)
  }
)

/**
 * The browser Vault is the local account's key, opened only by the account
 * lock screen. The recovery used to link `/me/profile`, which has no unlock
 * control and was itself blocked by `requires-unlock`. It now relocks the
 * account, and `AccountGate` swaps the app for the unlock screen.
 */
describe("a locked Vault", () => {
  beforeEach(() => {
    pathname = "/"
    snapshot = {
      target: { id: "companion-studio", kind: "companion", hostKind: "desktop", platform: "web" },
      vaultState: "locked",
      connectionState: "offline",
    }
    lockAccountMock.mockClear()
  })

  it("offers the account unlock instead of a page that cannot unlock anything", () => {
    render(
      <SurfaceAvailabilityBoundary>
        <div>Cached conversation</div>
      </SurfaceAvailabilityBoundary>
    )
    expect(screen.queryByText("Cached conversation")).not.toBeInTheDocument()
    expect(screen.getByText("states.requires-unlock")).toBeInTheDocument()
    expect(screen.queryByRole("link", { name: "unlockVault" })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "unlockVault" }))
    expect(lockAccountMock).toHaveBeenCalledTimes(1)
  })

  it("never sends the reader to /me/profile for it", () => {
    render(
      <SurfaceAvailabilityBoundary>
        <div>Cached conversation</div>
      </SurfaceAvailabilityBoundary>
    )
    for (const link of screen.getAllByRole("link")) {
      expect(link).not.toHaveAttribute("href", "/me/profile")
    }
  })
})

it("keeps non-cacheable offline routes behind their recovery page", () => {
  pathname = "/remote-sessions"
  snapshot = {
    target: { id: "companion-studio", kind: "companion", hostKind: "desktop", platform: "web" },
    vaultState: "unlocked",
    connectionState: "offline",
  }
  render(
    <SurfaceAvailabilityBoundary>
      <div>Remote sessions</div>
    </SurfaceAvailabilityBoundary>
  )
  expect(screen.queryByText("Remote sessions")).not.toBeInTheDocument()
  expect(screen.getByText("states.offline")).toBeInTheDocument()
  // The connection screen, then the way out. An offline page used to offer
  // only the way out.
  expect(screen.getByRole("link", { name: "connectionSettings" })).toHaveAttribute(
    "href",
    "/pair?mode=recover&state=offline"
  )
  expect(screen.getAllByRole("link")).toHaveLength(2)
})

const offlineCompanion = (connectionState: "offline" | "connecting" = "offline") => ({
  target: { id: "companion-studio", kind: "companion", hostKind: "desktop", platform: "mobile" },
  vaultState: "unlocked",
  connectionState,
})

describe("while the phone selects a target", () => {
  beforeEach(() => {
    __resetMobileBootForTesting()
    platform = "mobile"
    compact = true
    snapshot = { target: null, vaultState: "unavailable", connectionState: "offline" }
  })

  it("offers pairing if the phone is unpaired", () => {
    render(<SurfaceAvailabilityBoundary>Session list</SurfaceAvailabilityBoundary>)
    expect(screen.queryByRole("link", { name: "pairHost" })).not.toBeInTheDocument()
    act(() => {
      endMobileBootStage("companion", { detail: "unpaired" })
      markMobileBootSettled()
    })
    expect(screen.getByRole("link", { name: "pairHost" })).toHaveAttribute("href", "/pair")
    expect(screen.queryByText("Session list")).not.toBeInTheDocument()
  })

  it("offers a reload if target selection failed before checking the pairing", () => {
    pathname = "/files"
    endMobileBootStage("companion", { status: "failed", detail: "unavailable" })
    markMobileBootSettled()
    render(<SurfaceAvailabilityBoundary>Files</SurfaceAvailabilityBoundary>)
    expect(screen.getByRole("alert")).toHaveTextContent("title")
    expect(screen.getByRole("button", { name: "reload" })).toBeEnabled()
    expect(screen.queryByRole("link", { name: "pairHost" })).not.toBeInTheDocument()
    expect(screen.queryByText("Files")).not.toBeInTheDocument()
  })

  it("mounts remote controls for the first time when the Host can answer", () => {
    const mounted = jest.fn()
    function Sessions() {
      useEffect(() => {
        mounted()
      }, [])
      return <button>Open session</button>
    }
    const route = () => (
      <SurfaceAvailabilityBoundary>
        <Sessions />
      </SurfaceAvailabilityBoundary>
    )
    const { rerender } = render(route())
    expect(mounted).not.toHaveBeenCalled()
    snapshot = offlineCompanion("connecting")
    rerender(route())
    expect(screen.getByText("states.connecting")).toBeVisible()
    expect(mounted).not.toHaveBeenCalled()
    snapshot = { ...offlineCompanion(), connectionState: "online" }
    rerender(route())
    expect(screen.getByRole("button", { name: "Open session" })).toBeVisible()
    expect(mounted).toHaveBeenCalledTimes(1)
  })

  it("waits for the Files target but needs no Host for standalone files", () => {
    pathname = "/files"
    const route = () => (
      <SurfaceAvailabilityBoundary>
        <div>Files</div>
      </SurfaceAvailabilityBoundary>
    )
    const { rerender } = render(route())
    expect(screen.queryByText("Files")).not.toBeInTheDocument()
    snapshot.target = { id: "mobile-standalone", kind: "standalone", platform: "mobile" }
    rerender(route())
    expect(screen.getByText("Files")).toBeVisible()
  })

  it.each(["/pair", "/me", "/workflows"])("keeps %s reachable", (route) => {
    pathname = route
    render(<SurfaceAvailabilityBoundary>Page content</SurfaceAvailabilityBoundary>)
    expect(screen.getByText("Page content")).toBeVisible()
  })

  it.each(["web", "tauri"])("keeps the %s shell independent of mobile boot", (shell) => {
    platform = shell
    render(<SurfaceAvailabilityBoundary>Session list</SurfaceAvailabilityBoundary>)
    expect(screen.getByText("Session list")).toBeVisible()
  })
})

it("says it is reconnecting, not that the Host is gone, while the link re-dials", () => {
  pathname = "/remote-sessions"
  snapshot = offlineCompanion("connecting")
  render(
    <SurfaceAvailabilityBoundary>
      <div>Remote sessions</div>
    </SurfaceAvailabilityBoundary>
  )
  expect(screen.getByTestId("surface-unavailable")).toHaveAttribute("data-state", "connecting")
  expect(screen.getByText("states.connecting")).toBeInTheDocument()
})

/**
 * The shell banner said "Reconnecting…" above a page saying "Host offline".
 * The blocked page is the connection report for its route, so it claims it.
 */
it("claims the connection report while an offline page stands in for the route", () => {
  pathname = "/remote-sessions"
  snapshot = offlineCompanion()
  const { unmount } = render(
    <SurfaceAvailabilityBoundary>
      <div>Remote sessions</div>
    </SurfaceAvailabilityBoundary>
  )
  expect(isConnectionNoticeClaimed()).toBe(true)
  unmount()
  expect(isConnectionNoticeClaimed()).toBe(false)
})

it("does not claim the connection for a page blocked for another reason", () => {
  render(
    <SurfaceAvailabilityBoundary>
      <div>browser implementation</div>
    </SurfaceAvailabilityBoundary>
  )
  expect(screen.getByText("states.unsupported")).toBeInTheDocument()
  expect(isConnectionNoticeClaimed()).toBe(false)
})

/**
 * The phone's `OfflineBanner` is the one connection report and already says
 * "cached data only" on its own line; this band repeated it one row lower.
 */
it("leaves the cache fallback to the shell banner on the compact shell", () => {
  compact = true
  pathname = "/workflows"
  snapshot = offlineCompanion("connecting")
  render(
    <SurfaceAvailabilityBoundary>
      <div>workflow list</div>
    </SurfaceAvailabilityBoundary>
  )
  expect(screen.queryByRole("status")).not.toBeInTheDocument()
  expect(screen.getByText("workflow list")).toBeInTheDocument()
})

it("keeps a read-only reason that is not about the connection on the compact shell", () => {
  compact = true
  pathname = "/logs"
  snapshot = {
    target: { id: "web-standalone", kind: "standalone", platform: "web" },
    vaultState: "unlocked",
    connectionState: "online",
  }
  render(
    <SurfaceAvailabilityBoundary>
      <div>logs</div>
    </SurfaceAvailabilityBoundary>
  )
  expect(screen.getByRole("status")).toHaveTextContent(
    "band.readOnly · reasons.operation-unavailable"
  )
})

/**
 * A compact route that scrolls as a document sits in a block column. The
 * desktop's flex row shrank its page to its content's width — the workflow
 * list stopped at ~80% of the phone screen while the Host was offline.
 */
it("gives a document-scrolling compact route a block slot, not a flex row", () => {
  compact = true
  pathname = "/workflows"
  snapshot = offlineCompanion()
  render(
    <SurfaceAvailabilityBoundary>
      <div>workflow list</div>
    </SurfaceAvailabilityBoundary>
  )
  const slot = screen.getByTestId("surface-slot")
  expect(slot).toHaveClass("min-w-0", "flex-1")
  expect(slot).not.toHaveClass("flex")
  // Not a scroll container: sticky headers inside measure against the page.
  expect(slot).not.toHaveClass("overflow-hidden")
})

it("keeps the stretching row for a compact route that owns the viewport", () => {
  compact = true
  pathname = "/"
  snapshot = offlineCompanion()
  render(
    <SurfaceAvailabilityBoundary>
      <div>chat</div>
    </SurfaceAvailabilityBoundary>
  )
  expect(screen.getByTestId("surface-slot")).toHaveClass("flex", "overflow-hidden")
})

it("lets the hub of settings render while its Host reconnects", () => {
  compact = true
  pathname = "/me"
  snapshot = offlineCompanion("connecting")
  render(
    <SurfaceAvailabilityBoundary>
      <div>me hub</div>
    </SurfaceAvailabilityBoundary>
  )
  expect(screen.getByText("me hub")).toBeInTheDocument()
  expect(screen.queryByTestId("surface-unavailable")).not.toBeInTheDocument()
})

describe("a paired device that holds no Host capability (ADR-0245 restricted device)", () => {
  beforeEach(() => {
    pathname = "/"
    snapshot = {
      target: { id: "companion-studio", kind: "companion", hostKind: "desktop", platform: "web" },
      vaultState: "unlocked",
      connectionState: "online",
      host: { compatible: true, operations: ["session_list"], grants: [] },
    }
  })

  it("explains the page instead of rendering it and sends the reader to its granted workspaces", () => {
    render(
      <SurfaceAvailabilityBoundary>
        <div>chat implementation</div>
      </SurfaceAvailabilityBoundary>
    )
    expect(screen.queryByText("chat implementation")).not.toBeInTheDocument()
    expect(screen.getByText("reasons.no-host-grants")).toBeInTheDocument()
    expect(screen.getByRole("link", { name: "openGrantedWorkspaces" })).toHaveAttribute(
      "href",
      "/devices/granted-workspaces"
    )
  })

  it("does not offer a way back to chat, which it cannot use either", () => {
    pathname = "/workflows"
    render(
      <SurfaceAvailabilityBoundary>
        <div>workflows implementation</div>
      </SurfaceAvailabilityBoundary>
    )
    expect(screen.getByText("reasons.no-host-grants")).toBeInTheDocument()
    expect(screen.queryByRole("link", { name: "backToChat" })).not.toBeInTheDocument()
    expect(screen.queryByRole("link", { name: "diagnose" })).not.toBeInTheDocument()
  })

  it("keeps an exit to a hub it can use", () => {
    compact = true
    pathname = "/source-control"
    render(
      <SurfaceAvailabilityBoundary>
        <div>scm implementation</div>
      </SurfaceAvailabilityBoundary>
    )
    expect(screen.getByRole("link", { name: "back" })).toHaveAttribute("href", "/me")
  })

  it("renders the granted workspaces page itself", () => {
    pathname = "/devices/granted-workspaces"
    render(
      <SurfaceAvailabilityBoundary>
        <div>granted workspaces</div>
      </SurfaceAvailabilityBoundary>
    )
    expect(screen.getByText("granted workspaces")).toBeInTheDocument()
  })
})

/**
 * What a person typed lives in the route. A connection that drops and returns
 * used to build the whole page again, and an environment that was not saved yet
 * was gone.
 */
describe("a route while its Host goes away and comes back", () => {
  const companion = (connectionState: string, id = "companion-studio") => ({
    target: { id, kind: "companion", hostKind: "desktop", platform: "web" },
    vaultState: "unlocked",
    connectionState,
  })

  function Editor() {
    const [text, setText] = useState("")
    return <input aria-label="name" value={text} onChange={(e) => setText(e.target.value)} />
  }

  const boundary = () => (
    <SurfaceAvailabilityBoundary>
      <Editor />
    </SurfaceAvailabilityBoundary>
  )

  function open(first: Record<string, unknown>) {
    snapshot = first
    const { rerender } = render(boundary())
    return {
      now(next: Record<string, unknown>) {
        snapshot = next
        rerender(boundary())
      },
      type: (value: string) =>
        fireEvent.change(screen.getByLabelText("name"), { target: { value } }),
      typed: () => (screen.getByLabelText("name") as HTMLInputElement).value,
    }
  }

  beforeEach(() => {
    pathname = "/workspace"
  })

  it.each([false, true])("keeps unsaved input (compact: %s)", (isCompact) => {
    compact = isCompact
    const page = open(companion("online"))
    page.type("Alpha")
    page.now(companion("connecting"))
    expect(page.typed()).toBe("Alpha")
    page.now(companion("offline"))
    expect(page.typed()).toBe("Alpha")
    page.now(companion("online"))
    expect(page.typed()).toBe("Alpha")
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
  })

  it("keeps it through a second loss", () => {
    const page = open(companion("online"))
    page.now(companion("connecting"))
    page.now(companion("online"))
    page.type("Alpha")
    page.now(companion("connecting"))
    page.now(companion("online"))
    expect(page.typed()).toBe("Alpha")
  })

  it("builds a page again that was opened without the Host", () => {
    // Its first reads had no answer, and most pages read once.
    const page = open(companion("connecting"))
    page.type("typed too early")
    page.now(companion("online"))
    expect(page.typed()).toBe("")
  })

  it("builds the page again when another Host answers", () => {
    const page = open(companion("online"))
    page.type("Alpha")
    page.now(companion("connecting", "web-companion"))
    page.now(companion("online", "companion-laptop"))
    expect(page.typed()).toBe("")
  })

  it("asks the page that is open, not the one before it", () => {
    const page = open(companion("online"))
    page.now(companion("connecting"))
    pathname = "/issues"
    page.now(companion("connecting"))
    page.type("typed too early")
    page.now(companion("online"))
    expect(page.typed()).toBe("")
  })

  it("leaves a page alone that needs no Host while one is being paired", () => {
    pathname = "/pair"
    const page = open({
      target: { id: "web-standalone", kind: "standalone", platform: "web" },
      vaultState: "unlocked",
      connectionState: "online",
    })
    page.type("cgnp4|")
    page.now(companion("connecting", "web-companion"))
    page.now(companion("online"))
    expect(page.typed()).toBe("cgnp4|")
  })

  it("adds no box around the route while the Host answers", () => {
    open(companion("online"))
    const slot = screen.getByTestId("surface-slot")
    expect(slot).toHaveClass("contents", { exact: true })
    expect(slot.parentElement).toHaveClass("contents", { exact: true })
  })
})
