import { pairedExternalRunStopOf, registerPairedExternalRunStop } from "./paired-run-stops"

const cancel = () => jest.fn(async () => undefined)

it("answers with the stop of the session's own run until that run is over", () => {
  const first = cancel()
  const other = cancel()
  const unregister = registerPairedExternalRunStop("chat-1", first)
  const unregisterOther = registerPairedExternalRunStop("chat-2", other)
  expect(pairedExternalRunStopOf("chat-1")).toBe(first)
  expect(pairedExternalRunStopOf("chat-2")).toBe(other)
  unregister()
  expect(pairedExternalRunStopOf("chat-1")).toBeUndefined()
  expect(pairedExternalRunStopOf("chat-2")).toBe(other)
  unregisterOther()
})

it("keeps the next run's stop when the earlier run unregisters late", () => {
  const next = cancel()
  const unregisterFirst = registerPairedExternalRunStop("chat-1", cancel())
  const unregisterNext = registerPairedExternalRunStop("chat-1", next)
  unregisterFirst()
  expect(pairedExternalRunStopOf("chat-1")).toBe(next)
  unregisterNext()
  expect(pairedExternalRunStopOf("chat-1")).toBeUndefined()
})
