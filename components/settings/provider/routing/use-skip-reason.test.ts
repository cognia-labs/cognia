import { renderHook } from "@testing-library/react"

import { useSkipReason } from "./use-skip-reason"

const mockProblem = jest.fn()
jest.mock("@/hooks/ai/use-runnable-deployment", () => ({
  useDeploymentProblem: () => mockProblem,
}))
jest.mock("@/stores/settings", () => ({
  useSettingsStore: (selector: (state: unknown) => unknown) => selector({ settings: null }),
}))

it("says which model is skipped and why, and nothing about one that can run", () => {
  const { result } = renderHook(() => useSkipReason())
  const entry = { providerId: "openai", modelId: "a-model" }

  mockProblem.mockReturnValueOnce("missing")
  expect(result.current(entry)).toBe(
    "a-model · OpenAI is skipped: this device does not have the provider."
  )
  mockProblem.mockReturnValueOnce(null)
  expect(result.current(entry)).toBeNull()
})
