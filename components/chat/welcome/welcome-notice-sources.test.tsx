/** @jest-environment jsdom */
import { act, render, waitFor } from "@testing-library/react"
import { useMemo } from "react"

import type { WelcomeNotice } from "@/lib/chat/welcome-notice"
import type { UiModuleManifest } from "@/lib/modules/manifest-types"
import { useWelcomeNotice } from "@/hooks/chat/use-welcome-notice"
import { useWelcomeNoticeStore } from "@/stores/chat/welcome-notice-store"

jest.mock("@cognia/logging", () => ({ loggers: { ui: { error: jest.fn() } } }))

import { activeUiModules } from "@/components/modules/registry"
import {
  ModuleWelcomeNoticeSources,
  __resetModuleWelcomeNoticesForTests,
  moduleWelcomeNoticeEntries,
} from "./welcome-notice-sources"

function source(title: string) {
  return async () => ({
    default: function Source() {
      const notice = useMemo<WelcomeNotice>(() => ({ title, blocksSend: false }), [])
      useWelcomeNotice(notice)
      return null
    },
  })
}

const zeta = {
  id: "zeta",
  welcomeNotices: [{ id: "review", priority: 40, load: source("Review waiting") }],
} as unknown as UiModuleManifest
const alpha = {
  id: "alpha",
  welcomeNotices: [
    { id: "first", priority: 10, load: source("Alpha first") },
    { id: "second", priority: 20, load: source("Alpha second") },
  ],
} as unknown as UiModuleManifest
const silent = { id: "silent" } as unknown as UiModuleManifest

beforeEach(() => {
  __resetModuleWelcomeNoticesForTests()
  useWelcomeNoticeStore.setState({ entries: {} })
})

const queued = () =>
  Object.values(useWelcomeNoticeStore.getState().entries)
    .map((entry) => `${entry.id}@${entry.priority}:${entry.notice.title}`)
    .sort()

describe("moduleWelcomeNoticeEntries", () => {
  it("lists sources in module id order, then manifest order, under <module>:<id>", () => {
    const entries = moduleWelcomeNoticeEntries([zeta, silent, alpha])
    expect(entries.map(({ key, module, priority }) => ({ key, module, priority }))).toEqual([
      { key: "alpha:first", module: "alpha", priority: 10 },
      { key: "alpha:second", module: "alpha", priority: 20 },
      { key: "zeta:review", module: "zeta", priority: 40 },
    ])
  })

  it("loads each source once, however often the welcome renders", () => {
    const first = moduleWelcomeNoticeEntries([zeta])[0]!.Component
    expect(moduleWelcomeNoticeEntries([zeta])[0]!.Component).toBe(first)
  })

  it("replaces the cached lazy component when a manifest swaps its loader", () => {
    const first = moduleWelcomeNoticeEntries([zeta])[0]!.Component
    const updated = {
      id: "zeta",
      welcomeNotices: [{ id: "review", priority: 40, load: source("Review updated") }],
    } as unknown as UiModuleManifest
    expect(moduleWelcomeNoticeEntries([updated])[0]!.Component).not.toBe(first)
  })

  it("reads the active modules by default, so an experimental module adds nothing", () => {
    const active = new Set(activeUiModules().map((manifest) => manifest.id))
    for (const entry of moduleWelcomeNoticeEntries()) expect(active.has(entry.module)).toBe(true)
  })
})

describe("ModuleWelcomeNoticeSources", () => {
  it("mounts each source in the scope its manifest declared, and withdraws on unmount", async () => {
    const { unmount } = render(<ModuleWelcomeNoticeSources modules={[zeta, alpha]} />)
    await waitFor(() =>
      expect(queued()).toEqual([
        "alpha:first@10:Alpha first",
        "alpha:second@20:Alpha second",
        "zeta:review@40:Review waiting",
      ])
    )
    act(() => unmount())
    expect(queued()).toEqual([])
  })

  it("keeps the other sources when one fails to load", async () => {
    const spy = jest.spyOn(console, "error").mockImplementation(() => {})
    try {
      const broken = {
        id: "broken",
        welcomeNotices: [
          { id: "x", priority: 5, load: () => Promise.reject(new Error("chunk failed")) },
        ],
      } as unknown as UiModuleManifest
      render(<ModuleWelcomeNoticeSources modules={[broken, zeta]} />)
      await waitFor(() => expect(queued()).toEqual(["zeta:review@40:Review waiting"]))
    } finally {
      spy.mockRestore()
    }
  })
})
