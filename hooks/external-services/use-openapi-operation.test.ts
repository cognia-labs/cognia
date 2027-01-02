/** @jest-environment jsdom */
import { renderHook, waitFor } from "@testing-library/react"

import { setupDbTestFixture } from "@/lib/db/test-fixture"
import {
  inspectOpenApiDocument,
  installReviewedOpenApi,
} from "@/lib/external-services/openapi/importer"
import { useOpenApiOperation } from "./use-openapi-operation"

const restore = setupDbTestFixture({ seeded: false })
beforeEach(() => restore())

async function install(): Promise<string> {
  const document = JSON.stringify({
    openapi: "3.1.0",
    info: { title: "Notes", version: "1" },
    servers: [{ url: "https://api.test/v1/" }],
    paths: {
      "/notes": { post: { operationId: "add", summary: "Add a note", responses: {} } },
      "/notes/{id}": {
        delete: {
          operationId: "remove",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: {},
        },
      },
    },
  })
  const { connection } = await installReviewedOpenApi({
    inspection: await inspectOpenApiDocument({ document, sourceKind: "file" }),
    label: "Team notes",
    runtimeTargetId: "local",
    approvedOrigins: ["https://api.test"],
    operations: { add: { risk: "write" }, remove: { risk: "destructive" } },
  })
  return connection.id
}

it("says what the ids of a call stand for", async () => {
  const id = await install()
  const { result, rerender } = renderHook(({ operation }) => useOpenApiOperation(id, operation), {
    initialProps: { operation: "add" },
  })
  expect(result.current).toBeUndefined()
  await waitFor(() =>
    expect(result.current).toEqual({
      api: "Team notes",
      method: "POST",
      address: "https://api.test/v1/notes",
      summary: "Add a note",
      destructive: false,
    })
  )
  rerender({ operation: "remove" })
  // The last answer is not shown for another operation.
  expect(result.current).toBeUndefined()
  await waitFor(() =>
    expect(result.current).toEqual({
      api: "Team notes",
      method: "DELETE",
      address: "https://api.test/v1/notes/{id}",
      destructive: true,
    })
  )
})

it("knows when this device has no such API or operation", async () => {
  const id = await install()
  const missing = renderHook(() => useOpenApiOperation("openapi:other", "add"))
  await waitFor(() => expect(missing.result.current).toBeNull())
  const unknown = renderHook(() => useOpenApiOperation(id, "rename"))
  await waitFor(() => expect(unknown.result.current).toBeNull())
})
