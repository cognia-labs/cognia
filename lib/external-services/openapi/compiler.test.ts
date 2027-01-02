import {
  compileOpenApiDocument,
  isCallable,
  OpenApiCompileError,
  responseBodySchema,
  responseForStatus,
  type CompiledOpenApiOperation,
  type CompileOpenApiOptions,
} from "./compiler"
import { OpenApiReferenceScan } from "./document"

const SPEC = `
openapi: 3.2.0
info:
  title: Example
  version: 1.0.0
servers:
  - url: https://api.example.test/v1
paths:
  /issues/{issueId}:
    parameters:
      - name: issueId
        in: path
        required: true
        schema: { type: string }
    get:
      operationId: getIssue
      responses:
        '200':
          description: ok
          content:
            application/json:
              schema: { $ref: '#/components/schemas/Issue' }
    patch:
      operationId: updateIssue
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              properties:
                title: { type: string }
      responses:
        '200': { description: ok }
    delete:
      operationId: deleteIssue
      responses:
        '204': { description: deleted }
webhooks:
  issueChanged:
    post:
      operationId: issueChanged
      responses:
        '200': { description: accepted }
components:
  securitySchemes:
    bearer:
      type: http
      scheme: bearer
  schemas:
    Issue:
      type: object
      properties:
        id: { type: string }
`

describe("OpenAPI compiler", () => {
  it("normalizes operations, schemas, origins, auth, and risk for OpenAPI 3.2", () => {
    const result = compileOpenApiDocument(SPEC, {
      sourceUrl: "https://specs.example.test/openapi.yaml",
    })

    expect(result.version).toBe("3.2.0")
    expect(result.allowedOrigins).toEqual(["https://api.example.test"])
    expect(result.securitySchemes).toEqual([
      expect.objectContaining({ id: "bearer", type: "http", scheme: "bearer" }),
    ])
    expect(result.operations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ operationId: "getIssue", method: "GET", risk: "read" }),
        expect.objectContaining({ operationId: "updateIssue", method: "PATCH", risk: "write" }),
        expect.objectContaining({
          operationId: "deleteIssue",
          method: "DELETE",
          risk: "destructive",
        }),
      ])
    )
    expect(
      result.operations.find((operation) => operation.operationId === "getIssue")?.outputSchema
    ).toMatchObject({ type: "object", properties: { id: { type: "string" } } })
    expect(result.webhooks).toEqual([
      expect.objectContaining({ id: "issueChanged", enabled: false }),
    ])
  })

  it.each(["3.0.4", "3.1.2", "3.2.0"])("accepts supported OpenAPI %s documents", (version) => {
    expect(
      compileOpenApiDocument({
        openapi: version,
        info: { title: "Example", version: "1" },
        paths: {},
      }).version
    ).toBe(version)
  })

  it("rejects external refs that are not explicitly approved", () => {
    const spec = {
      openapi: "3.1.2",
      info: { title: "Example", version: "1" },
      paths: {
        "/items": {
          get: {
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: { $ref: "https://evil.example/schema.json#/Item" },
                  },
                },
              },
            },
          },
        },
      },
    }

    expect(() =>
      compileOpenApiDocument(spec, { sourceUrl: "https://api.example.test/openapi.json" })
    ).toThrow(new OpenApiCompileError("external-ref-origin-not-approved"))
  })

  it("resolves pre-fetched same-origin and approved cross-origin documents", () => {
    const compiled = compileOpenApiDocument(
      {
        openapi: "3.2.0",
        info: { title: "External refs", version: "1" },
        servers: [{ url: "https://api.example.test" }],
        paths: {
          "/items": {
            post: {
              operationId: "createItem",
              requestBody: {
                required: true,
                content: {
                  "application/json": {
                    schema: { $ref: "https://schemas.example.test/common.yaml#/$defs/Item" },
                  },
                },
              },
              responses: { "204": { description: "ok" } },
            },
          },
        },
      },
      {
        sourceUrl: "https://api.example.test/openapi.json",
        approvedExternalOrigins: ["https://schemas.example.test"],
        externalDocuments: {
          "https://schemas.example.test/common.yaml": {
            $defs: {
              Item: {
                type: "object",
                required: ["name"],
                properties: { name: { type: "string" } },
              },
            },
          },
        },
      }
    )

    expect((compiled.operations[0].inputSchema.properties as Record<string, unknown>).body).toEqual(
      expect.objectContaining({ required: ["name"] })
    )
  })

  it("rejects credentials embedded in server URLs", () => {
    expect(() =>
      compileOpenApiDocument({
        openapi: "3.0.3",
        info: { title: "Unsafe", version: "1" },
        servers: [{ url: "https://token@example.test" }],
        paths: {},
      })
    ).toThrow(expect.objectContaining({ code: "credentials-in-server-url" }))
  })

  it("rejects cyclic local references instead of recursing indefinitely", () => {
    expect(() =>
      compileOpenApiDocument({
        openapi: "3.1.2",
        info: { title: "Example", version: "1" },
        components: { schemas: { Loop: { $ref: "#/components/schemas/Loop" } } },
        paths: {
          "/loop": {
            get: {
              responses: {
                "200": {
                  description: "ok",
                  content: {
                    "application/json": { schema: { $ref: "#/components/schemas/Loop" } },
                  },
                },
              },
            },
          },
        },
      })
    ).toThrow(new OpenApiCompileError("cyclic-ref"))
  })
})

