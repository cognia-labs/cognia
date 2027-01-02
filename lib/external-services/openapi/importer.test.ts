import type {
  OpenApiImportRow,
  ServiceConnection,
} from "@cognia/plugin-contract/types/external-service"
import { ResponseTooLargeError } from "@cognia/web-search/bounded-response"

import { compileOpenApiDocument } from "./compiler"
import type { OpenApiCredentials } from "./credentials"
import {
  compileOpenApiImport,
  inspectOpenApiDocument,
  installReviewedOpenApi,
  loadOpenApiFromUrl,
  withOpenApiServers,
} from "./importer"

jest.mock("./compiler", () => {
  const actual = jest.requireActual<typeof import("./compiler")>("./compiler")
  return { ...actual, compileOpenApiDocument: jest.fn(actual.compileOpenApiDocument) }
})

const ROOT = `openapi: 3.2.0
info: { title: Example, version: "1" }
servers: [{ url: https://api.example.test/v1 }]
paths:
  /items:
    post:
      operationId: createItem
      requestBody:
        content:
          application/json:
            schema: { $ref: https://schemas.example.test/common.yaml#/$defs/Item }
      responses: { "204": { description: ok } }
`

const EXTERNAL = `$defs:
  Item:
    type: object
    properties: { name: { type: string } }
`

const LOCAL = `openapi: 3.1.0
info: { title: Example, version: "1" }
servers: [{ url: https://api.example.test/v1 }, { url: https://eu.example.test }]
security: [{ token: [] }]
components:
  securitySchemes:
    token: { type: http, scheme: bearer }
paths:
  /items:
    post:
      operationId: createItem
      responses: { "204": { description: ok } }
    get:
      operationId: listItems
      responses: { "200": { description: ok } }
    delete:
      operationId: dropItems
      security: [{ nobody: [] }]
      responses: { "204": { description: ok } }
`

function deps() {
  const secrets = new Map<string, OpenApiCredentials>()
  return {
    fetch: jest.fn(async (input: RequestInfo | URL, _init?: unknown) => {
      const url = String(input)
      return new Response(url.includes("common.yaml") ? EXTERNAL : ROOT, {
        status: 200,
        headers: { "content-type": "application/yaml" },
      })
    }),
    hash: jest.fn(async (value: string) => `hash-of-${value.length}`),
    persist: jest.fn(async (_row: OpenApiImportRow, connection: ServiceConnection) => connection),
    credentials: {
      secrets,
      load: jest.fn(async (id: string) => secrets.get(id) ?? {}),
      save: jest.fn(async (id: string, value: OpenApiCredentials) => void secrets.set(id, value)),
      delete: jest.fn(async (id: string) => void secrets.delete(id)),
    },
    randomUUID: () => "import-1",
  }
}

const reviewed = {
  label: "Example",
  runtimeTargetId: "local",
  approvedOrigins: ["https://api.example.test"],
  operations: { createItem: { risk: "write" as const }, listItems: { risk: "read" as const } },
}

