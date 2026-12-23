/**
 * @jest-environment jsdom
 */
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { StorageBreakdownCard, type StorageBreakdownCardProps } from "./storage-breakdown-card"
import type { StorageHealth, StorageStats } from "@/lib/storage"

// next-intl is mocked globally in jest.setup (loads real en messages), so
// category labels resolve through settings.data.breakdown.categories.*.

// What this device may clean is `lib/storage`'s decision, tested there.
let cleanable = ["chat", "skill"]
jest.mock("@/components/data/storage/category-cleanup", () => ({
  canCleanCategory: (category: string) => cleanable.includes(category),
}))

function makeStats(overrides: Partial<StorageStats> = {}): StorageStats {
  return {
    total: { used: 1000, quota: 10000, usagePercent: 10 },
    byCategory: [
      { category: "skill", displayName: "Skills", itemCount: 2, totalSize: 400, sources: [] },
      { category: "chat", displayName: "Messages", itemCount: 5, totalSize: 600, sources: [] },
      { category: "vector", displayName: "Vector store", itemCount: 0, totalSize: 0, sources: [] },
    ],
    localStorage: { used: 0 },
    indexedDB: { used: 1000 },
    generatedAt: 0,
    ...overrides,
  }
}

const healthy: StorageHealth = { status: "healthy", usagePercent: 10 }

function renderCard(over: Partial<StorageBreakdownCardProps> = {}) {
  const props: StorageBreakdownCardProps = {
    stats: makeStats(),
    health: healthy,
    isLoading: false,
    formatBytes: (b: number) => `${b}B`,
    onClearCategory: jest.fn(),
    ...over,
  }
  return { ...render(<StorageBreakdownCard {...props} />), props }
}

beforeEach(() => {
  cleanable = ["chat", "skill"]
})

beforeAll(() => {
  Object.assign(
    jest.requireActual("@/i18n/messages/en.json").settings.data,
    jest.requireActual("@/i18n/messages/en/settings/data.json")
  )
})

describe("<StorageBreakdownCard />", () => {
  it("distinguishes an unreadable category from empty storage",()=>{
    renderCard({stats:makeStats({byCategory:[{category:"chat",displayName:"Messages",itemCount:0,totalSize:0,sources:["messages"],incomplete:true}]})})
    expect(screen.getByTestId("storage-category-chat")).toHaveTextContent("Size unavailable")
    expect(screen.queryByText(/0B/)).toBeNull()
    expect(screen.queryByTestId("storage-share-chat")).toBeNull()
    expect(screen.getByTestId("storage-clear-chat")).toBeDisabled()
  })

  it("shows a skeleton while the initial fetch is in flight", () => {
    renderCard({ isLoading: true, stats: null })
    expect(screen.getByTestId("storage-breakdown-card")).toHaveAttribute("aria-busy", "true")
    expect(screen.queryByTestId("storage-category-chat")).toBeNull()
  })

  it("renders non-empty categories largest first, with count, size and share", () => {
    renderCard()
    const rows = screen.getAllByTestId(/^storage-category-/)
    expect(rows.map((r) => r.getAttribute("data-testid"))).toEqual([
      "storage-category-chat",
      "storage-category-skill",
    ])
    expect(screen.queryByTestId("storage-category-vector")).toBeNull()
    const chat = screen.getByTestId("storage-category-chat")
    expect(chat).toHaveTextContent("Messages")
    expect(chat).toHaveTextContent("5 items · 600B")
    expect(screen.getByTestId("storage-share-chat")).toHaveTextContent("60%")
    expect(screen.getByTestId("storage-share-skill")).toHaveTextContent("40%")
  })

  it("summarises the category count and used total in the heading", () => {
    renderCard()
    expect(screen.getByText("2 categories · 1000B")).toBeInTheDocument()
  })

  it("renders the empty copy with the health hint when nothing is stored", () => {
    renderCard({ stats: makeStats({ byCategory: [] }) })
    expect(screen.getByText(/Nothing stored yet/)).toBeInTheDocument()
    expect(screen.getByText(/10% of your quota used/)).toBeInTheDocument()
  })

  it("hands a category to the shared cleanup flow", async () => {
    const { props } = renderCard()
    await userEvent.setup().click(screen.getByTestId("storage-clear-chat"))
    expect(props.onClearCategory).toHaveBeenCalledWith("chat")
  })

  it("offers no cleanup for a category this device may not clean", () => {
    cleanable = ["skill"]
    renderCard()
    expect(screen.queryByTestId("storage-clear-chat")).toBeNull()
    expect(screen.getByTestId("storage-clear-skill")).toBeEnabled()
  })

  it("marks an extrapolated size as approximate", () => {
    renderCard({
      stats: makeStats({
        byCategory: [
          { category: "chat", displayName: "", itemCount: 90, totalSize: 600, sources: [], estimated: true },
        ],
      }),
    })
    expect(screen.getByTestId("storage-category-chat")).toHaveTextContent("90 items · ≈ 600B")
  })

  it("disables the clear buttons while the owner is busy", () => {
    renderCard({ disabled: true })
    expect(screen.getByTestId("storage-clear-chat")).toBeDisabled()
    expect(screen.getByTestId("storage-clear-skill")).toBeDisabled()
  })
})
