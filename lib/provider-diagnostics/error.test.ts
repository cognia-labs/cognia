import en from "@/i18n/messages/en/providers.json"
import zh from "@/i18n/messages/zh-CN/providers.json"

import { ProviderDiagnosticError, type ProviderDiagnosticErrorCode } from "./error"

const CODES: Record<ProviderDiagnosticErrorCode, true> = {
  "not-configured": true,
  "claude-account": true,
  "host-key": true,
  "key-missing": true,
  "key-not-used": true,
  "key-for-other-address": true,
  "no-address": true,
  "no-model": true,
  "invalid-address": true,
  "address-changed": true,
  "too-many-requests": true,
  "unknown-cost": true,
  "over-budget": true,
}

it.each([
  ["en", en],
  ["zh-CN", zh],
])("has a message for every code in %s, and none for a code that is gone", (_locale, messages) => {
  expect(Object.keys(messages.diagnostics.error.code).sort()).toEqual(Object.keys(CODES).sort())
})

it("keeps the code, the values for the message and the cause", () => {
  const cause = new Error("no account")
  const error = new ProviderDiagnosticError(
    "over-budget",
    "too expensive",
    { budget: 1 },
    { cause }
  )
  expect(error).toBeInstanceOf(Error)
  expect(error).toMatchObject({
    name: "ProviderDiagnosticError",
    code: "over-budget",
    message: "too expensive",
    values: { budget: 1 },
    cause,
  })
})