type Json = Record<string, unknown>

/** One operation of a document made of `operation`, `pathItem` and `document` parts. */
function compileOne(
  operation: Json,
  {
    pathItem = {},
    document = {},
    path = "/things",
    method = "get",
    options = {} as CompileOpenApiOptions,
  } = {}
): CompiledOpenApiOperation {
  return compileOpenApiDocument(
    {
      openapi: "3.1.0",
      info: { title: "T", version: "1" },
      servers: [{ url: "https://api.example.test" }],
      paths: {
        [path]: {
          ...pathItem,
          [method]: {
            operationId: "op",
            responses: { "200": { description: "ok" } },
            ...operation,
          },
        },
      },
      ...document,
    },
    options
  ).operations[0]
}

const jsonBody = (schema: Json) => ({ content: { "application/json": { schema } } })

describe("OpenAPI responses by status", () => {
  const operation = compileOne({
    responses: {
      "200": jsonBody({ type: "object", required: ["id"], properties: { id: { type: "string" } } }),
      "202": jsonBody({
        type: "object",
        required: ["job"],
        properties: { job: { type: "string" } },
      }),
      "204": { description: "nothing" },
      "404": jsonBody({ type: "object", required: ["code"] }),
      "4xx": jsonBody({ type: "object", required: ["error"] }),
      default: {
        content: {
          "application/problem+json": { schema: { type: "object", required: ["title"] } },
          "text/*": { schema: { type: "string" } },
        },
      },
    },
  })
  const schemaFor = (status: number, type = "application/json") => {
    const response = responseForStatus(operation, status)
    return response && responseBodySchema(response, type)
  }

  it("takes the exact status, then its range, then default", () => {
    expect(schemaFor(200)).toMatchObject({ required: ["id"] })
    expect(schemaFor(202)).toMatchObject({ required: ["job"] })
    expect(schemaFor(404)).toMatchObject({ required: ["code"] })
    expect(schemaFor(422)).toMatchObject({ required: ["error"] })
    expect(schemaFor(503, "application/problem+json; charset=utf-8")).toMatchObject({
      required: ["title"],
    })
    expect(schemaFor(503, "text/html")).toMatchObject({ type: "string" })
    expect(responseForStatus(operation, 204)?.content).toEqual([])
  })

  it("shows the success body, not the first one listed", () => {
    expect(operation.outputSchema).toMatchObject({ required: ["id"] })
  })
})

