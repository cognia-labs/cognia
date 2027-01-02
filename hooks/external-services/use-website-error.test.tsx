/** @jest-environment jsdom */
import { renderHook } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import type { ReactNode } from "react"

import en from "@/i18n/messages/en/settings/externalServices.json"
import zh from "@/i18n/messages/zh-CN/settings/externalServices.json"
import { BrowserSiteError, type BrowserSiteErrorCode } from "@/lib/db/browser-sites"
import { HostConsentRequiredError } from "@/lib/tauri/admin-lease"
import { useWebsiteError } from "./use-website-error"

const CODES: Record<BrowserSiteErrorCode, true> = {
  "name-required": true,
  "domain-required": true,
  "domain-invalid": true,
  "login-invalid": true,
  "login-outside-domains": true,
  "not-found": true,
  "project-conflict": true,
  "profile-taken": true,
  paused: true,
  "sign-in-needed": true,
  "check-needed": true,
  "page-changed": true,
  "signed-in-elsewhere": true,
  unreachable: true,
  busy: true,
  "no-browser": true,
  "approval-needed": true,
  "left-domains": true,
  "uploads-off": true,
  "data-in-use": true,
  "data-unreachable": true,
}

const describeIn = (locale: string, externalServices: typeof en) =>
  renderHook(() => useWebsiteError(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <NextIntlClientProvider
        locale={locale}
        messages={{ settings: { externalServices } }}
        onError={(error) => {
          throw error
        }}
      >
        {children}
      </NextIntlClientProvider>
    ),
  }).result.current

it.each([
  ["en", en],
  ["zh-CN", zh as typeof en],
])("has words for every refusal in %s", (locale, messages) => {
  const describe = describeIn(locale, messages)
  for (const code of Object.keys(CODES) as BrowserSiteErrorCode[]) {
    const text = describe(new BrowserSiteError(code, "internal wording", "a.test"))
    expect(text).not.toContain("website.error")
    expect(text).not.toContain("internal wording")
  }
})

it("names the browser, the consent code and an unexpected reason", () => {
  const describe = describeIn("en", en)
  expect(describe(new BrowserSiteError("signed-in-elsewhere", "x", "remote-chromium"))).toContain(
    "in the cloud browser"
  )
  expect(describe(new HostConsentRequiredError("x", "AB-12"))).toContain("AB-12")
  expect(describe(new Error("socket closed"))).toBe("That did not work: socket closed")
})
