/** @jest-environment jsdom */
import type { AppSettings } from "@cognia/agent-config-types"
import { DEFAULT_LIVE_VOICE_SETTINGS } from "@cognia/agent-config-types"
import { hasLiveVoiceCredential, liveVoiceCallAvailability } from "./availability"

const settings = (over: object) =>
  ({
    liveVoice: { ...DEFAULT_LIVE_VOICE_SETTINGS, enabled: true, region: "global", ...over },
  }) as never as AppSettings
const openai = { id: "d1", provider: "openai", region: "global", enabled: true }

it("offers a call only with a usable deployment and its key", () => {
  expect(liveVoiceCallAvailability(null, {})).toBe("off")
  expect(liveVoiceCallAvailability(settings({ enabled: false, deployments: [openai] }), {})).toBe(
    "off"
  )
  expect(liveVoiceCallAvailability(settings({ deployments: [] }), {})).toBe("no-deployments")
  expect(liveVoiceCallAvailability(settings({ deployments: [openai] }), {})).toBe(
    "missing-credential"
  )
  expect(liveVoiceCallAvailability(settings({ deployments: [openai] }), { openai: "k" })).toBe(
    "ready"
  )
  expect(
    liveVoiceCallAvailability(settings({ deployments: [{ ...openai, region: "cn" }] }), {
      openai: "k",
    })
  ).toBe("none-eligible")
})

it("does not take a blank key for one", () => {
  expect(hasLiveVoiceCredential({ openai: "  " })("openai")).toBe(false)
  expect(hasLiveVoiceCredential({ openai: "k" })("openai")).toBe(true)
})
