/** @jest-environment jsdom */
import { isValidElement } from "react"
import { renderHook } from "@testing-library/react"

import { WelcomeNoModelCard } from "@/components/onboarding/welcome-no-model-card"
import { useWelcomeModelNotice } from "./welcome-model-notice"

// Whether any model is reachable: `null` is "cannot say yet".
let mockLiveModelAccess: boolean | null = true
jest.mock("@/hooks/onboarding/use-setup-status", () => ({
  useLiveModelAccess: () => mockLiveModelAccess,
}))

describe("useWelcomeModelNotice", () => {
  it("shows the missing-model card and holds the send when no model is reachable", () => {
    mockLiveModelAccess = false
    const { result } = renderHook(() => useWelcomeModelNotice())
    expect(isValidElement(result.current.notice) && result.current.notice.type).toBe(
      WelcomeNoModelCard
    )
    expect(result.current.sendBlocked).toBe(true)
  })

  it.each([
    ["a model is reachable", true],
    ["the answer is not known yet", null],
  ])("shows nothing and holds nothing while %s", (_label, access) => {
    mockLiveModelAccess = access
    const { result } = renderHook(() => useWelcomeModelNotice())
    expect(result.current).toEqual({ notice: undefined, sendBlocked: false })
  })
})
