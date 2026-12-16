import type { WelcomeNotice } from "@/lib/chat/welcome-notice"

import { useWelcomeNoticeStore } from "./welcome-notice-store"

const notice = (title: string): WelcomeNotice => ({ title, blocksSend: false })
const MODEL = { id: "model", priority: 1000 }

beforeEach(() => {
  useWelcomeNoticeStore.setState({ entries: {} })
})

const entries = () => Object.values(useWelcomeNoticeStore.getState().entries)

describe("useWelcomeNoticeStore", () => {
  it("records a source's notice under its id and priority", () => {
    const n = notice("No model")
    useWelcomeNoticeStore.getState().report(MODEL, "a", n)
    expect(entries()).toEqual([{ id: "model", priority: 1000, notice: n }])
  })

  it("withdraws a source's notice when it reports null", () => {
    useWelcomeNoticeStore.getState().report(MODEL, "a", notice("No model"))
    useWelcomeNoticeStore.getState().report(MODEL, "a", null)
    expect(entries()).toEqual([])
  })

  it("keeps two mounts of one source apart, so one unmounting leaves the other's notice", () => {
    // Two split panes each mount the welcome's module sources.
    const n = notice("Quota")
    useWelcomeNoticeStore.getState().report(MODEL, "pane-1", n)
    useWelcomeNoticeStore.getState().report(MODEL, "pane-2", n)
    useWelcomeNoticeStore.getState().report(MODEL, "pane-1", null)
    expect(entries()).toEqual([{ id: "model", priority: 1000, notice: n }])
  })

  it("leaves the state untouched for a report that changes nothing", () => {
    const n = notice("No model")
    useWelcomeNoticeStore.getState().report(MODEL, "a", n)
    const before = useWelcomeNoticeStore.getState().entries
    useWelcomeNoticeStore.getState().report(MODEL, "a", n)
    expect(useWelcomeNoticeStore.getState().entries).toBe(before)
    // Withdrawing what was never reported is also a no-op.
    useWelcomeNoticeStore.getState().report({ id: "other", priority: 1 }, "a", null)
    expect(useWelcomeNoticeStore.getState().entries).toBe(before)
  })

  it("replaces the entry when the notice or the priority changes", () => {
    const first = notice("No model")
    const second = notice("Still no model")
    useWelcomeNoticeStore.getState().report(MODEL, "a", first)
    useWelcomeNoticeStore.getState().report(MODEL, "a", second)
    expect(entries()).toEqual([{ id: "model", priority: 1000, notice: second }])
    useWelcomeNoticeStore.getState().report({ id: "model", priority: 1 }, "a", second)
    expect(entries()).toEqual([{ id: "model", priority: 1, notice: second }])
  })
})
