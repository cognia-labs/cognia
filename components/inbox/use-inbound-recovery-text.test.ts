/** @jest-environment jsdom */

import { renderHook } from "@testing-library/react"
import en from "@/i18n/messages/en/inbox.json"
import { useInboundRecoveryText } from "./use-inbound-recovery-text"

it("reads parked and refused codes in the person's words", () => {
  const { result } = renderHook(() => useInboundRecoveryText())
  const { parkedReasons, refusals, unknown } = en.inboundRecovery
  expect(result.current.parked("inbound_runtime_restarted")).toBe(
    parkedReasons.inbound_runtime_restarted
  )
  expect(result.current.refused("lease-held")).toBe(refusals["lease-held"])
  // A row from a newer or older build keeps its code; a missing one says so.
  expect(result.current.parked("some_new_code")).toBe("some_new_code")
  expect(result.current.parked(undefined)).toBe(unknown)
  expect(result.current.refused("some-new-code")).toBe(refusals.unknown)
  expect(result.current.refused(undefined)).toBe(refusals.unknown)
})
