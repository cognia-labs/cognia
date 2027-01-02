import type { CompiledOpenApiProvider } from "./compiler"
import { compileOpenApiDocument } from "./compiler"
import { executeOpenApiOperation, projectOpenApiCapabilities, readOpenApiResponse } from "./runtime"
import {
  __resetExternalServiceCatalogForTesting,
  listExternalCapabilities,
  registerExternalServices,
} from "../catalog"

const provider: CompiledOpenApiProvider = compileOpenApiDocument({
  openapi: "3.1.2",
  info: { title: "Issues", version: "1" },
  servers: [{ url: "https://api.example.test/v1" }],
  paths: {
    "/repos/{owner}/{repo}/issues/{number}": {
      patch: {
        operationId: "updateIssue",
        parameters: [
          { name: "owner", in: "path", required: true, schema: { type: "string" } },
          { name: "repo", in: "path", required: true, schema: { type: "string" } },
          { name: "number", in: "path", required: true, schema: { type: "integer" } },
          { name: "notify", in: "query", schema: { type: "boolean" } },
          { name: "x-trace", in: "header", schema: { type: "string" } },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: { title: { type: "string" } },
                required: ["title"],
              },
            },
          },
        },
        responses: { "200": { description: "ok" } },
      },
    },
  },
})

describe("OpenAPI runtime", () => {
  it.each([
    ["header", "X-Service-Token"],
    ["cookie", "session"],
    ["query", "key"],
    ["header", "Connection"],
    ["header", "TE"],
    ["header", "Cookie"],
    ["header", "Transfer-Encoding"],
    ["header", "Content-Length"],
    ["header", "Host"],
  ] as const)("reserves host-owned OpenAPI %s %s", async (location, name) => {
    const operation = {
      operationId: "reserve",
      parameters: [{ in: location, name, schema: { type: "string" } }],
      responses: { "200": { description: "ok" } },
    }
    const secured = compileOpenApiDocument({
      openapi: "3.1.2",
      info: { title: "Secure", version: "1" },
      servers: [{ url: "https://api.example.test" }],
      components: {
        securitySchemes: {
          token: { type: "apiKey", name: "x-service-token", in: "header" },
          session: { type: "apiKey", name: "session", in: "cookie" },
          key: { type: "apiKey", name: "key", in: "query" },
        },
      },
      paths: { "/reserve": { get: operation } },
    })
    const request = jest.fn().mockResolvedValue({ status: 200, headers: {}, text: "{}" })
    await expect(
      executeOpenApiOperation({
        provider: secured,
        operationId: "reserve",
        baseUrl: "https://api.example.test",
        approvedOrigins: ["https://api.example.test"],
        args: { [location]: { [name]: "value" } },
        request,
      })
    ).rejects.toThrow(/host/)
    expect(request).not.toHaveBeenCalled()
  })
  it("serializes a reviewed operation and keeps authentication host-owned", async () => {
    const request = jest.fn().mockResolvedValue({
      status: 200,
      headers: { "content-type": "application/json" },
      text: '{"ok":true}',
    })

    const result = await executeOpenApiOperation({
      provider,
      operationId: "updateIssue",
      baseUrl: "https://api.example.test/v1",
      approvedOrigins: ["https://api.example.test"],
      args: {
        path: { owner: "acme", repo: "app", number: 42 },
        query: { notify: true },
        header: { "x-trace": "trace-1" },
        body: { title: "Fix button" },
      },
      request,
    })

    expect(request).toHaveBeenCalledWith(
      "https://api.example.test/v1/repos/acme/app/issues/42?notify=true",
      {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-trace": "trace-1" },
        body: JSON.stringify({ title: "Fix button" }),
        redirect: "manual",
      }
    )
    expect(result).toEqual(expect.objectContaining({ status: 200, data: { ok: true } }))
    expect(JSON.stringify(request.mock.calls)).not.toContain("authorization")
  })

  it("rejects unreviewed origins and redirects", async () => {
    await expect(
      executeOpenApiOperation({
        provider,
        operationId: "updateIssue",
        baseUrl: "https://evil.example/v1",
        approvedOrigins: ["https://api.example.test"],
        args: { path: { owner: "acme", repo: "app", number: 1 }, body: { title: "Fix" } },
        request: jest.fn(),
      })
    ).rejects.toThrow("OpenAPI request origin is not approved")

    await expect(
      executeOpenApiOperation({
        provider,
        operationId: "updateIssue",
        baseUrl: "https://api.example.test/v1",
        approvedOrigins: ["https://api.example.test"],
        args: { path: { owner: "acme", repo: "app", number: 1 }, body: { title: "Fix" } },
        request: jest.fn().mockResolvedValue({ status: 302, headers: {}, text: "" }),
      })
    ).rejects.toThrow("OpenAPI redirects require a new origin review")
  })

  it("projects compiled operations without changing their provider-native execution", () => {
    __resetExternalServiceCatalogForTesting()
    registerExternalServices("plugin", [
      {
        id: "issues",
        label: "Issues",
        fallbackPolicy: "never",
        providers: [
          {
            id: "api",
            kind: "openapi",
            contributionId: "issues-api",
            priority: 100,
            surfaces: ["chat", "workflow"],
          },
        ],
      },
    ])

    projectOpenApiCapabilities({
      pluginId: "plugin",
      serviceId: "issues",
      providerId: "api",
      surfaces: ["chat", "workflow"],
      provider,
    })

    expect(listExternalCapabilities()).toEqual([
      expect.objectContaining({
        capabilityId: "updateIssue",
        operationId: "updateIssue",
        risk: "write",
        kind: "action",
      }),
    ])
  })
})

