import { getTwinSource } from "@/lib/db/twin-sources"
import { readTwinSourceOriginal } from "@/lib/db/twin-source-originals"
import { DEFAULT_TWIN_RUNTIME_SETTINGS } from "@cognia/plugin-contract/types/twin/index"
import type { RetrievalRuntime } from "@/lib/retrieval/runtime"
import { DEFAULT_RETRIEVAL_SETTINGS } from "@/types/retrieval/settings"
import {
  buildSourceLoader,
  buildTwinWorkerConfig,
  isTwinDistillConfigComplete,
} from "./worker-runtime"

jest.mock("@/lib/db/twin-sources", () => ({ getTwinSource: jest.fn() }))
jest.mock("@/lib/db/twin-source-originals", () => ({
  readTwinSourceOriginal: jest.fn(async () => undefined),
}))
jest.mock("@/lib/twin/distill", () => ({
  createAnthropicLlmClient: jest.fn(() => ({ kind: "llm" })),
}))
jest.mock("@/lib/retrieval/runtime", () => ({
  buildRetrievalRuntime: jest.fn(async () => ({
    settings: { storage: { vectorBackend: "native" } },
  })),
}))

const settings = {
  ...DEFAULT_TWIN_RUNTIME_SETTINGS,
  workerEnabled: true,
  llm: { ...DEFAULT_TWIN_RUNTIME_SETTINGS.llm, apiKey: "llm-key" },
}

const store = { provider: "native" } as never
const vectorRuntime: RetrievalRuntime = {
  settings: { ...DEFAULT_RETRIEVAL_SETTINGS, storage: { vectorBackend: "native" } },
  vector: {
    store,
    embedding: { provider: "openai", model: "text-embedding-3-small", apiKey: "k" },
    vectorBackend: "native",
  },
  cleanupStore: store,
}
const keywordRuntime: RetrievalRuntime = {
  settings: DEFAULT_RETRIEVAL_SETTINGS,
  vectorUnavailable: { reason: "embedding-not-configured" },
}

describe("Twin worker runtime", () => {
  it("builds a shared all-twins worker config", async () => {
    ;(getTwinSource as jest.Mock).mockResolvedValue({
      id: "source-1",
      title: "Source",
      format: "markdown",
      source: "redacted body",
      speakers: ["Speaker"],
    })

    expect(isTwinDistillConfigComplete(settings)).toBe(true)
    const config = await buildTwinWorkerConfig(settings, vectorRuntime)
    expect(config).toMatchObject({
      vector: { store, embedding: { provider: "openai" } },
      vectorBackend: "native",
      cleanupStore: store,
      llm: expect.anything(),
    })
    await expect(config?.sourceLoader({ id: "source-1" } as never)).resolves.toMatchObject({
      text: "redacted body",
      baseMetadata: { speakers: ["Speaker"] },
    })
  })

  it("ingests without distillation when the switch is off or the LLM has no key", async () => {
    expect(isTwinDistillConfigComplete({ ...settings, workerEnabled: false })).toBe(false)
    const off = await buildTwinWorkerConfig({ ...settings, workerEnabled: false }, vectorRuntime)
    expect(off.llm).toBeUndefined()
    expect(off.vector).toBeDefined()
    const keyless = await buildTwinWorkerConfig(
      { ...settings, llm: { ...settings.llm, apiKey: "" } },
      vectorRuntime
    )
    expect(keyless.llm).toBeUndefined()
  })

  it("indexes by keyword only while no embedding is configured", async () => {
    const config = await buildTwinWorkerConfig(settings, keywordRuntime)
    expect(config.vector).toBeUndefined()
    expect(config.cleanupStore).toBeUndefined()
    expect(config.vectorBackend).toBe("qdrant")
  })

  it("reads the retrieval runtime when none is passed", async () => {
    const config = await buildTwinWorkerConfig(settings)
    expect(config.vectorBackend).toBe("native")
    expect(config.vector).toBeUndefined()
  })

  // F1: the worker parses the kept file, so OCR and page structure can run.
  it("hands the kept original to the parser, under its own name and format", async () => {
    const original = {
      mediaKey: "original:abc",
      contentHash: "abc",
      byteLength: 3,
      mediaType: "application/pdf",
      filename: "scan.pdf",
    }
    ;(getTwinSource as jest.Mock).mockResolvedValue({
      id: "source-pdf",
      title: "Quarterly scan",
      format: "pdf",
      source: "",
      original,
    })
    ;(readTwinSourceOriginal as jest.Mock).mockResolvedValueOnce(new Blob(["%PD"]))

    const raw = await buildSourceLoader()({ id: "source-pdf" } as never)

    expect(raw).toMatchObject({
      id: "source-pdf",
      filename: "scan.pdf",
      format: "pdf",
      mimeType: "application/pdf",
    })
    expect(Array.from(raw.binary as Uint8Array)).toEqual([0x25, 0x50, 0x44])
    expect(raw.text).toBeUndefined()
  })

  it("falls back to the preview text as Markdown when the kept bytes are gone", async () => {
    ;(getTwinSource as jest.Mock).mockResolvedValue({
      id: "source-pdf",
      title: "report.pdf",
      format: "pdf",
      source: "extracted at import",
      original: {
        mediaKey: "original:gone",
        contentHash: "gone",
        byteLength: 9,
        mediaType: "application/pdf",
        filename: "report.pdf",
      },
    })

    await expect(buildSourceLoader()({ id: "source-pdf" } as never)).resolves.toMatchObject({
      format: "markdown",
      text: "extracted at import",
    })
  })

  it("fails explicitly if a queued source disappears", async () => {
    ;(getTwinSource as jest.Mock).mockResolvedValue(undefined)
    const config = await buildTwinWorkerConfig(settings, keywordRuntime)

    await expect(config.sourceLoader({ id: "missing" } as never)).rejects.toThrow("disappeared")
  })
})
