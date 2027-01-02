import { render } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import type { ReactElement } from "react"

import mcp from "@/i18n/messages/en/mcp.json"
import auth from "@/i18n/messages/en/plugins/auth.json"
import en from "@/i18n/messages/en/settings/externalServices.json"
import {
  inspectOpenApiDocument,
  installReviewedOpenApi,
  type InstallReviewedOpenApiInput,
} from "@/lib/external-services/openapi/importer"
import { startOpenApiReview } from "@/lib/external-services/openapi/review"
import { getOpenApiService, type OpenApiService } from "@/lib/external-services/openapi/services"

/** An API with an operation of every risk and one that cannot be called. */
export const TICKETS_DOCUMENT = {
  openapi: "3.1.0",
  info: { title: "Tickets", version: "2.0" },
  servers: [{ url: "https://api.tickets.test/v1" }, { url: "http://old.tickets.test" }],
  security: [{ token: [] }],
  components: {
    securitySchemes: {
      token: { type: "http", scheme: "bearer" },
      login: { type: "http", scheme: "basic" },
      sso: { type: "oauth2", flows: {} },
    },
  },
  paths: {
    "/tickets": {
      get: { operationId: "listTickets", summary: "List tickets", responses: {} },
      post: { operationId: "createTicket", summary: "Open a ticket", responses: {} },
    },
    "/tickets/{id}": {
      delete: {
        operationId: "deleteTicket",
        summary: "Delete a ticket",
        security: [{ login: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {},
      },
    },
    "/admin": {
      get: { operationId: "admin", security: [{ sso: [] }], responses: {} },
    },
  },
}

/** Import {@link TICKETS_DOCUMENT} without the page. */
export async function importTickets(
  overrides: Partial<InstallReviewedOpenApiInput> = {}
): Promise<OpenApiService> {
  const inspection = await inspectOpenApiDocument({
    document: JSON.stringify(TICKETS_DOCUMENT),
    sourceKind: "file",
  })
  const { connection } = await installReviewedOpenApi({
    inspection,
    label: "Tickets",
    runtimeTargetId: "local",
    ...startOpenApiReview(inspection.provider),
    credentials: { token: { secret: "s3cret" } },
    ...overrides,
  })
  return (await getOpenApiService(connection.id))!
}

export const renderPage = (page: ReactElement) =>
  render(
    <NextIntlClientProvider
      locale="en"
      timeZone="UTC"
      messages={{
        settings: { externalServices: en },
        plugins: { auth },
        mcp: { hold: mcp.hold },
      }}
      onError={(error) => {
        throw error
      }}
    >
      {page}
    </NextIntlClientProvider>
  )
