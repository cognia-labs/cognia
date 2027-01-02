import { readOpenApiDirectory, port } from "./directory-port"
import { compileOpenApiDocument } from "@/lib/external-services/openapi/compiler"
import type { OpenApiService } from "@/lib/external-services/openapi/services"

const mockServices = jest.fn<OpenApiService[], []>()
const mockNext = jest.fn<void, [unknown]>()
let mockUnsubscribed = 0
jest.mock("@/lib/external-services/openapi/services", () => ({
  listOpenApiServices: async () => mockServices(),
  isOpenApiServiceActive: ({ connection }: OpenApiService) => connection.status === "connected",
  getOpenApiWorkflowAccess: async () => ["createTicket"],
}))
jest.mock("dexie", () => ({
  ...jest.requireActual<object>("dexie"),
  liveQuery: () => ({
    subscribe: ({ next }: { next: (value: unknown) => void }) => {
      mockNext.mockImplementation(next)
      return { unsubscribe: () => void (mockUnsubscribed += 1) }
    },
  }),
}))

const provider = compileOpenApiDocument({
  openapi: "3.1.0",
  info: { title: "Tickets", version: "1" },
  servers: [{ url: "https://api.example.test" }],
  paths: {
    "/tickets/{id}": {
      get: {
        operationId: "getTicket",
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "string" } },
          { name: "full", in: "query", schema: { type: "boolean" } },
        ],
        responses: {},
      },
      delete: { operationId: "dropTicket", responses: {} },
    },
    "/tickets": {
      post: {
        operationId: "createTicket",
        summary: "Open a ticket",
        requestBody: {
          content: {
            "application/json": {
              schema: { type: "object", properties: { title: { type: "string" } } },
            },
          },
        },
        responses: {},
      },
    },
  },
})

const service = (id: string, overrides: object = {}) =>
  ({
    row: { id, label: `API ${id}` },
    connection: { id, status: "connected" },
    provider,
    ...overrides,
  }) as OpenApiService

it("lists what a workflow can call, and what it may change", async () => {
  mockServices.mockReturnValue([
    service("one"),
    service("paused", { connection: { id: "paused", status: "suspended" } }),
    service("broken", { provider: null }),
  ])
  await expect(readOpenApiDirectory()).resolves.toEqual([
    {
      connectionId: "one",
      label: "API one",
      operations: [
        expect.objectContaining({
          operationId: "getTicket",
          label: "GET /tickets/{id}",
          allowed: true,
          arguments: { path: ["id"], query: ["full"] },
        }),
        expect.objectContaining({ operationId: "dropTicket", allowed: false }),
        expect.objectContaining({
          operationId: "createTicket",
          label: "Open a ticket",
          allowed: true,
          arguments: { body: ["title"] },
        }),
      ],
    },
  ])
})

it("follows the database only while a form listens", () => {
  const seen = jest.fn()
  const stop = port.subscribe(seen)
  const stopOther = port.subscribe(jest.fn())
  const entries = [{ connectionId: "one" }]
  mockNext(entries)
  expect(seen).toHaveBeenCalledTimes(1)
  expect(port.list()).toBe(entries)
  stop()
  expect(mockUnsubscribed).toBe(0)
  stopOther()
  expect(mockUnsubscribed).toBe(1)
  expect(port.list()).toEqual([])
})