describe("OpenAPI importer", () => {
  it("fetches reviewed external refs with credentials omitted and manual redirects", async () => {
    const runtime = deps()
    const inspection = await loadOpenApiFromUrl(
      "https://api.example.test/openapi.yaml",
      { approvedExternalRefOrigins: ["https://schemas.example.test"] },
      runtime
    )

    expect(runtime.fetch).toHaveBeenCalledTimes(2)
    expect(runtime.fetch).toHaveBeenCalledWith(
      "https://schemas.example.test/common.yaml",
      expect.objectContaining({
        credentials: "omit",
        redirect: "manual",
        blockPrivateHosts: true,
        maxResponseBytes: 2 * 1024 * 1024,
      })
    )
    expect(inspection.externalDocuments).toEqual({
      "https://schemas.example.test/common.yaml": EXTERNAL,
    })
    expect(inspection.provider.operations[0].inputSchema.properties).toMatchObject({
      body: { properties: { name: { type: "string" } } },
    })
  })

  it("asks for the other origins before anything is sent to them", async () => {
    const runtime = deps()
    await expect(
      loadOpenApiFromUrl("https://api.example.test/openapi.yaml", {}, runtime)
    ).rejects.toMatchObject({
      code: "external-origins",
      details: ["https://schemas.example.test"],
    })
    expect(runtime.fetch).toHaveBeenCalledTimes(1)
  })

  it("compiles once, however many layers of documents there are", async () => {
    const runtime = deps()
    const layers = 6
    runtime.fetch.mockImplementation(async (input) => {
      const layer = Number(/layer-(\d+)/.exec(String(input))?.[1])
      return new Response(
        JSON.stringify(
          layer === layers ? { type: "string" } : { items: { $ref: `layer-${layer + 1}.json` } }
        )
      )
    })
    jest.mocked(compileOpenApiDocument).mockClear()
    const document = JSON.stringify({
      openapi: "3.1.0",
      info: { title: "L", version: "1" },
      paths: {
        "/a": {
          get: {
            operationId: "a",
            responses: {
              "200": { content: { "application/json": { schema: { $ref: "layer-1.json" } } } },
            },
          },
        },
      },
    })
    const inspection = await inspectOpenApiDocument(
      { document, sourceKind: "url", sourceUrl: "https://api.example.test/openapi.json" },
      runtime
    )
    expect(runtime.fetch).toHaveBeenCalledTimes(layers)
    expect(compileOpenApiDocument).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(inspection.provider.operations[0].outputSchema)).toContain("string")
  })

  it("bounds every download by what is left of the total", async () => {
    const runtime = deps()
    const refs = Array.from({ length: 6 }, (_, index) => `big-${index}.json`)
    const big = JSON.stringify({ type: "string", pad: "x".repeat(1.9 * 1024 * 1024) })
    runtime.fetch.mockImplementation(async (_input, init) => {
      const limit = (init as { maxResponseBytes: number }).maxResponseBytes
      if (big.length > limit) throw new ResponseTooLargeError(limit)
      return new Response(big)
    })
    const document = JSON.stringify({
      openapi: "3.1.0",
      info: { title: "L", version: "1" },
      paths: {
        "/a": {
          get: {
            responses: {
              "200": {
                content: {
                  "application/json": { schema: { allOf: refs.map(($ref) => ({ $ref })) } },
                },
              },
            },
          },
        },
      },
    })
    await expect(
      inspectOpenApiDocument(
        { document, sourceKind: "url", sourceUrl: "https://api.example.test/openapi.json" },
        runtime
      )
    ).rejects.toMatchObject({ code: "external-too-large" })
    const limits = runtime.fetch.mock.calls.map(
      ([, init]) => (init as { maxResponseBytes: number }).maxResponseBytes
    )
    expect(limits).toHaveLength(5)
    expect(limits[4]).toBe(8 * 1024 * 1024 - 4 * big.length)
  })

  it("rejects private and redirecting remote specs before parsing", async () => {
    const runtime = deps()
    await expect(loadOpenApiFromUrl("http://127.0.0.1/spec", {}, runtime)).rejects.toThrow(
      "must use HTTPS"
    )
    await expect(loadOpenApiFromUrl("https://10.0.0.1/spec", {}, runtime)).rejects.toMatchObject({
      code: "blocked-source",
    })
    runtime.fetch.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: "https://other.test/spec" } })
    )
    await expect(
      loadOpenApiFromUrl("https://api.example.test/openapi.yaml", {}, runtime)
    ).rejects.toMatchObject({
      message: "OpenAPI document redirects require a new origin review",
      details: ["https://other.test/spec"],
    })
    // What a browser answers for a redirect it was told not to follow.
    const opaque = Object.defineProperties(new Response(null), {
      type: { value: "opaqueredirect" },
      status: { value: 0 },
    })
    runtime.fetch.mockResolvedValueOnce(opaque)
    await expect(
      loadOpenApiFromUrl("https://api.example.test/openapi.yaml", {}, runtime)
    ).rejects.toMatchObject({ code: "redirected" })
  })
})

