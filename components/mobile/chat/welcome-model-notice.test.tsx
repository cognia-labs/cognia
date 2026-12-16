/** @jest-environment jsdom */
import { WelcomeModelNoticeSource } from "@/components/onboarding/welcome-model-notice-source"
import { MobileWelcomeModelNotice } from "./welcome-model-notice"

jest.mock("@/components/onboarding/welcome-model-notice-source", () => ({
  WelcomeModelNoticeSource: () => null,
}))

describe("MobileWelcomeModelNotice", () => {
  it("is the same missing-model source the desktop workspace mounts", () => {
    // One rule for both shells (ADR-0270 §8): the phone reaches onboarding's
    // source through its own shell rather than a copy of it.
    expect(MobileWelcomeModelNotice).toBe(WelcomeModelNoticeSource)
  })
})
