/**
 * @jest-environment jsdom
 */
import { renderHook } from "@testing-library/react"

import en from "@/i18n/messages/en/files.json"
import zh from "@/i18n/messages/zh-CN/files.json"
import { TEAM_FILES_FAVORITES_HELD_BACK } from "@/lib/files-library/team-section"
import { TEAM_FILES_HELD_BACK } from "@/lib/team-files/files-entries"

import { useFilesHeldBackHint } from "./files-held-back"

describe("useFilesHeldBackHint", () => {
  it("words a held-back reason that has its own message", () => {
    const { result } = renderHook(() => useFilesHeldBackHint())
    expect(result.current(TEAM_FILES_HELD_BACK.viewer)).toBe("Viewers can only read")
    expect(result.current(TEAM_FILES_FAVORITES_HELD_BACK)).toBe("Team files have no favorites yet")
  })

  it("falls back to where to do it, or to 'not available here'", () => {
    const { result } = renderHook(() => useFilesHeldBackHint())
    expect(result.current({ reason: "elsewhere", remedy: "desktop" })).toBe("On the desktop")
    expect(result.current({ reason: "elsewhere", remedy: "none" })).toBe("Not available here")
  })

  it("has a message in both locales for every team files reason (rule 7)", () => {
    const reasons = [
      ...Object.values(TEAM_FILES_HELD_BACK).map((held) => held.reason),
      TEAM_FILES_FAVORITES_HELD_BACK.reason,
    ]
    for (const reason of reasons) {
      expect((en.heldBack as Record<string, string>)[reason]).toBeTruthy()
      expect((zh.heldBack as Record<string, string>)[reason]).toBeTruthy()
    }
  })
})
