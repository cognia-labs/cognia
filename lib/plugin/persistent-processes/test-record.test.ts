import { isLiveProcessState } from "./client"
import { processRecord } from "./test-record"

it("is a running instance that a test can change", () => {
  expect(isLiveProcessState(processRecord().state)).toBe(true)
  expect(processRecord({ state: "exited" })).toEqual({ ...processRecord(), state: "exited" })
})
