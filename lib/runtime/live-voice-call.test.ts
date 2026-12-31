import {
  enterLiveVoiceCall,
  isLiveVoiceCallAvailability,
  isLiveVoiceCallFailure,
  isLiveVoiceCallPhase,
  isOnLiveVoiceCall,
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

it("knows in which conversations somebody talks", () => {
  expect(isOnLiveVoiceCall("c1")).toBe(false)
  const leave = enterLiveVoiceCall("c1")
  const leaveOther = enterLiveVoiceCall("c1")
  leave()
  // Said twice, it counts once.
  leave()
  expect(isOnLiveVoiceCall("c1")).toBe(true)
  expect(isOnLiveVoiceCall("c2")).toBe(false)
  leaveOther()
  expect(isOnLiveVoiceCall("c1")).toBe(false)
})
