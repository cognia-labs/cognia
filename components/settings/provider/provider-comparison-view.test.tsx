/**
 * @jest-environment jsdom
 */
import { useState } from "react"
import { fireEvent, render, screen, within } from "@testing-library/react"
import type { CustomProviderSettings, UserProviderSettings } from "@cognia/provider-types/provider"

import providers from "@/i18n/messages/en/providers.json"
import { mountWindowedRows } from "@/lib/testing/windowed-rows"
import { useSettingsStore } from "@/stores/settings"
import { useModelPickerPreferencesStore } from "@/stores/shared/model-picker-preferences-store"

import { comparisonModelKey } from "./model-format"
import type { ModelMeasurements } from "./model-measurements"
import { ProviderComparisonView } from "./provider-comparison-view"

const strings = providers.comparison

let mockMeasured: ReadonlyMap<string, ModelMeasurements> | undefined
jest.mock("./use-model-measurements", () => ({ useModelMeasurements: () => mockMeasured }))

mountWindowedRows()

const CHEAP = comparisonModelKey("gw", "cheap")
const BIG = comparisonModelKey("gw", "big")
const BARE = comparisonModelKey("gw", "bare")
const GONE = comparisonModelKey("gw", "gone")
const LOCAL = comparisonModelKey("my-relay", "llama3:8b")

const gateway: UserProviderSettings = {
  providerId: "gw",
  enabled: true,
  defaultModel: "",
  discoveredModels: [
    {
      id: "cheap",
      name: "Cheap",
      contextLength: 128_000,
      maxOutputTokens: 4_096,
      supportsTools: true,
      supportsVision: false,
      supportsStreaming: true,
      pricing: { promptPer1M: 0.1, completionPer1M: 4, cachedInputPer1M: 0.025 },
    },
    {
      id: "big",
      name: "Big",
      contextLength: 1_000_000,
      maxOutputTokens: 4_096,
      supportsTools: true,
      supportsVision: true,
      supportsStreaming: true,
      pricing: { promptPer1M: 1.5, completionPer1M: 1.5 },
    },
    { id: "bare", name: "Bare" },
  ],
}
const relay = {
  id: "my-relay",
  isCustom: true,
  name: "My relay",
  enabled: true,
  defaultModel: "llama3:8b",
  customModels: ["llama3:8b"],
} as unknown as CustomProviderSettings

const onBack = jest.fn()
const onChange = jest.fn()

function Harness({ initial = [] }: { initial?: string[] }) {
  const [keys, setKeys] = useState<readonly string[]>(initial)
  return (
    <ProviderComparisonView
      onBack={onBack}
      selectedModelKeys={keys}
      onSelectedModelKeysChange={(next) => {
        onChange(next)
        setKeys(next)
      }}
    />
  )
}

const row = (id: string) => screen.getByTestId(`comparison-row-${id}`)
const cells = (id: string) => within(row(id)).getAllByRole("cell")
const texts = (id: string) => cells(id).map((cell) => cell.textContent)
const leads = (id: string) => cells(id).map((cell) => cell.hasAttribute("data-best"))

const settingsBefore = useSettingsStore.getState()

beforeEach(() => {
  jest.clearAllMocks()
  mockMeasured = new Map([CHEAP, BIG, BARE, GONE, LOCAL].map((key) => [key, {}]))
  const providerSettings = { gw: gateway }
  const customProviders = [relay]
  useSettingsStore.setState({
    providerSettings,
    customProviders,
    settings: { ...settingsBefore.settings, providerSettings, customProviders } as never,
  })
})
afterAll(() => useSettingsStore.setState(settingsBefore, true))

