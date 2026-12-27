/** @jest-environment jsdom */

import { render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"

import en from "@/i18n/messages/en/settings/gateway.json"
import zh from "@/i18n/messages/zh-CN/settings/gateway.json"
import type { GatewaySnapshotProblem, GatewaySnapshotProblemCode } from "@/types/gateway"

import { SnapshotProblems } from "./snapshot-problems"

const show = (problems: GatewaySnapshotProblem[] | undefined, locale: "en" | "zh-CN" = "en") =>
  render(
    <NextIntlClientProvider
      locale={locale}
      messages={{ settings: { gateway: locale === "en" ? en : zh } }}
      onError={(error) => {
        throw error
      }}
    >
      <SnapshotProblems problems={problems} />
    </NextIntlClientProvider>
  )

// `SnapshotProblemCode` in crates/cognia-gateway/src/snapshot.rs.
const CODES = Object.keys({
  "provider-duplicate": true,
  "provider-header": true,
  "provider-account": true,
  "provider-invalid": true,
  "model-details": true,
  "alias-duplicate": true,
  "alias-reserved": true,
  "alias-invalid": true,
  "alias-entry-invalid": true,
  "thresholds-invalid": true,
  "limit-invalid": true,
} satisfies Record<GatewaySnapshotProblemCode, true>) as GatewaySnapshotProblemCode[]

describe("SnapshotProblems", () => {
  it("shows nothing while every setting is in use", () => {
    show([])
    show(undefined)
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("names each setting the gateway left out and why", () => {
    show([
      { code: "provider-header", subject: "relay", detail: "x-secret" },
      { code: "alias-duplicate", subject: "Fast" },
    ])
    expect(screen.getByRole("alert")).toHaveTextContent("isn't using 2 settings")
    const [header, alias] = screen.getAllByRole("listitem")
    expect(header).toHaveTextContent(/relay.*x-secret/)
    expect(alias).toHaveTextContent(/alias named Fast/)
  })

  it.each(["en", "zh-CN"] as const)("has words for every reason in %s", (locale) => {
    show(
      CODES.map((code) => ({ code, subject: "relay", detail: "detail" })),
      locale
    )
    expect(screen.getAllByRole("listitem")).toHaveLength(CODES.length)
  })
})
