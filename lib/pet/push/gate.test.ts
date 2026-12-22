import { DEFAULT_PET_PUSH } from "@cognia/plugin-contract/types/pet/index"

import { petPushGate, OFFER_GAP_MS, PUSH_GAP_MS, type PetPushSource } from "./gate"
import { localDayKey } from "./ledger"

const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone
const noon = new Date(2026, 11, 22, 12).getTime()
const night = new Date(2026, 11, 22, 23, 30).getTime()
const EMPTY = { day: "", briefs: 0, greeted: [], lastPushAt: null, lastOfferAt: null }

const gate = (
  source: PetPushSource,
  over: { settings?: object; ledger?: object; dndUntil?: number; now?: number } = {}
) =>
  petPushGate({
    source,
    settings: { ...DEFAULT_PET_PUSH, ...over.settings },
    state: { dndUntil: over.dndUntil ?? null, pushLedger: { ...EMPTY, ...over.ledger } },
    now: over.now ?? noon,
    timezone,
  })

describe("petPushGate", () => {
  it("lets every source through on a quiet day", () => {
    for (const source of ["greeting", "brief", "offer", "reminder"] as const) {
      expect(gate(source)).toBeNull()
    }
  })

  it("holds a source the person switched off, offers with the briefs", () => {
    expect(gate("reminder", { settings: { reminder: false } })).toBe("disabled")
    expect(gate("offer", { settings: { brief: false } })).toBe("disabled")
  })

  it("stops everything under do not disturb, all but reminders at night", () => {
    expect(gate("reminder", { dndUntil: noon + 1 })).toBe("dnd")
    expect(gate("greeting", { now: night })).toBe("quiet")
    expect(gate("reminder", { now: night })).toBeNull()
  })

  it("limits briefs per day, offers over days, and the time between two pushes", () => {
    const day = localDayKey(noon)
    expect(gate("brief", { ledger: { day, briefs: 2 } })).toBe("cap")
    expect(gate("brief", { ledger: { day: "2026-12-21", briefs: 2 } })).toBeNull()
    expect(gate("offer", { ledger: { lastOfferAt: noon - OFFER_GAP_MS + 1 } })).toBe("cap")
    expect(gate("offer", { ledger: { lastOfferAt: noon - OFFER_GAP_MS } })).toBeNull()
    expect(gate("greeting", { ledger: { lastPushAt: noon - PUSH_GAP_MS + 1 } })).toBe("gap")
    expect(gate("reminder", { ledger: { lastPushAt: noon } })).toBeNull()
  })
})
