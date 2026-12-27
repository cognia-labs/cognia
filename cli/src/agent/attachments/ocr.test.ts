import { ocrExtractText, visionProvidersOf } from "./ocr"
import type { ExtractDeps } from "@cognia/ocr"
import { DEFAULT_VISION_PROMPT } from "@cognia/ocr/providers/_llm-vision"
import type { OcrInput, OcrResult } from "@cognia/ocr/types"
import { CLI_OCR_VISION_PROMPT } from "@/lib/agent/prompts/cli-prompts"
import { __resetPromptVerdictsForTests } from "@/lib/prompts/resolve"
import {
  __setPromptOverrideSnapshotForTests,
  buildPromptOverrideSnapshot,
} from "@/lib/prompts/snapshot"

const anthropic = (id: string) => (id === "anthropic" ? { apiKey: "sk-test" } : null)

const fakeResult = (combinedMarkdown: string): OcrResult =>
  ({ combinedMarkdown, combinedText: combinedMarkdown }) as unknown as OcrResult

describe("ocrExtractText", () => {
  it("passes a data-url source and returns combined markdown", async () => {
    let seenInput: OcrInput | undefined
    const r = await ocrExtractText(new Uint8Array([0x25, 0x50]).buffer, "application/pdf", {
      visionProvider: anthropic,
      extract: async (input) => {
        seenInput = input
        return fakeResult("# Extracted")
      },
    })
    expect(r).toEqual({ ok: true, text: "# Extracted" })
    expect(seenInput?.source.kind).toBe("data-url")
    expect(
      seenInput?.source.kind === "data-url" &&
        seenInput.source.dataUrl.startsWith("data:application/pdf;base64,")
    ).toBe(true)
    expect(seenInput?.useCache).toBe(false)
    expect(seenInput?.providerId).toBe("anthropic-vision")
  })

  it("fails closed with no vision provider", async () => {
    const r = await ocrExtractText(new ArrayBuffer(2), "application/pdf", {
      extract: async () => fakeResult("x"),
    })
    expect(r).toEqual({ ok: false, reason: "no-vision-ocr-key" })
  })

  it("fails when extract throws", async () => {
    const r = await ocrExtractText(new ArrayBuffer(2), "application/pdf", {
      visionProvider: anthropic,
      extract: async () => {
        throw new Error("provider 500")
      },
    })
    expect(r.ok).toBe(false)
  })

  it("uses combinedText when combinedMarkdown is empty", async () => {
    const r = await ocrExtractText(new ArrayBuffer(2), "image/png", {
      visionProvider: anthropic,
      extract: async () =>
        ({ combinedMarkdown: "", combinedText: "plain text" }) as unknown as OcrResult,
    })
    expect(r).toEqual({ ok: true, text: "plain text" })
  })

  it("fails when extract yields empty text", async () => {
    const r = await ocrExtractText(new ArrayBuffer(2), "application/pdf", {
      visionProvider: anthropic,
      extract: async () => fakeResult("   "),
    })
    expect(r).toEqual({ ok: false, reason: "empty" })
  })

  it("fails empty when both markdown and text are blank", async () => {
    const r = await ocrExtractText(new ArrayBuffer(2), "image/png", {
      visionProvider: anthropic,
      extract: async () => ({ combinedMarkdown: "", combinedText: "" }) as unknown as OcrResult,
    })
    expect(r).toEqual({ ok: false, reason: "empty" })
  })

  it("runs the active provider's vision model on that provider's own connection only", async () => {
    let seen: unknown
    await ocrExtractText(new ArrayBuffer(2), "application/pdf", {
      visionProvider: visionProvidersOf({
        providers: {
          anthropic: { apiKey: "sk-ant" },
          openai: { apiKey: "sk-relay", baseURL: "https://relay.example.com/v1" },
        },
      } as never),
      preferredProvider: "openai",
      extract: async (input, deps) => {
        const creds = await deps.credentialsResolver(input.providerId!, [])
        seen = {
          provider: input.providerId,
          openai: await creds.getMainProviderConnection?.("openai"),
          anthropic: await creds.getMainProviderConnection?.("anthropic"),
        }
        return fakeResult("ok")
      },
    })
    expect(seen).toEqual({
      provider: "openai-vision",
      openai: { apiKey: "sk-relay", baseURL: "https://relay.example.com/v1" },
      anthropic: null,
    })
  })

  it("passes over an entry that speaks another protocol", () => {
    const lookup = visionProvidersOf({
      providers: { anthropic: { apiKey: "k", protocol: "openai" }, gemini: { apiKey: "g" } },
    } as never)
    expect(lookup("anthropic")).toBeNull()
    expect(lookup("openai")).toBeNull()
    expect(lookup("google")).toEqual({ apiKey: "g" })
  })
})

describe("ocrExtractText page prompt", () => {
  afterEach(() => {
    __setPromptOverrideSnapshotForTests(null)
    __resetPromptVerdictsForTests()
  })

  async function seenPrompt(): Promise<unknown> {
    let deps: ExtractDeps | undefined
    await ocrExtractText(new ArrayBuffer(2), "image/png", {
      visionProvider: anthropic,
      extract: async (_input, extractDeps) => {
        deps = extractDeps
        return fakeResult("text")
      },
    })
    return deps?.settings.providerConfig["anthropic-vision"]?.promptTemplate
  }

  it("sends the shipped transcription prompt with no override", async () => {
    await expect(seenPrompt()).resolves.toBe(DEFAULT_VISION_PROMPT)
  })

  it("sends a published override as the vision provider's prompt template", async () => {
    __setPromptOverrideSnapshotForTests(
      buildPromptOverrideSnapshot("test-db", [
        {
          bindingId: "pob-ocr",
          promptId: CLI_OCR_VISION_PROMPT.id,
          scope: "account",
          targetId: "",
          revisionId: "por-ocr-1",
          body: "Transcribe the page as plain text only.",
          contractVersion: CLI_OCR_VISION_PROMPT.contractVersion,
        },
      ])
    )
    await expect(seenPrompt()).resolves.toBe("Transcribe the page as plain text only.")
  })
})
