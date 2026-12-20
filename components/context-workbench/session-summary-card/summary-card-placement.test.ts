import { chatColumnClass } from "@/components/chat/chat-column"

import {
  CHAT_COLUMN_MAX_REM,
  SUMMARY_CARD_WIDTH_PX,
  SUMMARY_DOCK_MIN_STAGE_PX,
  SUMMARY_DOCK_WIDTH_PX,
  summaryCardPlacement,
} from "./summary-card-placement"

const COLUMN = 832

describe("summaryCardPlacement", () => {
  it("docks as a 280px Codex-style right sidebar when the stage is wide enough and workbench is collapsed", () => {
    expect(summaryCardPlacement(SUMMARY_DOCK_MIN_STAGE_PX, COLUMN)).toEqual({
      mode: "dock",
      width: SUMMARY_DOCK_WIDTH_PX,
    })
    expect(summaryCardPlacement(1440, COLUMN, { workbenchOpen: false })).toEqual({
      mode: "dock",
      width: SUMMARY_DOCK_WIDTH_PX,
    })
  })

  it("yields immediately to the header popover card when the right workbench opens", () => {
    expect(summaryCardPlacement(1440, COLUMN, { workbenchOpen: true })).toEqual({
      mode: "popover",
      width: SUMMARY_CARD_WIDTH_PX,
    })
  })

  it("becomes a popover one pixel below the dock threshold", () => {
    expect(summaryCardPlacement(SUMMARY_DOCK_MIN_STAGE_PX - 1, COLUMN).mode).toBe("popover")
  })

  it("never renders wider than the stage minus its margin", () => {
    expect(summaryCardPlacement(250, COLUMN)).toEqual({ mode: "popover", width: 234 })
    expect(summaryCardPlacement(10, COLUMN).width).toBe(0)
  })

  it("does not dock on an unmeasured stage", () => {
    expect(summaryCardPlacement(0, COLUMN)).toEqual({
      mode: "popover",
      width: SUMMARY_CARD_WIDTH_PX,
    })
  })
})

it("tracks the chat column's real max width", () => {
  // `chatColumnClass` is a Tailwind literal, so the number lives twice; this
  // keeps the pair from drifting apart.
  expect(chatColumnClass).toContain(`max-w-[${CHAT_COLUMN_MAX_REM}rem]`)
})
