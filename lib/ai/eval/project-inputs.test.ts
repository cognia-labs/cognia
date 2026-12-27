import type { AppSettings } from "@cognia/agent-config-types"
import type { EvalCase, EvalDataset } from "@cognia/plugin-contract/types/eval/eval"
import type { EvalDatasetVersion } from "@cognia/eval-core/domain/version"
import { loadEvalDatasetSelection, resolveEvalVariantReadiness } from "./project-inputs"

const dataset: EvalDataset = {
  id: "dataset-1",
  name: "Mixed",
  capability: "chat.tool-use",
  version: 4,
  createdAt: 1,
  updatedAt: 2,
}

const cases: EvalCase[] = [
  {
    id: "case-text",
    datasetId: dataset.id,
    input: "hello",
    capability: "chat.qa",
    source: "handwritten",
    split: "train",
    createdAt: 1,
    updatedAt: 1,
  },
  {
    id: "case-image",
    datasetId: dataset.id,
    input: "inspect",
    contentParts: [
      { type: "text", text: "inspect" },
      { type: "asset", assetId: "a", mediaType: "image/png", privacy: "scanned" },
    ],
    capability: "chat.tool-use",
    source: "handwritten",
    split: "test",
    createdAt: 2,
    updatedAt: 2,
  },
]

describe("evaluation project inputs", () => {
  it("pins the real dataset version/digest and derives holdout/capability requirements", async () => {
    const version: EvalDatasetVersion = {
      id: "version-1",
      datasetId: dataset.id,
      version: dataset.version,
      caseIds: cases.map((item) => item.id),
      casesHash: "abc123",
      createdAt: 3,
    }
    const selected = await loadEvalDatasetSelection(dataset.id, {
      getDataset: async () => dataset,
      listCases: async () => cases,
      snapshotVersion: async () => version,
    })

    const partial = await loadEvalDatasetSelection(dataset.id, {
      getDataset: async () => ({
        ...dataset,
        incompleteImport: { rowNamespace: "incoming", id: "batch", total: 3, written: 2 },
      }),
      listCases: async () => cases,
      snapshotVersion: async () => version,
    })
    expect(partial.holdoutCaseIds).toEqual([])
    expect(partial.caseIds).toEqual(selected.caseIds)
    expect(selected).toEqual({
      datasetId: dataset.id,
      version: dataset.version,
      digest: "fnv1a:abc123",
      caseIds: ["case-text", "case-image"],
      holdoutCaseIds: ["case-image"],
      requiredModalities: ["text", "image", "tool"],
      mediaClearance: "scanned",
    })
  })

  it.each([
    ["no attachments", [] as EvalCase["contentParts"], "local-only"],
    [
      "a local-only attachment",
      [{ type: "asset", assetId: "local", mediaType: "image/png", privacy: "local-only" }],
      "local-only",
    ],
    [
      "a manually cleared attachment",
      [{ type: "asset", assetId: "manual", mediaType: "image/png", privacy: "manual" }],
      "manual",
    ],
  ] as const)(
    "derives %s media clearance from pinned cases",
    async (_label, contentParts, expected) => {
      const selected = await loadEvalDatasetSelection(dataset.id, {
        getDataset: async () => dataset,
        listCases: async () => [{ ...cases[0], contentParts: [...(contentParts ?? [])] }],
        snapshotVersion: async () => ({
          id: "version-clearance",
          datasetId: dataset.id,
          version: dataset.version,
          caseIds: [cases[0].id],
          casesHash: "clearance",
          createdAt: 3,
        }),
      })

      expect(selected.mediaClearance).toBe(expected)
    }
  )

  it("uses the shared provider resolver instead of treating non-empty text as readiness", () => {
    const settings = {
      defaultProvider: "cloud",
      providerSettings: {
        cloud: {
          enabled: true,
          apiKey: "secret",
          baseURL: "https://cloud.example/v1",
          defaultModel: "m",
        },
      },
      customProviders: [],
    } as unknown as AppSettings
    const ready = resolveEvalVariantReadiness(
      {
        id: "variant",
        name: "A",
        kind: "model",
        providerId: "cloud",
        modelId: "m",
        runtimeTarget: "web",
        isLocal: false,
        capabilities: ["text"],
        available: false,
        credentialReady: false,
      },
      settings
    )
    const missing = resolveEvalVariantReadiness(
      { ...ready, providerId: "missing", available: true, credentialReady: true },
      settings
    )

    expect(ready).toMatchObject({ available: true, credentialReady: true, isLocal: false })
    expect(missing).toMatchObject({ available: false, credentialReady: false })
  })

  it("derives locality from the resolved endpoint instead of the editable manifest flag", () => {
    const settings = {
      defaultProvider: "ollama",
      providerSettings: { ollama: { enabled: true, defaultModel: "qwen" } },
      customProviders: [],
    } as unknown as AppSettings

    const ready = resolveEvalVariantReadiness(
      {
        id: "variant",
        name: "Local",
        kind: "chat",
        providerId: "ollama",
        modelId: "qwen",
        runtimeTarget: "desktop",
        isLocal: false,
        capabilities: ["text"],
        available: false,
        credentialReady: false,
      },
      settings
    )

    expect(ready).toMatchObject({ available: true, credentialReady: true, isLocal: true })
  })

  it("derives declared image and tool capability from the shared model catalog", () => {
    const settings = {
      providerSettings: {
        openai: { enabled: true, apiKey: "secret", defaultModel: "gpt-4o" },
      },
      customProviders: [],
    } as unknown as AppSettings

    const ready = resolveEvalVariantReadiness(
      {
        id: "variant",
        name: "A",
        kind: "model",
        providerId: "openai",
        modelId: "gpt-4o",
        runtimeTarget: "web",
        isLocal: false,
        capabilities: ["text"],
        available: false,
        credentialReady: false,
      },
      settings
    )

    expect(ready.capabilities).toEqual(expect.arrayContaining(["text", "image", "tool"]))
    const changed = resolveEvalVariantReadiness({ ...ready, modelId: "gpt-3.5-turbo" }, settings)
    expect(changed.capabilities).not.toContain("image")
    const legacy = resolveEvalVariantReadiness(
      {
        ...ready,
        declaredCapabilities: undefined,
        modelId: "gpt-3.5-turbo",
      },
      settings
    )
    expect(legacy.capabilities).toEqual(["text"])
    const manual = resolveEvalVariantReadiness(
      { ...changed, declaredCapabilities: ["text", "image"] },
      settings
    )
    expect(manual.capabilities).toContain("image")
    expect(ready.runtimeReady).toBe(true)
    expect(ready.catalogFingerprint).toMatch(/^fnv1a:[0-9a-f]{8}$/)
    expect(
      resolveEvalVariantReadiness({ ...ready, catalogFingerprint: undefined }, settings)
        .catalogFingerprint
    ).toBe(ready.catalogFingerprint)
  })
})

it("keeps imported pipeline smoke tests out of the formal holdout", async () => {
  const copy = {
    ...cases[1],
    id: "evc_new_evc_previous_starter-1",
    metadata: { purpose: "pipeline-smoke-test" },
  }
  const selected = await loadEvalDatasetSelection(dataset.id, {
    getDataset: async () => dataset,
    listCases: async () => [copy, cases[1]],
    snapshotVersion: async () => ({
      id: "v",
      datasetId: dataset.id,
      version: 4,
      caseIds: [copy.id, cases[1].id],
      casesHash: "abc",
      createdAt: 3,
    }),
  })
  expect(selected.caseIds).toContain(copy.id)
  expect(selected.holdoutCaseIds).toEqual([cases[1].id])
})
