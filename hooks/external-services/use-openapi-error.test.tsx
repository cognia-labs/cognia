/** @jest-environment jsdom */
import { renderHook } from "@testing-library/react"
import type { ReactNode } from "react"

import en from "@/i18n/messages/en/settings/externalServices.json"
import zh from "@/i18n/messages/zh-CN/settings/externalServices.json"
import { OpenApiCredentialError } from "@/lib/external-services/openapi/credentials"
import {
  OpenApiCompileError,
  type OpenApiCompileErrorCode,
} from "@/lib/external-services/openapi/document"
import {
  OpenApiImportError,
  type OpenApiImportErrorCode,
} from "@/lib/external-services/openapi/importer"

import { NextIntlClientProvider } from "next-intl"
import { useOpenApiError } from "./use-openapi-error"

const IMPORT_CODES: Record<OpenApiImportErrorCode, true> = {
  "insecure-source": true,
  "invalid-source": true,
  "blocked-source": true,
  "credentials-in-source": true,
  redirected: true,
  "request-failed": true,
  "document-too-large": true,
  "external-origins": true,
  "too-many-documents": true,
  "external-too-large": true,
  "review-incomplete": true,
  "origins-not-approved": true,
}
const COMPILE_CODES: Record<OpenApiCompileErrorCode, true> = {
  "invalid-document": true,
  "unsupported-version": true,
  "document-too-large": true,
  "document-too-complex": true,
  "duplicate-operation-id": true,
  "credentials-in-server-url": true,
  "invalid-source-url": true,
  "invalid-local-ref": true,
  "unresolved-ref": true,
  "cyclic-ref": true,
  "relative-ref-without-source": true,
  "external-ref-origin-not-approved": true,
}

const describeIn = (locale: string, externalServices: typeof en) =>
  renderHook(() => useOpenApiError(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <NextIntlClientProvider
        locale={locale}
        timeZone="UTC"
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
  const errors = [
    ...(Object.keys(IMPORT_CODES) as OpenApiImportErrorCode[]).map(
      (code) => new OpenApiImportError(code, "internal wording", ["a.test"])
    ),
    ...(Object.keys(COMPILE_CODES) as OpenApiCompileErrorCode[]).map(
      (code) => new OpenApiCompileError(code, "a.test")
    ),
    new OpenApiCredentialError("not-stored", "internal wording"),
    new OpenApiCredentialError("colon-in-user-name", "internal wording"),
  ]
  const texts = errors.map(describe)
  for (const text of texts) {
    expect(text).not.toContain("openapi.error")
    expect(text).not.toContain("internal wording")
  }
  const { error } = messages.openapi
  expect(Object.keys(error.import).sort()).toEqual(Object.keys(IMPORT_CODES).sort())
  expect(Object.keys(error.document).sort()).toEqual(Object.keys(COMPILE_CODES).sort())
})

it("lists the addresses that wait for approval, and an unexpected reason", () => {
  const describe = describeIn("en", en)
  expect(
    describe(new OpenApiImportError("external-origins", "x", ["https://a.test", "https://b.test"]))
  ).toContain("https://a.test, https://b.test")
  expect(describe(new Error("socket closed"))).toBe("That did not work: socket closed")
})
