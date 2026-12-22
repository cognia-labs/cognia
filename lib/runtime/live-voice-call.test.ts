import {
  isLiveVoiceCallAvailability,
  isLiveVoiceCallFailure,
  isLiveVoiceCallPhase,
  LIVE_VOICE_CALL_FAILURES,
  LiveVoiceCallError,
} from "./live-voice-call"

it("knows its own words and nothing else", () => {
  for (const code of LIVE_VOICE_CALL_FAILURES) expect(isLiveVoiceCallFailure(code)).toBe(true)
  for (const value of ["", "nope", null, 1]) {
    expect(isLiveVoiceCallFailure(value)).toBe(false)
    expect(isLiveVoiceCallAvailability(value)).toBe(false)
    expect(isLiveVoiceCallPhase(value)).toBe(false)
  }
  expect(isLiveVoiceCallAvailability("ready")).toBe(true)
  // Switched off is not a problem to explain.
  expect(isLiveVoiceCallAvailability("disabled")).toBe(false)
  expect(isLiveVoiceCallPhase("responding")).toBe(true)
})

it("says why in an error", () => {
  expect(new LiveVoiceCallError("busy")).toMatchObject({ name: "LiveVoiceCallError", code: "busy" })
})