describe("OpenAPI parameters", () => {
  const query = (name: string, more: Json = {}) => ({
    name,
    in: "query",
    schema: { type: "string" },
    ...more,
  })

  it("lets an operation override a path parameter before anything is required", () => {
    const operation = compileOne(
      { parameters: [query("page", { required: false }), { ...query("page"), in: "header" }] },
      {
        pathItem: {
          parameters: [query("page", { required: true }), query("size", { required: true })],
        },
      }
    )
    expect(operation.inputSchema).toMatchObject({
      required: ["query"],
      properties: { query: { required: ["size"] } },
    })
    expect(operation.parameters.map(({ in: at, name, required }) => [at, name, required])).toEqual([
      ["query", "page", false],
      ["query", "size", true],
      ["header", "page", false],
    ])
  })

  it("matches header names without regard to case", () => {
    const operation = compileOne(
      { parameters: [{ ...query("x-trace"), in: "header" }] },
      { pathItem: { parameters: [{ ...query("X-Trace"), in: "header", required: true }] } }
    )
    expect(operation.parameters).toEqual([
      expect.objectContaining({ name: "x-trace", required: false }),
    ])
  })

  it("fills in a template name nobody described, and requires every path parameter", () => {
    const operation = compileOne(
      { parameters: [{ name: "id", in: "path", schema: { type: "integer" } }] },
      { path: "/things/{id}/{part}" }
    )
    expect(operation.inputSchema.properties).toMatchObject({
      path: { required: ["id", "part"], properties: { part: { type: "string" } } },
    })
  })

  it("names what it cannot write, and blocks only when it is required", () => {
    const parameters = [
      query("a", { style: "pipeDelimited", explode: true }),
      query("b", { style: "deepObject", required: true }),
    ]
    const operation = compileOne({ parameters })
    expect(operation.limitations).toEqual([
      {
        code: "unsupported-parameter",
        detail: "query: a (style: pipeDelimited, explode: true)",
        blocking: false,
      },
      {
        code: "unsupported-parameter",
        detail: "query: b (style: deepObject, type: string)",
        blocking: true,
      },
    ])
    expect(isCallable(operation)).toBe(false)
  })

  it("ignores header parameters the body and the sign-in decide", () => {
    const parameters = ["Accept", "Content-Type", "Authorization"].map((name) => ({
      ...query(name),
      in: "header",
      required: true,
    }))
    const operation = compileOne({ parameters })
    expect(operation).toMatchObject({ parameters: [], limitations: [] })
  })
})

describe("OpenAPI request body selection", () => {
  const post = (content: Json, required = true) =>
    compileOne({ requestBody: { required, content } }, { method: "post" })

  it("takes the media type it can write", () => {
    expect(
      post({
        "application/octet-stream": {},
        "application/x-www-form-urlencoded": { schema: { type: "object" } },
      }).requestBody
    ).toMatchObject({ contentType: "application/x-www-form-urlencoded", kind: "form" })
  })

  it("takes text as text, whatever the schema says", () => {
    expect(post({ "application/xml": { schema: { type: "object" } } }).inputSchema).toMatchObject({
      properties: { body: { type: "string" } },
    })
  })

  it("says which body it cannot write", () => {
    expect(post({ "application/octet-stream": {} }).limitations).toEqual([
      { code: "unsupported-request-body", detail: "application/octet-stream", blocking: true },
    ])
    const optional = post({ "image/png": {} }, false)
    expect(optional.limitations).toEqual([
      { code: "unsupported-request-body", detail: "image/png", blocking: false },
    ])
    expect(optional.inputSchema.properties).not.toHaveProperty("body")
  })

  it("leaves out an optional file of a form and blocks on a required one", () => {
    const schema = {
      type: "object",
      properties: { name: { type: "string" }, file: { type: "string", format: "binary" } },
    }
    const optional = post({ "multipart/form-data": { schema } })
    expect(optional.limitations).toEqual([
      { code: "unsupported-request-body", detail: "multipart/form-data: file", blocking: false },
    ])
    expect(optional.inputSchema.properties).toMatchObject({
      body: { properties: { name: { type: "string" } } },
    })
    expect(
      isCallable(post({ "multipart/form-data": { schema: { ...schema, required: ["file"] } } }))
    ).toBe(false)
  })
})

