/** @jest-environment jsdom */
jest.mock("@/lib/browser/local-client", () => ({
  localBrowser: { onEvent: jest.fn(), rpc: jest.fn() },
}))
const getSession = jest.fn()
jest.mock("@/lib/db/sessions", () => ({ getSession: (id: string) => getSession(id) }))

import {
  selectActivePageTab,
  selectPageTabs,
  useDockTabsStore,
} from "@/stores/artifact/dock-tabs-store"
import { useArtifactDockLayoutStore } from "@/stores/artifact/artifact-dock-layout-store"
import { useChatStore } from "@/stores/chat"

import { openDockPage } from "./dock-pages"
import { port } from "./plugin-page-tabs"

const store = () => useDockTabsStore.getState()
const front = (session = "s1") => selectActivePageTab(store(), session)?.id

beforeEach(() => {
  jest.clearAllMocks()
  getSession.mockImplementation(async (id: string) => (id === "s2" ? { id } : undefined))
  useDockTabsStore.setState({ bySession: {} })
  useArtifactDockLayoutStore.getState().setDockCollapsed(true)
  useChatStore.setState({ activeSessionId: "s1", sessions: {} } as never)
})

describe("tabs of a plugin", () => {
  it("opens a tab of its own next to one with the same address, and shows it", async () => {
    const mine = openDockPage("s1", "http://127.0.0.1:3000/")
    const tab = await port.open("demo", "http://127.0.0.1:3000/")
    expect(tab).toEqual({
      id: expect.any(String),
      chatSessionId: "s1",
      url: "http://127.0.0.1:3000/",
      active: true,
    })
    expect(tab!.id).not.toBe(mine)
    expect(useArtifactDockLayoutStore.getState().dockCollapsed).toBe(false)
  })

  it("finds only its own tabs, in every conversation, and closes only those", async () => {
    const users = openDockPage("s1", "https://user.test/")!
    const others = await port.open("other", "https://other.test/")
    const first = await port.open("demo", "https://a.test/")
    const second = await port.open("demo", "https://b.test/", { chatSessionId: "s2" })
    const own = await port.list("demo")
    expect(new Map(own.map((tab) => [tab.id, tab.chatSessionId]))).toEqual(
      new Map([
        [first!.id, "s1"],
        [second!.id, "s2"],
      ])
    )
    for (const id of [users, others!.id, "unknown"]) {
      await expect(port.close("demo", id)).resolves.toBe(false)
      await expect(port.show("demo", id)).resolves.toBe(false)
    }
    expect(selectPageTabs(store(), "s1")).toHaveLength(3)
    await expect(port.close("demo", first!.id)).resolves.toBe(true)
    expect(selectPageTabs(store(), "s1").map(({ id }) => id)).toEqual([users, others!.id])
  })

  it("lets go of a tab while the user is on another site in it", async () => {
    const tab = await port.open("demo", "http://127.0.0.1:3000/")
    store().updatePageTab("s1", tab!.id, { url: "http://127.0.0.1:3000/deep?x=1" })
    await expect(port.list("demo")).resolves.toEqual([tab])

    store().updatePageTab("s1", tab!.id, { url: "https://bank.test/private" })
    await expect(port.list("demo")).resolves.toEqual([])
    await expect(port.close("demo", tab!.id)).resolves.toBe(false)

    store().updatePageTab("s1", tab!.id, { url: "http://127.0.0.1:3000/callback" })
    await expect(port.close("demo", tab!.id)).resolves.toBe(true)
  })

  it("waits in a conversation that is not on screen", async () => {
    const tab = await port.open("demo", "https://a.test/", { chatSessionId: "s2" })
    expect(front("s2")).toBe(tab!.id)
    expect(useArtifactDockLayoutStore.getState().dockCollapsed).toBe(true)
    await port.show("demo", tab!.id)
    expect(useArtifactDockLayoutStore.getState().dockCollapsed).toBe(true)
  })

  it("opens nothing without a conversation, or for an address that is no web page", async () => {
    await expect(
      port.open("demo", "https://a.test/", { chatSessionId: "gone" })
    ).resolves.toBeNull()
    useChatStore.setState({ activeSessionId: null } as never)
    await expect(port.open("demo", "https://a.test/")).resolves.toBeNull()
    for (const url of ["file:///etc/passwd", "javascript:alert(1)", "a.test", ""]) {
      await expect(port.open("demo", url)).rejects.toThrow(/http or https/)
    }
    expect(store().bySession).toEqual({})
  })

  it("keeps an agent's page out of it", async () => {
    const tab = await port.open("demo", "http://127.0.0.1:3000/", { backend: "embedded" })
    const agents = openDockPage("s1", "http://127.0.0.1:9000/", {
      source: "agent",
      backend: "embedded",
    })
    expect(agents).not.toBe(tab!.id)
    await expect(port.list("demo")).resolves.toEqual([{ ...tab, active: false }])
    await port.show("demo", tab!.id)
    expect(front()).toBe(tab!.id)
  })

  it("finds the tab of a subject", async () => {
    const tab = await port.open("demo", "https://a.test/", { subject: "process-1" })
    await expect(port.find("demo", "process-1")).resolves.toEqual(tab)
    await expect(port.find("demo", "process-2")).resolves.toBeNull()
    await expect(port.find("other", "process-1")).resolves.toBeNull()
  })

  it("tells when a tab is gone, also one that the user closed after leaving the site", async () => {
    const before = await port.open("demo", "https://a.test/")
    const closed: string[] = []
    const stop = port.onClosed("demo", ({ id }) => closed.push(id))
    const after = await port.open("demo", "https://b.test/")
    const other = await port.open("other", "https://c.test/")
    store().updatePageTab("s1", before!.id, { url: "https://elsewhere.test/" })
    expect(closed).toEqual([])
    store().removePageTab("s1", before!.id)
    store().removePageTab("s1", other!.id)
    expect(closed).toEqual([before!.id])
    stop()
    store().removePageTab("s1", after!.id)
    expect(closed).toEqual([before!.id])
  })
})