describe("OpenAPI requests", () => {
  const compiled = compileOpenApiDocument({
    openapi: "3.1.0",
    info: { title: "T", version: "1" },
    servers: [{ url: "https://api.example.test/v1?tenant=a" }],
    components: { securitySchemes: { oauth: { type: "oauth2" } } },
    paths: {
      "/files/{name}": {
        get: {
          operationId: "file",
          parameters: [
            { name: "name", in: "path", required: true, schema: { type: "string" } },
            { name: "tag", in: "query", schema: { type: "array", items: { type: "string" } } },
            { name: "theme", in: "cookie", schema: { type: "string" } },
          ],
          responses: {
            "200": { content: { "text/csv": {}, "application/json": {}, "image/png": {} } },
          },
        },
        delete: { operationId: "remove", security: [{ oauth: [] }], responses: {} },
      },
      "/notes": {
        post: {
          operationId: "note",
          requestBody: { required: true, content: { "application/x-www-form-urlencoded": {} } },
          responses: {},
        },
      },
    },
  })
  const send = async (operationId: string, args: Record<string, unknown>) => {
    const request = jest.fn().mockResolvedValue({ status: 204, headers: {}, text: "" })
    await executeOpenApiOperation({
      provider: compiled,
      operationId,
      baseUrl: compiled.servers[0].url,
      approvedOrigins: ["https://api.example.test"],
      args,
      request,
    })
    return request.mock.calls[0]
  }

  it("writes the query next to the server's own, and asks for what it can read", async () => {
    expect(
      await send("file", {
        path: { name: "a b/c" },
        query: { tag: ["x y", "z"] },
        cookie: { theme: "d" },
      })
    ).toEqual([
      "https://api.example.test/v1/files/a%20b%2Fc?tenant=a&tag=x%20y&tag=z",
      {
        method: "GET",
        headers: { accept: "application/json, text/csv", cookie: "theme=d" },
        redirect: "manual",
      },
    ])
  })

  it("encodes the body by its media type", async () => {
    expect((await send("note", { body: { text: "a b" } }))[1]).toMatchObject({
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "text=a+b",
    })
  })

  it.each([
    ["a parent path", "file", { path: { name: ".." } }, "parent path"],
    [
      "a name it does not take",
      "file",
      { path: { name: "a" }, query: { q: 1 } },
      'no query parameter "q"',
    ],
    ["a part it does not take", "file", { path: { name: "a" }, body: {} }, 'takes no "body"'],
    ["a missing value", "file", { path: {} }, "input is invalid"],
    ["a sign-in it cannot do", "remove", { path: { name: "a" } }, "unsupported-auth"],
  ])("refuses %s", async (_case, operationId, args, message) => {
    await expect(send(operationId, args)).rejects.toThrow(message)
  })
})

describe("OpenAPI answers", () => {
  const json = { "Content-Type": "application/json; charset=utf-8" }
  const schema = (required: string) => ({
    content: {
      "application/json": {
        schema: {
          type: "object",
          required: [required],
          properties: { [required]: { type: "string" } },
        },
      },
    },
  })
  const operation = compileOpenApiDocument({
    openapi: "3.1.0",
    info: { title: "T", version: "1" },
    servers: [{ url: "https://api.example.test" }],
    paths: {
      "/a": {
        get: {
          operationId: "a",
          responses: {
            "200": schema("id"),
            "201": {
              content: {
                "application/json": {
                  schema: {
                    type: "array",
                    items: {
                      type: "object",
                      required: ["id"],
                      properties: { id: { type: "string" } },
                    },
                  },
                },
              },
            },
            "204": { description: "nothing" },
            "404": schema("code"),
          },
        },
      },
    },
  }).operations[0]

  it("reads each status by its own schema", () => {
    expect(
      readOpenApiResponse(operation, { status: 200, headers: json, text: '{"id":"1"}' })
    ).toEqual({
      ok: true,
      status: 200,
      headers: json,
      data: { id: "1" },
    })
    // The 200 schema does not fit this body, and never applied to it.
    expect(
      readOpenApiResponse(operation, { status: 404, headers: json, text: '{"code":"gone"}' })
    ).toEqual({ ok: false, status: 404, headers: json, data: { code: "gone" } })
    expect(readOpenApiResponse(operation, { status: 204, headers: {}, text: "" })).toEqual({
      ok: true,
      status: 204,
      headers: {},
      data: null,
    })
  })

  it("reports a body that differs, also inside a list, and still returns it", () => {
    const answer = readOpenApiResponse(operation, {
      status: 201,
      headers: json,
      text: '[{"id":"1"},{}]',
    })
    expect(answer.data).toEqual([{ id: "1" }, {}])
    expect(answer.mismatches).toEqual([expect.stringContaining("data.1.id")])
    expect(
      readOpenApiResponse(operation, { status: 200, headers: json, text: "<html>" })
    ).toMatchObject({ data: "<html>", mismatches: ["The body is not valid JSON"] })
  })

  it("accepts a status the document does not mention", () => {
    expect(readOpenApiResponse(operation, { status: 500, headers: json, text: '{"x":1}' })).toEqual(
      {
        ok: false,
        status: 500,
        headers: json,
        data: { x: 1 },
      }
    )
  })

  it("names a body it cannot show", () => {
    expect(
      readOpenApiResponse(operation, {
        status: 200,
        headers: { "content-type": "image/png" },
        text: "\u0089PNG",
      })
    ).toMatchObject({ data: null, omittedContentType: "image/png" })
  })
})
