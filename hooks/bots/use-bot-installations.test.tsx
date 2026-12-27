/** @jest-environment jsdom */
let mockHost: {
  remote: boolean
  data?: Record<string, unknown>
  loading?: boolean
  failed?: boolean
} = { remote: false }
jest.mock("./use-bot-host-read", () => ({ useBotHostRead: () => mockHost }))

import { renderHook } from "@testing-library/react"

import type { Plugin } from "@cognia/plugin-contract/types/plugin/index"

let liveDeps: unknown[] = []
let liveValue: unknown
jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: (read: () => unknown, deps: unknown[]) => {
    liveDeps = deps
    // The closure is exercised on demand by the tests that care, so a wrong
    // read cannot sit green behind a mock that never calls it.
    lastRead = read
    return liveValue
  },
}))

let lastRead: (() => unknown) | undefined

const loadBotRows = jest.fn(async () => [] as unknown[])
jest.mock("@/lib/bot/console/load-bot-rows", () => ({ loadBotRows: () => loadBotRows() }))

let plugins: Record<string, Plugin> = {}
jest.mock("@/stores/plugin-runtime/plugin-store", () => ({
  usePluginStore: (selector: (state: unknown) => unknown) => selector({ plugins }),
}))

import { enabledPluginKey, useBotInstallations } from "./use-bot-installations"

beforeEach(() => {
  mockHost = { remote: false }
  liveValue = undefined
  liveDeps = []
  lastRead = undefined
  plugins = {}
  loadBotRows.mockReset().mockResolvedValue([])
})

describe("enabledPluginKey", () => {
  it("changes when a plugin is disabled, and not when the load order shuffles", () => {
    const a = { status: "enabled" } as Plugin
    const b = { status: "enabled" } as Plugin
    expect(enabledPluginKey({ a, b })).toBe("a,b")
    expect(enabledPluginKey({ b, a })).toBe("a,b")
    expect(enabledPluginKey({ a, b: { ...b, status: "disabled" } })).toBe("a")
  })
})

describe("useBotInstallations", () => {
  it("re-reads when the enabled plugin set changes, not only when Dexie does", () => {
    // A plugin's definitions live in the registry overlay, which no Dexie
    // query watches. Without this dependency a disabled plugin left its Bots
    // on screen looking healthy.
    plugins = { a: { status: "enabled" } as Plugin }
    renderHook(() => useBotInstallations())
    expect(liveDeps).toEqual(["a"])
  })

  it("reports loading until the first read resolves, distinctly from empty", () => {
    const { result, rerender } = renderHook(() => useBotInstallations())
    expect(result.current.loading).toBe(true)
    expect(result.current.rows).toEqual([])

    liveValue = []
    rerender()
    expect(result.current.loading).toBe(false)
  })

  it("reads the rows of this device's own installations", async () => {
    const rows = [{ id: "boti_1" }]
    loadBotRows.mockResolvedValue(rows)
    renderHook(() => useBotInstallations())

    expect(await lastRead?.()).toEqual(rows)
  })

  it("summarizes the rows it has", () => {
    liveValue = [
      {
        id: "a",
        status: "enabled",
        orphaned: false,
        problems: [],
        triggers: [],
        armedTriggers: 1,
        deadLetters: 0,
      },
      {
        id: "b",
        status: "needs_setup",
        orphaned: false,
        problems: [],
        triggers: [],
        armedTriggers: 0,
        deadLetters: 2,
      },
    ]
    const { result } = renderHook(() => useBotInstallations())
    expect(result.current.summary).toEqual({
      total: 2,
      armed: 1,
      needsAttention: 1,
      deadLetters: 2,
    })
  })
})

it("uses authoritative host configuration rows when paired", () => {
  const rows = [
    {
      id: "host-bot",
      status: "needs_setup",
      problems: [],
      orphaned: false,
      triggers: [],
      armedTriggers: 0,
      deadLetters: 0,
      config: { repository: "owner/repo" },
    },
  ]
  mockHost = { remote: true, loading: false, data: { rows } }
  const { result } = renderHook(() => useBotInstallations())
  expect(result.current.rows).toEqual(rows)
  expect(result.current.summary.total).toBe(1)
})
