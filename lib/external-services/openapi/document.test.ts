import {
  MAX_OPENAPI_DOCUMENT_BYTES,
  OpenApiReferenceScan,
  OpenApiResolver,
  parseOpenApiSource,
} from "./document"

describe("reading a document", () => {
  it("takes JSON, YAML and a byte order mark", () => {
    for (const source of ['{"a": 1}', "a: 1", '\uFEFF{"a": 1}', "{a: 1}"]) {
      expect(parseOpenApiSource(source)).toEqual({ a: 1 })
    }
  })

  it.each([
    ["a list", "[1]", "invalid-document"],
    ["a repeated key", "a: 1\na: 2", "invalid-document"],
    ["more than 2 MiB", `a: ${"x".repeat(MAX_OPENAPI_DOCUMENT_BYTES)}`, "document-too-large"],
    ["2 MiB of characters that are wider", `a: ${"文".repeat(800_000)}`, "document-too-large"],
  ])("refuses %s", (_name, source, code) => {
    expect(() => parseOpenApiSource(source)).toThrow(expect.objectContaining({ code }))
  })
})

describe("finding referenced documents", () => {
  const scan = (root: object) =>
    new OpenApiReferenceScan({ openapi: "3.1.0", ...root }, "https://specs.test/api/main.yaml")

  it("follows references from document to document, each once", () => {
    const found = scan({
      paths: {
        "/a": { $ref: "paths.yaml#/a" },
        "/b": { get: { responses: { "200": { $ref: "https://other.test/r.yaml#/ok" } } } },
      },
    })
    expect(found.missing().sort()).toEqual([
      "https://other.test/r.yaml",
      "https://specs.test/api/paths.yaml",
    ])
    found.provide("https://specs.test/api/paths.yaml", "a: { $ref: 'deep/a.yaml' }\nb: {}")
    found.provide("https://other.test/r.yaml", "ok: { description: fine }")
    expect(found.missing()).toEqual(["https://specs.test/api/deep/a.yaml"])
    found.provide("https://specs.test/api/deep/a.yaml", "$ref: '../paths.yaml#/b'")
    expect(found.missing()).toEqual([])
  })

  it("does not fetch what only looks like a reference, or what nothing uses", () => {
    expect(
      scan({
        components: { schemas: { Unused: { $ref: "https://other.test/unused.yaml" } } },
        paths: {
          "/a": {
            get: {
              responses: {
                "200": {
                  content: {
                    "application/json": {
                      example: { $ref: "https://other.test/example.yaml" },
                      // A property that is called "$ref".
                      schema: { type: "object", properties: { $ref: { type: "string" } } },
                    },
                  },
                },
              },
            },
          },
        },
      }).missing()
    ).toEqual([])
  })
})

describe("resolving schemas", () => {
  const resolve = (schemas: object, direction: "request" | "response" = "request") => {
    const resolver = new OpenApiResolver({ openapi: "3.1.0", components: { schemas } }, {})
    return resolver.schema({ $ref: "#/components/schemas/A" }, resolver.main, direction)
  }

  it("cuts a schema that holds itself instead of refusing the document", () => {
    expect(
      resolve({
        A: { type: "object", properties: { child: { $ref: "#/components/schemas/A" } } },
      })
    ).toEqual({ type: "object", properties: { child: {} } })
  })

  it("asks for no read-only property and promises no write-only one", () => {
    const A = {
      type: "object",
      required: ["id", "password"],
      properties: {
        id: { type: "string", readOnly: true },
        password: { type: "string", writeOnly: true },
      },
    }
    expect(resolve({ A })).toMatchObject({ required: ["password"] })
    expect(resolve({ A }, "response")).toMatchObject({ required: ["id"] })
  })

  it("reads the nullable and exclusive bounds of OpenAPI 3.0", () => {
    expect(
      resolve({ A: { type: "integer", nullable: true, minimum: 1, exclusiveMinimum: true } })
    ).toEqual({ type: ["integer", "null"], exclusiveMinimum: 1 })
  })

  it("refuses a reference that only leads back to itself", () => {
    expect(() =>
      resolve({
        A: { $ref: "#/components/schemas/B" },
        B: { $ref: "#/components/schemas/A" },
      })
    ).toThrow(expect.objectContaining({ code: "cyclic-ref" }))
  })
})
