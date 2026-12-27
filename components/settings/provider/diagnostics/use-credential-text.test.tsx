/** @jest-environment jsdom */

import { renderHook } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"

import providers from "@/i18n/messages/en/providers.json"

import { useCredentialText } from "./use-credential-text"

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <NextIntlClientProvider locale="en" messages={{ providers }}>
    {children}
  </NextIntlClientProvider>
)

it.each([
  ["credential:openai:key:0123456789abcdef", "Key 012345"],
  ["credential:codex:account:acct-1", "Account acct-1"],
  ["credential:openai:none", "Without a key"],
  ["credential:openai:pool:1", "openai:pool:1"],
])("names %s", (fingerprint, expected) => {
  const { result } = renderHook(() => useCredentialText(), { wrapper })
  expect(result.current(fingerprint)).toBe(expected)
})
