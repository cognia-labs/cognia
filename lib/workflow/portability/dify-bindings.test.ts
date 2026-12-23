/** @jest-environment jsdom */
import "fake-indexeddb/auto"

jest.mock("@/lib/db/seed", () => ({ seedBuiltIns: jest.fn().mockResolvedValue(undefined) }))

import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import type { DifyImportResolver } from "@/types/workflow/dify-import"
import {
  defaultDifyImportResolver,
  pluginIdentity,
  pluginToolNames,
  resolveDifyBindings,
  resolverWithChoices,
} from "./dify-bindings"

const dbFixture = createDbTestFixture({ seeded: false })
beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

const model = (provider: string, name: string) => ({ provider, name, mode: "chat" })
const NODES = new Map([
  ["a", { type: "llm", data: { title: "Draft", model: model("langgenius/openai/openai", "m1") } }],
  [
    "b",
    {
      type: "question-classifier",
      data: { title: "Sort", model: model("langgenius/openai/openai", "m1") },
    },
  ],
  [
    "c",
    {
      type: "tool",
      data: { title: "Look up", provider_id: "acme/search/search", tool_name: "find" },
    },
  ],
  [
    "d",
    {
      type: "knowledge-retrieval",
      data: {
        title: "Docs",
        dataset_ids: ["ds1", 7, ""],
        single_retrieval_config: { model: model("langgenius/cohere/cohere", "x") },
      },
    },
  ],
])

const nothing: DifyImportResolver = {
  resolvePlugin: async () => undefined,
  resolveModel: async () => undefined,
  resolveTool: async () => undefined,
  resolveKnowledge: async () => undefined,
}

it("lists what the workflow uses, each once with the steps that use it", async () => {
  const bindings = await resolveDifyBindings(NODES, nothing)
  expect(bindings.list).toEqual([
    {
      kind: "model",
      key: "model:langgenius/openai/openai/m1",
      provider: "langgenius/openai/openai",
      model: "m1",
      nodes: ["Draft", "Sort"],
      target: undefined,
    },
    {
      kind: "tool",
      key: "tool:acme/search/search/find",
      providerId: "acme/search/search",
      toolName: "find",
      nodes: ["Look up"],
      target: undefined,
    },
    {
      kind: "knowledge",
      key: "knowledge:ds1",
      datasetId: "ds1",
      nodes: ["Docs"],
      target: undefined,
    },
  ])
})

it("covers the plugins behind bound models and tools, and no others", async () => {
  const { covers } = await resolveDifyBindings(NODES, nothing)
  expect(
    ["langgenius/openai", "acme/search", "langgenius/cohere", "acme/other"].map(covers)
  ).toEqual([true, true, true, false])
})

it("puts the choices of the dialog before the match by name", async () => {
  const byName: DifyImportResolver = {
    ...nothing,
    resolveModel: async (request) => request,
    resolveKnowledge: async (id) => `own-${id}`,
  }
  const resolver = resolverWithChoices(
    {
      models: { "model:langgenius/openai/openai/m1": { provider: "anthropic", model: "c1" } },
      tools: {
        "tool:acme/search/search/find": { kind: "mcp", serverId: "srv", toolName: "search" },
      },
      knowledge: {},
    },
    byName
  )
  const bindings = await resolveDifyBindings(NODES, resolver)
  expect(bindings.model({ provider: "langgenius/openai/openai", model: "m1" })).toEqual({
    provider: "anthropic",
    model: "c1",
  })
  expect(bindings.tool({ provider_id: "acme/search/search", tool_name: "find" })).toEqual({
    kind: "mcp",
    serverId: "srv",
    toolName: "search",
  })
  expect(bindings.knowledge("ds1")).toBe("own-ds1")
  expect(bindings.knowledge("ds2")).toBeUndefined()
})

describe("the match by name", () => {
  it.each([
    ["langgenius/openai/openai", "gpt-4o", "openai"],
    ["openai", "gpt-4o", "openai"],
    ["langgenius/openai/openai", "no-such-model", undefined],
    ["acme/unknown/unknown", "gpt-4o", undefined],
  ])("finds %s %s under %s", async (provider, name, expected) => {
    expect(await defaultDifyImportResolver.resolveModel({ provider, model: name })).toEqual(
      expected ? { provider: expected, model: name } : undefined
    )
  })

  it("knows the providers Dify names differently, and the models of the cached catalog", async () => {
    await getDb().modelsDevCatalog.put({
      id: "singleton",
      providers: { mistral: { models: [{ id: "mistral-new" }] } },
    } as never)
    expect(
      await defaultDifyImportResolver.resolveModel({
        provider: "langgenius/mistralai/mistralai",
        model: "mistral-new",
      })
    ).toEqual({ provider: "mistral", model: "mistral-new" })
  })

  it("finds nothing in an empty workspace", async () => {
    expect(
      await defaultDifyImportResolver.resolveTool({ providerId: "p", toolName: "t" })
    ).toBeUndefined()
    expect(await defaultDifyImportResolver.resolveKnowledge("ds1")).toBeUndefined()
    expect(
      await defaultDifyImportResolver.resolvePlugin({ uniqueIdentifier: "acme/t:1.0.0@d" })
    ).toBeUndefined()
  })
})

it("reads identifiers and manifests", () => {
  expect(pluginIdentity("acme/tools:1.0.0@digest")).toEqual({ id: "acme/tools", version: "1.0.0" })
  expect(pluginIdentity("acme/tools")).toEqual({ id: "acme/tools" })
  expect(pluginToolNames({ tools: [{ name: "a" }, {}, null] })).toEqual(["a"])
  expect(pluginToolNames(undefined)).toEqual([])
})