describe("ProviderComparisonView", () => {
  it("points at both ways in when nothing is selected", () => {
    render(<Harness />)
    expect(screen.getByText(strings.emptyTitle)).toBeInTheDocument()
    expect(screen.queryByTestId("comparison-table")).not.toBeInTheDocument()
    expect(screen.queryByTestId("comparison-clear")).not.toBeInTheDocument()
    fireEvent.click(screen.getByText(strings.back))
    expect(onBack).toHaveBeenCalledTimes(1)
  })

  it("shows a model that is gone, says so, and lets it be removed", () => {
    render(<Harness initial={[CHEAP, GONE, "removed-provider:x:1"]} />)
    expect(screen.getByTestId("comparison-count")).toHaveTextContent("3 / 4")
    const gone = screen.getByTestId(`comparison-column-${GONE}`)
    expect(gone).toHaveTextContent("gone")
    expect(gone).toHaveTextContent(strings.notListed)
    expect(screen.getByTestId("comparison-column-removed-provider:x:1")).toHaveTextContent("x:1")
    expect(screen.getByTestId(`comparison-column-${CHEAP}`)).not.toHaveTextContent(
      strings.notListed
    )

    fireEvent.click(screen.getByTestId(`comparison-remove-${GONE}`))
    expect(onChange).toHaveBeenLastCalledWith([CHEAP, "removed-provider:x:1"])
  })

  it("offers to clear a selection that holds nothing but models that are gone", () => {
    render(<Harness initial={[GONE]} />)
    fireEvent.click(screen.getByTestId("comparison-clear"))
    expect(onChange).toHaveBeenLastCalledWith([])
    expect(screen.getByText(strings.emptyTitle)).toBeInTheDocument()
  })

  it("compares a model of the user's own provider whose id holds a colon", () => {
    render(<Harness initial={[LOCAL]} />)
    const column = screen.getByTestId(`comparison-column-${LOCAL}`)
    expect(column).toHaveTextContent("llama3:8b")
    expect(column).toHaveTextContent("My relay")
  })

  it("tells what a model cannot do from what nobody knows", () => {
    render(<Harness initial={[CHEAP, BIG, BARE]} />)
    const [cheap, big, bare] = cells("vision")
    expect(within(cheap).getByRole("img", { name: strings.unsupported })).toBeInTheDocument()
    expect(within(big).getByRole("img", { name: strings.supported })).toBeInTheDocument()
    expect(within(bare).queryByRole("img")).not.toBeInTheDocument()
    expect(bare).toHaveTextContent(providers.modelsTab.unknown)
    expect(texts("context")).toEqual(["128K", "1M", "unknown"])
    // Nobody says anything about video for any of them.
    expect(screen.queryByTestId("comparison-row-video")).not.toBeInTheDocument()
  })

  it("marks the one value that leads, and none on a tie or without a second value", () => {
    render(<Harness initial={[CHEAP, BIG, BARE]} />)
    expect(leads("context")).toEqual([false, true, false])
    expect(leads("inputPrice")).toEqual([true, false, false])
    expect(leads("maxOutput")).toEqual([false, false, false])
    expect(leads("cacheReadPrice")).toEqual([false, false, false])
    expect(texts("cacheReadPrice")).toEqual(["$0.025 / 1M", "unknown", "unknown"])
  })

  it("names as cheapest the model that leads the cost row", () => {
    render(<Harness initial={[CHEAP, BIG]} />)
    // By average price Big would be the cheaper one: 1.50 against 2.05.
    expect(texts("estCostPer1K")).toEqual(["$0.85", "$1.05"])
    expect(leads("estCostPer1K")).toEqual([true, false])
    expect(screen.getByTestId("comparison-cheapest")).toHaveTextContent(
      "Cheapest for 1,000 calls: Cheap"
    )
    expect(row("estCostPer1K")).toHaveTextContent("500 tokens in and 200 out per call")
  })

  it("names no cheapest model when only one has a price", () => {
    render(<Harness initial={[CHEAP, BARE]} />)
    expect(screen.queryByTestId("comparison-cheapest")).not.toBeInTheDocument()
  })

  it("can show only what differs", () => {
    render(<Harness initial={[CHEAP, BIG]} />)
    expect(row("tools")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("comparison-only-differences"))
    expect(screen.queryByTestId("comparison-row-tools")).not.toBeInTheDocument()
    expect(row("vision")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId(`comparison-remove-${BIG}`))
    // One model differs from nothing: all of its rows are back.
    expect(row("tools")).toBeInTheDocument()
  })

  it("says so when the models agree on everything", () => {
    render(<Harness initial={[BARE, GONE]} />)
    fireEvent.click(screen.getByTestId("comparison-only-differences"))
    expect(screen.getByTestId("comparison-no-differences")).toBeInTheDocument()
  })

  it("adds a model from the shared picker, set up or not, without making it a recent choice", async () => {
    const recordRecent = jest.spyOn(useModelPickerPreferencesStore.getState(), "recordRecent")
    render(<Harness initial={[CHEAP]} />)
    fireEvent.click(screen.getByTestId("comparison-add-model"))
    fireEvent.click(await screen.findByRole("option", { name: /Big/ }))
    expect(onChange).toHaveBeenLastCalledWith([CHEAP, BIG])
    await Promise.resolve()
    expect(recordRecent).not.toHaveBeenCalled()
  })

  it("stops at four models and says how to go on", () => {
    render(<Harness initial={[CHEAP, BIG, BARE, GONE]} />)
    expect(screen.getByTestId("comparison-add-model")).toBeDisabled()
    expect(screen.getByText("Up to 4 models. Remove one to add another.")).toBeInTheDocument()
  })

  describe("measured figures", () => {
    const section = (id: string) => screen.queryByTestId(`comparison-section-${id}`)

    it("shows what was recorded, and that the other model has no record", () => {
      mockMeasured = new Map<string, ModelMeasurements>([
        [
          CHEAP,
          {
            replyTimeMs: { value: 4_200, samples: 12 },
            replyTokensPerSecond: { value: 35, samples: 11 },
            recentRequests: { succeeded: 9, total: 10 },
          },
        ],
        [BIG, {}],
      ])
      render(<Harness initial={[CHEAP, BIG]} />)
      expect(texts("replyTime")).toEqual(["4.20s12 replies", strings.notMeasured])
      expect(texts("replySpeed")).toEqual(["35 tokens/s11 replies", strings.notMeasured])
      expect(texts("recentRequests")).toEqual(["9 of 10", strings.notMeasured])
      expect(section("speedTests")).toHaveTextContent(
        "None of these models was tested in the last 30 days."
      )
    })

    it("lets no model lead on chats, where each was asked different things", () => {
      mockMeasured = new Map<string, ModelMeasurements>([
        [CHEAP, { replyTimeMs: { value: 1_000, samples: 3 } }],
        [BIG, { replyTimeMs: { value: 9_000, samples: 3 } }],
      ])
      render(<Harness initial={[CHEAP, BIG]} />)
      expect(leads("replyTime")).toEqual([false, false])
    })

    it("lets a speed test lead only when both models got the same prompt", () => {
      const test = (firstTokenMs: number, promptVersion: string): ModelMeasurements => ({
        speedTest: {
          firstTokenMs,
          tokensPerSecond: 40,
          tokensEstimated: firstTokenMs === 200,
          runs: { succeeded: 2, total: 3 },
          promptVersion,
        },
      })
      mockMeasured = new Map([
        [CHEAP, test(200, "v1")],
        [BIG, test(900, "v1")],
      ])
      const { unmount } = render(<Harness initial={[CHEAP, BIG]} />)
      expect(leads("firstToken")).toEqual([true, false])
      expect(texts("testSpeed")).toEqual(["about 40 tokens/s", "40 tokens/s"])
      expect(texts("testRuns")).toEqual(["2 of 3", "2 of 3"])
      unmount()

      mockMeasured = new Map([
        [CHEAP, test(200, "v1")],
        [BIG, test(900, "v2")],
      ])
      render(<Harness initial={[CHEAP, BIG]} />)
      expect(leads("firstToken")).toEqual([false, false])
    })

    it("claims nothing about a model whose records are still being read", () => {
      mockMeasured = undefined
      const { unmount } = render(<Harness initial={[CHEAP]} />)
      expect(section("chats")).not.toBeInTheDocument()
      unmount()

      mockMeasured = new Map([[CHEAP, { replyTimeMs: { value: 1_000, samples: 1 } }]])
      render(<Harness initial={[CHEAP, BIG]} />)
      expect(texts("replyTime")).toEqual(["1.00s1 replies", ""])
    })
  })
})
