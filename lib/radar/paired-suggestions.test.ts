import {
  decidePairedSuggestion,
  listPairedSuggestions,
  readPairedSuggestion,
} from "./paired-suggestions"
import { RadarSuggestionNeedsReviewError, RadarSuggestionSettledError } from "./suggestions"

const mockCall = jest.fn()
jest.mock("@/lib/tauri/transport-instance", () => ({
  transport: { call: (...args: unknown[]) => mockCall(...args) },
}))

beforeEach(() => mockCall.mockReset())

it("asks the Host for its suggestions and for one of them", async () => {
  mockCall.mockResolvedValueOnce({ suggestions: [], more: true }).mockResolvedValueOnce(null)
  expect(await listPairedSuggestions()).toEqual({ suggestions: [], more: true })
  expect(await readPairedSuggestion("r", "s")).toBeNull()
  expect(mockCall.mock.calls).toEqual([
    ["radar_suggestion_list", {}],
    ["radar_suggestion_get", { reportId: "r", suggestionId: "s" }],
  ])
})

it("sends the decision with what the person reviewed", async () => {
  mockCall.mockResolvedValue({ outcome: "done" })
  await decidePairedSuggestion("r", "s", "accepted", { instruction: "Do it" })
  await decidePairedSuggestion("r", "s", "dismissed")
  expect(mockCall.mock.calls).toEqual([
    [
      "radar_suggestion_decide",
      { reportId: "r", suggestionId: "s", decision: "accepted", instruction: "Do it" },
    ],
    ["radar_suggestion_decide", { reportId: "r", suggestionId: "s", decision: "dismissed" }],
  ])
})

it("refuses in the terms of a decision made here", async () => {
  mockCall.mockResolvedValueOnce({ outcome: "settled" })
  await expect(decidePairedSuggestion("r", "s", "accepted")).rejects.toBeInstanceOf(
    RadarSuggestionSettledError
  )
  mockCall.mockResolvedValueOnce({ outcome: "needs-review", grounds: "gone" })
  const refusal = decidePairedSuggestion("r", "s", "accepted")
  await expect(refusal).rejects.toBeInstanceOf(RadarSuggestionNeedsReviewError)
  await expect(refusal).rejects.toMatchObject({ grounds: "gone" })
})
