/**
 * @jest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react"
import type { PluginMarketplaceSourceRow } from "@/lib/db/plugin-types"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key,
}))
const mockToastError = jest.fn()
jest.mock("sonner", () => ({ toast: { error: (...a: unknown[]) => mockToastError(...a) } }))
jest.mock("@/lib/plugin/package/recommended-marketplace-sources", () => ({
  RECOMMENDED_MARKETPLACE_SOURCES: [
    { repoRef: "acme/official", name: "Official", kind: "first-party" },
  ],
}))

import { useRecommendedSources } from "./use-recommended-sources"

const row = (over: Partial<PluginMarketplaceSourceRow> = {}): PluginMarketplaceSourceRow => ({
  id: "acme/official",
  repoRef: "acme/official",
  name: "acme/official",
  addedAt: 1,
  ...over,
})
const subscribe = jest.fn()
const hook = (sources: PluginMarketplaceSourceRow[], sourcesLoaded = true) =>
  renderHook(() => useRecommendedSources({ sources, sourcesLoaded, subscribe }))

beforeEach(() => {
  mockToastError.mockReset()
  subscribe.mockReset().mockResolvedValue(undefined)
})

describe("useRecommendedSources", () => {
  it.each([
    ["nothing is saved", [], true],
    ["the curated source has not answered", [row()], true],
    ["the curated source answered", [row({ lastSyncedAt: 5 })], false],
    ["the curated source failed", [row({ lastError: "GitHub API 500" })], false],
    ["another source is saved", [row({ id: "b/c", repoRef: "b/c" })], false],
    ["another source is saved beside it", [row(), row({ id: "b/c", repoRef: "b/c" })], false],
  ])("offers a first source: %s", (_case, sources, offered) => {
    expect(hook(sources).result.current.offered).toBe(offered)
  })

  it("makes no offer until the saved sources are read", () => {
    expect(hook([], false).result.current.offered).toBe(false)
  })

  it("is busy from the click until the first read answers", async () => {
    let saved!: () => void
    subscribe.mockReturnValue(new Promise<void>((resolve) => (saved = resolve)))
    const { result } = hook([])
    expect(result.current.busyRef).toBeNull()

    let added!: Promise<void>
    act(() => {
      added = result.current.add("acme/official")
    })
    expect(subscribe).toHaveBeenCalledWith("acme/official")
    expect(result.current.busyRef).toBe("acme/official")
    await act(async () => {
      saved()
      await added
    })
    expect(result.current.busyRef).toBeNull()

    expect(hook([row()]).result.current.busyRef).toBe("acme/official")
    expect(hook([row({ lastSyncedAt: 5 })]).result.current.busyRef).toBeNull()
  })

  it("says why a source could not be added and lets the person try again", async () => {
    subscribe.mockRejectedValue(new Error("storage is full"))
    const { result } = hook([])
    await act(() => result.current.add("acme/official"))
    expect(mockToastError).toHaveBeenCalledWith('addError:{"message":"storage is full"}')
    expect(result.current.busyRef).toBeNull()
  })
})
