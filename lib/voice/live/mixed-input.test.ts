import type { UIMessage } from "ai"
import {
  composeLiveVoiceMixedPrompt,
  loadQuotableSessionMessages,
  prepareLiveVoiceImageAttachment,
} from "./mixed-input"

const screenText = jest.fn((text: string): string | null => text)
jest.mock("./reducer", () => ({
  screenLiveVoiceText: (text: string) => {
    const actual = jest.requireActual<typeof import("./reducer")>("./reducer")
    return screenText(text) === null ? null : actual.screenLiveVoiceText(text)
  },
}))

jest.mock("@/lib/execution/personal-visibility", () => ({
  prepareOwnerHistory: async (messages: readonly { id: string }[]) => {
    const { withholdForReaders } =
      await import("@cognia/plugin-contract/types/execution/personal-visibility")
    return withholdForReaders(messages, [{ kind: "local-person" }])
  },
}))

describe("loadQuotableSessionMessages (PG1)", () => {
  it("returns recent visible messages newest-first and excludes withheld personal content", async () => {
    const messages = [
      { id: "m1", role: "user", parts: [{ type: "text", text: "First question" }] },
      {
        id: "m-private",
        role: "assistant",
        metadata: {
          personalMarks: [
            {
              version: 1,
              person: {
                kind: "platform",
                platform: "lark",
                adapterId: "a1",
                remoteUserId: "other-user",
              },
              source: "personal-read",
              markedAt: 1,
            },
          ],
        },
        parts: [{ type: "text", text: "SECRET FOREIGN NOTE" }],
      },
      { id: "m2", role: "assistant", parts: [{ type: "text", text: "Public answer" }] },
    ] as unknown as UIMessage[]

    const result = await loadQuotableSessionMessages("s1", {
      listMessages: async () => messages,
    })

    expect(result.map((item) => item.id)).toEqual(["m2", "m1"])
    expect(result[0].text).toBe("Public answer")
  })
})

describe("prepareLiveVoiceImageAttachment (PG1)", () => {
  it("extracts on-device OCR text and screens PII when the ocr port is available", async () => {
    const file = { name: "receipt.png", type: "image/png" } as File
    const extract = jest.fn(async () => ({ combinedText: "Total due: 42 USD" }))
    const attachment = await prepareLiveVoiceImageAttachment(file, {
      readDataUrl: async () => "data:image/png;base64,AAAA",
      loadOcrPort: async () =>
        ({
          loadSettings: async () => ({}),
          deps: () => ({}),
          extract,
        }) as never,
    })

    expect(attachment).toMatchObject({
      filename: "receipt.png",
      mimeType: "image/png",
      extractedText: "Total due: 42 USD",
    })
    expect(extract).toHaveBeenCalledWith(
      {
        source: { kind: "data-url", dataUrl: "data:image/png;base64,AAAA", mimeType: "image/png" },
      },
      expect.objectContaining({ onDeviceOnly: true })
    )
  })
})

describe("composeLiveVoiceMixedPrompt (PG1)", () => {
  it("combines quoted message, image OCR text, and typed note into one screened prompt", () => {
    const prompt = composeLiveVoiceMixedPrompt({
      quote: { role: "assistant", text: "We have three open items." },
      image: { filename: "board.png", extractedText: "Sprint 12 checklist" },
      text: "Please prioritize the first two.",
    })

    expect(prompt).toEqual({
      kind: "text",
      text: [
        "[Quoted Assistant message]\nWe have three open items.",
        "[Attached image: board.png]\nSprint 12 checklist",
        "Please prioritize the first two.",
      ].join("\n\n"),
    })
  })

  it("tells nothing written apart from something refused", () => {
    expect(composeLiveVoiceMixedPrompt({ text: "   " })).toEqual({ kind: "empty" })
    screenText.mockReturnValueOnce(null)
    expect(composeLiveVoiceMixedPrompt({ text: "send this" })).toEqual({ kind: "refused" })
  })
})
