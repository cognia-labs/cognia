import { applyRadarEdit, radarSettingsEdit } from "./settings-edit"
import type { RadarSettings } from "@cognia/plugin-contract/types/radar/index"

const saved: RadarSettings = {
  enabled: true,
  windowDays: 14,
  schedule: { mode: "custom", customCron: "0 8 * * *" },
  externalSources: { gmail: true, lark: true },
}

it("names nothing when nothing was changed", () => {
  expect(radarSettingsEdit(saved, structuredClone(saved))).toEqual({})
})

// B03: the page used to save everything it showed.
it("leaves alone what was changed elsewhere", () => {
  const edit = radarSettingsEdit(saved, {
    ...saved,
    windowDays: 7,
    schedule: { mode: "daily", customCron: "0 8 * * *" },
    externalSources: { gmail: true, lark: false },
  })
  expect(edit).toEqual({
    windowDays: 7,
    schedule: { mode: "daily" },
    externalSources: { lark: false },
  })
  const elsewhere: RadarSettings = {
    ...saved,
    onlyWhenNew: false,
    schedule: { mode: "custom", customCron: "0 9 * * *" },
    externalSources: { gmail: false, lark: true, outlook: true },
  }
  expect(applyRadarEdit(elsewhere, edit)).toEqual({
    enabled: true,
    windowDays: 7,
    onlyWhenNew: false,
    schedule: { mode: "daily", customCron: "0 9 * * *" },
    externalSources: { gmail: false, lark: false, outlook: true },
  })
})

it("gives settings without a schedule or sources what was chosen", () => {
  const empty: RadarSettings = { enabled: false, windowDays: 14 }
  expect(
    applyRadarEdit(empty, {
      schedule: { customCron: "0 9 * * *" },
      externalSources: { lark: true },
    })
  ).toEqual({
    ...empty,
    schedule: { mode: "off", customCron: "0 9 * * *" },
    externalSources: { lark: true },
  })
})
