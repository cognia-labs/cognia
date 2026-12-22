import {
  isLiveVoiceCallFailure,
  isLiveVoiceCallPhase,
  type LiveVoiceCallFailure,
  type LiveVoiceCallPhase,
} from "@/lib/runtime/live-voice-call"
import type { LiveVoiceCallReport, LiveVoiceCallUpdate } from "./call"
import type { LiveVoiceErrorCode, LiveVoicePhase } from "./reducer"
import type { LiveVoiceUnavailableReason } from "./session"

// The kernel keeps the words both windows check. A phase or a reason this
// module gains without its word there fails to compile here, and would
// otherwise be refused at the other window's door.
const phase = (value: LiveVoicePhase): LiveVoiceCallPhase => value
const reason = (value: LiveVoiceErrorCode | LiveVoiceUnavailableReason): LiveVoiceCallFailure =>
  value

it("says nothing the other window would refuse", () => {
  expect(isLiveVoiceCallPhase(phase("responding"))).toBe(true)
  expect(isLiveVoiceCallFailure(reason("none-eligible"))).toBe(true)
})

it("crosses as plain data", () => {
  const report: LiveVoiceCallReport = { kind: "usage", operationKey: "o", usage: { seconds: 1 } }
  const update: LiveVoiceCallUpdate = { kind: "ended", code: "conversation-changed" }
  expect(structuredClone({ report, update })).toEqual({ report, update })
})
