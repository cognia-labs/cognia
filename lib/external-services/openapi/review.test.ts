import type { OpenApiImportRow } from "@cognia/plugin-contract/types/external-service"

import { compileOpenApiDocument, type CompileOpenApiOptions } from "./compiler"
import {
  applyOpenApiServers,
  openApiReviewChange,
  reviewedOpenApiOperations,
  reviewOpenApiOperation,
  startOpenApiReview,
  toggleOpenApiOrigin,
} from "./review"

const compile = (overrides: object = {}, options: CompileOpenApiOptions = {}) =>
  compileOpenApiDocument(
    {
      openapi: "3.1.0",
      info: { title: "Files", version: "1" },
      servers: [{ url: "https://api.test/v1" }, { url: "https://eu.api.test/v1" }],
      components: { securitySchemes: { sso: { type: "openIdConnect" } } },
      paths: {
        "/files": {
          get: { operationId: "listFiles", responses: {} },
          post: {
            operationId: "upload",
            servers: [{ url: "https://upload.test" }],
            responses: {},
          },
        },
        "/admin": {
          get: { operationId: "admin", security: [{ sso: [] }], responses: {} },
        },
      },
      ...overrides,
    },
    options
  )

const before = (provider: ReturnType<typeof compile>, row: Partial<OpenApiImportRow>) => ({
  provider,
  row: { operations: {}, approvedOrigins: [], ...row } as OpenApiImportRow,
})

describe("reviewing an API", () => {
  it("starts from the first server and the origins some operations need", () => {
    const review = startOpenApiReview(compile())
    expect(review).toEqual({
      approvedOrigins: ["https://api.test", "https://upload.test"],
      serverUrl: "https://api.test/v1",
      // One that cannot be called has nothing to review.
      operations: { listFiles: { risk: "read" }, upload: { risk: "write" } },
    })
  })

  it("keeps the last review and points at what is new or different", () => {
    const provider = compile()
    const admin = provider.operations.find(({ operationId }) => operationId === "admin")!
    const last = before(provider, {
      approvedOrigins: ["https://eu.api.test", "https://gone.test"],
      serverUrl: "https://eu.api.test/v1",
      operations: { listFiles: { risk: "write", disabled: true }, upload: { risk: "read" } },
    })
    const next = compile({
      paths: {
        "/files": { get: { operationId: "listFiles", responses: {} } },
        "/files/all": { delete: { operationId: "upload", responses: {} } },
        "/more": { get: { operationId: "more", responses: {} } },
      },
    })
    expect(next.operations.map((entry) => openApiReviewChange(entry, last))).toEqual([
      undefined,
      "changed",
      "new",
    ])
    expect(openApiReviewChange(next.operations[2], undefined)).toBeUndefined()
    expect(openApiReviewChange(admin, last)).toBeUndefined()
    expect(startOpenApiReview(next, last)).toEqual({
      approvedOrigins: ["https://eu.api.test"],
      serverUrl: "https://eu.api.test/v1",
      operations: {
        // Left out stays left out; its risk is read from the document again.
        listFiles: { risk: "read", disabled: true },
        // The id now deletes: what was said about it no longer applies.
        upload: { risk: "destructive" },
        more: { risk: "read" },
      },
    })
  })

  it("adds the operations a base address makes callable", () => {
    const relative = { servers: [{ url: "/v1" }], paths: { "/a": { get: { responses: {} } } } }
    const review = startOpenApiReview(compile(relative))
    expect(review).toEqual({ approvedOrigins: [], operations: {} })
    const filled = compile(relative, { serverBaseUrl: "https://own.test" })
    expect(applyOpenApiServers(review, filled)).toEqual({
      approvedOrigins: ["https://own.test"],
      serverUrl: "https://own.test/v1",
      operations: { "get:/a": { risk: "read" } },
    })
  })

  it("follows the approved origins and the operations left in", () => {
    const provider = compile()
    let review = startOpenApiReview(provider)
    const callable = () =>
      reviewedOpenApiOperations(provider, review).map(({ operationId }) => operationId)
    expect(callable()).toEqual(["listFiles", "upload"])

    review = toggleOpenApiOrigin(review, provider, "https://upload.test", false)
    expect(callable()).toEqual(["listFiles"])
    review = toggleOpenApiOrigin(review, provider, "https://eu.api.test", true)
    review = toggleOpenApiOrigin(review, provider, "https://api.test", false)
    expect(review.serverUrl).toBe("https://eu.api.test/v1")
    review = toggleOpenApiOrigin(review, provider, "https://eu.api.test", false)
    expect(review).not.toHaveProperty("serverUrl")

    review = reviewOpenApiOperation(startOpenApiReview(provider), "listFiles", { enabled: false })
    review = reviewOpenApiOperation(review, "listFiles", { risk: "write" })
    expect(review.operations.listFiles).toEqual({ risk: "write", disabled: true })
    expect(callable()).toEqual(["upload"])
    review = reviewOpenApiOperation(review, "listFiles", { enabled: true })
    expect(review.operations.listFiles).toEqual({ risk: "write" })
  })
})