describe("OpenAPI installation", () => {
  const inspect = (runtime: ReturnType<typeof deps>) =>
    inspectOpenApiDocument({ document: LOCAL, sourceKind: "file" }, runtime)

  it("requires origin and risk review before persisting a connected account", async () => {
    const runtime = deps()
    const inspection = await inspect(runtime)
    await expect(
      installReviewedOpenApi({ ...reviewed, inspection, operations: {} }, runtime)
    ).rejects.toThrow("Every OpenAPI operation risk must be reviewed")
    for (const approvedOrigins of [[], ["https://elsewhere.example.test"]]) {
      await expect(
        installReviewedOpenApi({ ...reviewed, inspection, approvedOrigins }, runtime)
      ).rejects.toMatchObject({ code: "origins-not-approved" })
    }
    await expect(
      installReviewedOpenApi(
        { ...reviewed, inspection, serverUrl: "https://eu.example.test/" },
        runtime
      )
    ).rejects.toMatchObject({ code: "origins-not-approved" })
    expect(runtime.persist).not.toHaveBeenCalled()

    const installed = await installReviewedOpenApi(
      { ...reviewed, inspection, credentials: { token: { secret: " tok " } } },
      runtime
    )
    expect(installed.row).toMatchObject({
      trust: "untrusted",
      operations: reviewed.operations,
      approvedOrigins: ["https://api.example.test"],
    })
    expect(installed.connection).toMatchObject({
      status: "connected",
      providerRef: { kind: "openapi", importId: installed.row.id },
    })
    expect(runtime.persist).toHaveBeenCalledWith(installed.row, installed.connection)
  })

  it("keeps the sign-in in the secret store and out of the rows", async () => {
    const runtime = deps()
    const installed = await installReviewedOpenApi(
      {
        ...reviewed,
        inspection: await inspect(runtime),
        credentials: { token: { secret: "s3cret-token" } },
      },
      runtime
    )
    expect(runtime.credentials.secrets.get(installed.row.id)).toEqual({
      token: { secret: "s3cret-token" },
    })
    expect(JSON.stringify(runtime.persist.mock.calls)).not.toContain("s3cret-token")
  })

  it("waits for a sign-in the operations need", async () => {
    const runtime = deps()
    const installed = await installReviewedOpenApi(
      { ...reviewed, inspection: await inspect(runtime) },
      runtime
    )
    expect(installed.connection.status).toBe("needs-auth")
  })

  it("leaves no secret behind when the rows cannot be written", async () => {
    const runtime = deps()
    runtime.persist.mockRejectedValueOnce(new Error("quota"))
    await expect(
      installReviewedOpenApi(
        {
          ...reviewed,
          inspection: await inspect(runtime),
          credentials: { token: { secret: "tok" } },
        },
        runtime
      )
    ).rejects.toThrow("quota")
    expect([...runtime.credentials.secrets.values()]).toEqual([{}])
  })

  it("compiles the stored row as it was reviewed, without what was left out", async () => {
    const runtime = deps()
    const { row } = await installReviewedOpenApi(
      {
        ...reviewed,
        inspection: await inspect(runtime),
        operations: {
          createItem: { risk: "destructive" },
          listItems: { risk: "read", disabled: true },
        },
      },
      runtime
    )
    // `dropItems` signs in with a scheme nobody declared, so it was never reviewed.
    expect(compileOpenApiImport(structuredClone(row)).operations).toEqual([
      expect.objectContaining({ operationId: "createItem", risk: "destructive" }),
    ])
  })

  it("replaces an import under the same ids and keeps its sign-in", async () => {
    const runtime = deps()
    const inspection = await inspect(runtime)
    const first = await installReviewedOpenApi(
      { ...reviewed, inspection, credentials: { token: { secret: "tok" } } },
      runtime
    )
    const second = await installReviewedOpenApi(
      {
        ...reviewed,
        inspection,
        operations: { ...reviewed.operations, createItem: { risk: "destructive" } },
        replaces: first,
      },
      { ...runtime, randomUUID: () => "import-2" }
    )
    expect(second.row.id).toBe(first.row.id)
    expect(second.connection).toMatchObject({ id: first.connection.id, status: "connected" })
    expect(second.connection.providerFingerprint).not.toBe(first.connection.providerFingerprint)
    expect(runtime.credentials.secrets.get(first.row.id)).toEqual({ token: { secret: "tok" } })
  })

  it("applies other server settings without fetching again", async () => {
    const runtime = deps()
    const document = LOCAL.replace(
      /servers:.*/,
      'servers: [{ url: "https://{host}.example.test", variables: { host: { default: demo } } }]'
    )
    const inspection = await inspectOpenApiDocument({ document, sourceKind: "file" }, runtime)
    const changed = withOpenApiServers(inspection, { serverVariables: { host: "acme" } })
    expect(changed.provider.allowedOrigins).toEqual(["https://acme.example.test"])
    expect(changed.serverVariables).toEqual({ host: "acme" })
    expect(runtime.fetch).not.toHaveBeenCalled()
  })
})