describe("OpenAPI sign-in", () => {
  const securitySchemes = {
    key: { type: "apiKey", in: "query", name: "key" },
    basic: { type: "http", scheme: "Basic" },
    oauth: { type: "oauth2", flows: {} },
    oidc: { type: "openIdConnect", openIdConnectUrl: "https://id.example.test" },
    tls: { type: "mutualTLS" },
    digest: { type: "http", scheme: "digest" },
  }
  const secured = (security: unknown, document: Json = {}) =>
    compileOne({ security }, { document: { components: { securitySchemes }, ...document } })

  it.each([
    ["oauth", "oauth (oauth2)"],
    ["oidc", "oidc (openIdConnect)"],
    ["tls", "tls (mutualTLS)"],
    ["digest", "digest (digest)"],
    ["nobody", "nobody (undeclared)"],
  ])("names %s as a sign-in it does not support", (id, detail) => {
    expect(secured([{ [id]: [] }]).limitations).toEqual([
      { code: "unsupported-auth", detail, blocking: true },
    ])
  })

  it("is enough when one alternative works, and not when half of one does", () => {
    expect(isCallable(secured([{ oauth: [] }, { key: [] }]))).toBe(true)
    expect(isCallable(secured([{ oauth: [] }, {}]))).toBe(true)
    expect(isCallable(secured([{ oauth: [], basic: [] }]))).toBe(false)
  })

  it("applies the document's sign-in unless the operation has its own", () => {
    const document = { security: [{ oauth: [] }] }
    expect(secured(undefined, document).security).toEqual([{ oauth: [] }])
    expect(isCallable(secured(undefined, document))).toBe(false)
    expect(isCallable(secured([], document))).toBe(true)
  })

  it("does not ask for a key parameter the sign-in already sends", () => {
    const operation = compileOne(
      {
        security: [{ key: [] }],
        parameters: [{ name: "key", in: "query", required: true, schema: { type: "string" } }],
      },
      { document: { components: { securitySchemes } } }
    )
    expect(operation).toMatchObject({ parameters: [], limitations: [] })
  })
})

describe("OpenAPI servers", () => {
  const compile = (document: Json, options: CompileOpenApiOptions = {}) =>
    compileOpenApiDocument(
      {
        openapi: "3.0.3",
        info: { title: "T", version: "1" },
        paths: { "/a": { get: { operationId: "a", responses: {} } } },
        ...document,
      },
      options
    )

  it("lists a server it cannot use instead of refusing the document", () => {
    const provider = compile({
      servers: [{ url: "http://api.example.test" }, { url: "https://api.example.test" }],
    })
    expect(provider.allowedOrigins).toEqual(["https://api.example.test"])
    expect(provider.unusableServers).toEqual([
      { url: "http://api.example.test", reason: "insecure" },
    ])
  })

  it("needs an address for a file with relative servers", () => {
    const document = { servers: [{ url: "/v1" }] }
    expect(compile(document).operations[0].limitations).toEqual([
      { code: "no-server", blocking: true },
    ])
    expect(compile(document, { serverBaseUrl: "https://api.example.test/x" }).servers).toEqual([
      { url: "https://api.example.test/v1", origin: "https://api.example.test" },
    ])
  })

  it("is served from where the document is when it lists no server", () => {
    expect(
      compile({}, { sourceUrl: "https://api.example.test/spec/openapi.json" }).servers
    ).toEqual([{ url: "https://api.example.test/", origin: "https://api.example.test" }])
  })

  it("fills server variables in, within the values the document allows", () => {
    const document = {
      servers: [
        {
          url: "https://{tenant}.example.test/{version}",
          variables: {
            tenant: { default: "demo" },
            version: { default: "v1", enum: ["v1", "v2"] },
          },
        },
      ],
    }
    expect(compile(document).serverVariables).toEqual([
      { name: "tenant", default: "demo" },
      { name: "version", default: "v1", enum: ["v1", "v2"] },
    ])
    expect(
      compile(document, { serverVariables: { tenant: "acme", version: "v9" } }).servers[0].url
    ).toBe("https://acme.example.test/v1")
  })

  it("lets a path and an operation name their own server", () => {
    const provider = compile({
      servers: [{ url: "https://api.example.test" }],
      paths: {
        "/up": {
          servers: [{ url: "https://files.example.test" }],
          post: { operationId: "up", responses: {} },
          get: {
            operationId: "down",
            servers: [{ url: "https://cdn.example.test" }],
            responses: {},
          },
        },
      },
    })
    expect(provider.operations.map((entry) => entry.serverUrls)).toEqual([
      ["https://cdn.example.test/"],
      ["https://files.example.test/"],
    ])
    expect(provider.allowedOrigins).toHaveLength(3)
  })
})

