import { HostConsentRequiredError } from "@/lib/tauri/admin-lease"

import { isHostUnreachableError } from "./host-unreachable"

it("tells a host nobody can reach from one that answered with a refusal", () => {
  expect(isHostUnreachableError(new Error("no route to host"))).toBe(true)
  expect(isHostUnreachableError(Object.assign(new Error("gone"), { code: "timeout" }))).toBe(true)
  expect(isHostUnreachableError(new Error("payload could not be decoded"))).toBe(false)
  expect(isHostUnreachableError(new Error("unauthorized: network policy"))).toBe(false)
  expect(
    isHostUnreachableError(new HostConsentRequiredError("REMOTE_CONSENT_REQUIRED", "K7Q2"))
  ).toBe(false)
})
