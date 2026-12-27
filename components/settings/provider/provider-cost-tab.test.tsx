/** @jest-environment jsdom */

import { setupDbTestFixture } from "@/lib/db/test-fixture"

import { fireEvent, render, screen, within } from "@testing-library/react"
import type { CustomProviderSettings, UserProviderSettings } from "@cognia/provider-types/provider"

import providers from "@/i18n/messages/en/providers.json"
import { localDayString } from "@/lib/db/provider-cost-daily"
import { getDb } from "@/lib/db/schema"
import { useSettingsStore } from "@/stores/settings"

import { ProviderCostTab } from "./provider-cost-tab"

const strings = providers.costTab

const gateway: UserProviderSettings = {
  providerId: "gw",
  enabled: true,
  defaultModel: "",
  discoveredModels: [
    {
      id: "paid",
      name: "Paid",
      pricing: { promptPer1M: 0.075, completionPer1M: 10, batchInputPer1M: 0 },
    },
    { id: "free", name: "Free model", pricing: { promptPer1M: 0, completionPer1M: 0 } },
    { id: "unpriced", name: "Unpriced" },
  ],
}
const relay = {
  id: "relay",
  name: "Relay",
  isCustom: true,
  customModels: ["mine"],
  customModelMetadata: {
    mine: { id: "mine", name: "Mine", pricing: { promptPer1M: 1, completionPer1M: 2 } },
  },
} as unknown as CustomProviderSettings

const used = (
  providerId: string,
  modelId: string,
  daysAgo: number,
  usage: { requests: number; input?: number; output?: number; cost?: number }
) => {
  const day = localDayString(Date.now() - daysAgo * 86_400_000)
  return getDb().providerCostDaily.put({
    id: `${day}|${providerId}|${modelId}`,
    day,
    providerId,
    modelId,
    totalCostUsd: usage.cost ?? 0,
    requestCount: usage.requests,
    ...(usage.input === undefined ? {} : { inputTokens: usage.input }),
    ...(usage.output === undefined ? {} : { outputTokens: usage.output }),
    updatedAt: 1,
  })
}

/** The figure on an overview card, by its label. */
const card = (label: string) =>
  screen
    .getAllByText(label)
    .map((node) => node.previousElementSibling?.textContent)
    .find(Boolean)
const tableRow = (modelId: string) => screen.getByText(modelId).closest("tr")!
const cells = (modelId: string) =>
  within(tableRow(modelId))
    .getAllByRole("cell")
    .slice(1)
    .map((cell) => cell.textContent)

const settingsBefore = useSettingsStore.getState()
const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(async () => {
  await restoreDb()
  useSettingsStore.setState({
    settings: { providerSettings: { gw: gateway }, customProviders: [relay] } as never,
  })
})
afterAll(() => useSettingsStore.setState(settingsBefore, true))

describe("ProviderCostTab", () => {
  it("says there is nothing for a provider only others were used", async () => {
    await used("other", "x", 0, { requests: 1, cost: 1 })
    render(<ProviderCostTab providerId="gw" />)
    expect(await screen.findByText(strings.emptyTitle)).toBeInTheDocument()
    expect(screen.queryByRole("table")).not.toBeInTheDocument()
  })

  it("adds up the days of each model", async () => {
    await used("gw", "paid", 0, { requests: 30, input: 300_000, output: 50_000, cost: 1.5 })
    await used("gw", "paid", 3, { requests: 70, input: 200_000, output: 150_000, cost: 0.5 })
    await used("other", "x", 0, { requests: 9, input: 9, output: 9, cost: 9 })
    render(<ProviderCostTab providerId="gw" />)
    await screen.findByText("paid")
    expect(cells("paid")).toEqual(["100", "500K", "200K", "$2.00"])
    expect(card(strings.totalCost)).toBe("$2.00")
    expect(card(strings.totalCalls)).toBe("100")
    expect(card(strings.avgCostPerCall)).toBe("$0.02")
    expect(card(strings.totalTokens)).toBe("700K")
    expect(screen.queryByText("x")).not.toBeInTheDocument()
  })

  it("counts only the chosen period, today and the days before it", async () => {
    await used("gw", "paid", 6, { requests: 1, cost: 1 })
    await used("gw", "paid", 7, { requests: 10, cost: 10 })
    await used("gw", "paid", 29, { requests: 100, cost: 100 })
    await used("gw", "paid", 30, { requests: 1_000, cost: 1_000 })
    render(<ProviderCostTab providerId="gw" />)
    await screen.findByText("paid")
    expect(card(strings.totalCalls)).toBe("111")
    fireEvent.click(screen.getByRole("button", { name: strings.last7Days }))
    expect(screen.getByRole("button", { name: strings.last7Days })).toHaveAttribute(
      "aria-pressed",
      "true"
    )
    expect(card(strings.totalCalls)).toBe("1")
  })

  it("keeps the period choice when the shorter one has no calls", async () => {
    await used("gw", "paid", 20, { requests: 1, cost: 1 })
    render(<ProviderCostTab providerId="gw" />)
    await screen.findByText("paid")
    fireEvent.click(screen.getByRole("button", { name: strings.last7Days }))
    expect(screen.getByText(strings.noData)).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: strings.last30Days }))
    expect(screen.getByText("paid")).toBeInTheDocument()
  })

  it("prices tokens nobody charged for from the model's known rates", async () => {
    await used("relay", "mine", 0, { requests: 2, input: 1_000_000, output: 1_000_000 })
    render(<ProviderCostTab providerId="relay" />)
    await screen.findByText("mine")
    expect(cells("mine")[3]).toBe("$3.00")
  })

  it("does not call a model without a price free", async () => {
    await used("gw", "unpriced", 0, { requests: 3, input: 3_000, output: 600 })
    render(<ProviderCostTab providerId="gw" />)
    await screen.findByText("unpriced")
    expect(cells("unpriced")).toEqual(["3", "3K", "600", strings.noPrice])
    expect(card(strings.totalCost)).toBe("—")
    expect(card(strings.avgCostPerCall)).toBe("—")
  })

  it("shows a total that lacks a model's price as a lower bound", async () => {
    await used("gw", "paid", 0, { requests: 1, cost: 2 })
    await used("gw", "unpriced", 0, { requests: 1, input: 10, output: 10 })
    render(<ProviderCostTab providerId="gw" />)
    await screen.findByText("paid")
    expect(card(strings.totalCost)).toBe("≥ $2.00")
  })

  it("lists the declared rates exactly, a zero one as free", async () => {
    await used("gw", "paid", 0, { requests: 1, cost: 1 })
    render(<ProviderCostTab providerId="gw" />)
    expect(
      await screen.findByText(/Input Price \$0\.075 · Output Price \$10\.00/)
    ).toHaveTextContent("Batch Input Price Free")
  })
})