describe("OpenAPI schemas", () => {
  const withSchemas = (schemas: Json, ref: string, openapi = "3.1.0") =>
    compileOpenApiDocument({
      openapi,
      info: { title: "T", version: "1" },
      servers: [{ url: "https://api.example.test" }],
      components: { schemas },
      paths: {
        "/a": {
          post: {
            operationId: "a",
            requestBody: jsonBody({ $ref: `#/components/schemas/${ref}` }),
            responses: { "200": jsonBody({ $ref: `#/components/schemas/${ref}` }) },
          },
        },
      },
    }).operations[0]

  it("cuts a schema that contains itself", () => {
    const node = {
      type: "object",
      properties: {
        id: { type: "string" },
        children: { type: "array", items: { $ref: "#/components/schemas/Node" } },
      },
    }
    expect(withSchemas({ Node: node }, "Node").outputSchema).toEqual({
      type: "object",
      properties: { id: { type: "string" }, children: { type: "array", items: {} } },
    })
  })

  it("keeps a schema that doubles at every level within a budget", () => {
    const schemas: Json = { L0: { type: "string" } }
    for (let level = 1; level <= 24; level += 1) {
      const $ref = `#/components/schemas/L${level - 1}`
      schemas[`L${level}`] = { type: "object", properties: { a: { $ref }, b: { $ref } } }
    }
    expect(JSON.stringify(withSchemas(schemas, "L24").outputSchema).length).toBeLessThan(200_000)
  })

  it("asks for no read-only property and expects no write-only one", () => {
    const user = {
      type: "object",
      required: ["id", "password"],
      properties: {
        id: { type: "string", readOnly: true },
        password: { type: "string", writeOnly: true },
      },
    }
    const operation = withSchemas({ User: user }, "User")
    expect(operation.inputSchema.properties).toMatchObject({ body: { required: ["password"] } })
    expect(operation.outputSchema).toMatchObject({ required: ["id"] })
  })

  it("reads the 3.0 spelling of a nullable value", () => {
    const schema = { type: "object", properties: { a: { type: "string", nullable: true } } }
    expect(withSchemas({ S: schema }, "S", "3.0.3").outputSchema).toMatchObject({
      properties: { a: { type: ["string", "null"] } },
    })
  })

  it("does not resolve what no operation uses", () => {
    expect(
      withSchemas({ Used: { type: "string" }, Broken: { $ref: "#/nowhere" } }, "Used").outputSchema
    ).toEqual({ type: "string" })
  })
})

describe("OpenAPI reference scan", () => {
  const document = (ref: string) =>
    JSON.stringify({
      openapi: "3.1.0",
      paths: { "/a": { get: { responses: { "200": jsonBody({ $ref: ref }) } } } },
    })

  it("asks for each document once and only for what is reached in it", () => {
    const scan = new OpenApiReferenceScan(
      document("common.json#/Used"),
      "https://specs.example.test/openapi.json"
    )
    expect(scan.missing()).toEqual(["https://specs.example.test/common.json"])
    scan.provide(
      "https://specs.example.test/common.json",
      JSON.stringify({
        Used: {
          properties: { example: { $ref: "deep.json#/A" }, self: { $ref: "openapi.json#/paths" } },
          example: { $ref: "https://never.example.test/x.json" },
        },
        Unused: { $ref: "https://never.example.test/y.json" },
      })
    )
    expect(scan.missing()).toEqual(["https://specs.example.test/deep.json"])
    scan.provide("https://specs.example.test/deep.json", '{"A":{"type":"string"}}')
    expect(scan.missing()).toEqual([])
  })

  it("says a file cannot have relative references", () => {
    expect(() => new OpenApiReferenceScan(document("common.json"))).toThrow(
      expect.objectContaining({ code: "relative-ref-without-source" })
    )
  })
})
