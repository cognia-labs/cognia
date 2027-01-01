import { isRefusalText } from "@/lib/execution/verification-command"
import {
  STREAMING_REPLY_ENDING,
  TRANSPARENT_PIXEL,
  buildCodeBlock,
  buildMarkdownTable,
  buildMermaidSource,
  buildPerfConversation,
  buildStreamingReply,
  createNoiseImageDataUrl,
  dataUrlMediaType,
  encodedImageSize,
  imageDimensions,
  measurePerfWorkload,
  resolveChatPerfTier,
  toolCallPart,
  workloadShortfall,
  type PixelSize,
  type SeededPerfMessage,
} from "./chat-perf-fixtures"

const makeImage = (index: number) => `data:image/jpeg;base64,IMG${index}`

/** The start of a JPEG of `size`: as much as says how large it decodes. */
function jpegOfSize({ width, height }: PixelSize): string {
  const frame = [
    0xff,
    0xd8,
    0xff,
    0xc0,
    0,
    11,
    8,
    height >> 8,
    height & 255,
    width >> 8,
    width & 255,
  ]
  return `data:image/jpeg;base64,${btoa(String.fromCharCode(...frame, 1, 0, 0, 0))}`
}

function build(overrides: Partial<Parameters<typeof buildPerfConversation>[0]> = {}) {
  return buildPerfConversation({
    sessionId: "s1",
    turns: 2,
    makeImage,
    baseTime: 1000,
    ...overrides,
  })
}

function partsOf(messages: SeededPerfMessage[], id: string) {
  return messages.find((m) => m.id === id)?.parts ?? []
}

describe("buildPerfConversation", () => {
  it("emits one user and one assistant message per turn with a monotonic clock", () => {
    const { messages } = build({ turns: 3 })

    expect(messages).toHaveLength(6)
    expect(messages.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
      "user",
      "assistant",
    ])
    expect(messages.map((m) => m.id)).toEqual([
      "seed-u-0",
      "seed-a-0",
      "seed-u-1",
      "seed-a-1",
      "seed-u-2",
      "seed-a-2",
    ])
    const times = messages.map((m) => m.metadata.createdAt)
    expect(times).toEqual([1000, 1001, 1002, 1003, 1004, 1005])
    expect(messages.every((m) => m.metadata.sessionId === "s1")).toBe(true)
  })

  it("returns no messages for zero turns", () => {
    expect(build({ turns: 0 }).messages).toEqual([])
  })

  it("spreads images across assistant turns and reports their byte total", () => {
    const { messages } = build({ turns: 2, media: { images: 4 } })

    const first = partsOf(messages, "seed-a-0").filter((p) => p.type === "file")
    const second = partsOf(messages, "seed-a-1").filter((p) => p.type === "file")
    expect(first).toHaveLength(2)
    expect(second).toHaveLength(2)
    expect(measurePerfWorkload(messages)).toMatchObject({
      images: 4,
      imageBytes: [0, 1, 2, 3].reduce((sum, index) => sum + makeImage(index).length, 0),
    })
  })

  it("gives each image the file-part shape the renderer collects into the gallery", () => {
    const { messages } = build({ turns: 1, media: { images: 1 } })

    expect(partsOf(messages, "seed-a-0")[1]).toEqual({
      type: "file",
      url: "data:image/jpeg;base64,IMG0",
      mediaType: "image/jpeg",
      filename: "screenshot-0.jpg",
    })
  })

  it("distributes an image count that does not divide evenly across turns", () => {
    const { messages } = build({ turns: 3, media: { images: 5 } })

    const perTurn = [0, 1, 2].map(
      (turn) => partsOf(messages, `seed-a-${turn}`).filter((p) => p.type === "file").length
    )
    expect(perTurn.reduce((a, b) => a + b, 0)).toBe(5)
    expect(Math.max(...perTurn) - Math.min(...perTurn)).toBeLessThanOrEqual(1)
  })

  it("drops media when there are no turns to carry it", () => {
    const { messages } = build({ turns: 0, media: { images: 3, charts: 2 } })

    expect(messages).toEqual([])
    expect(measurePerfWorkload(messages)).toMatchObject({ images: 0, imageBytes: 0 })
  })

  it("scatters mermaid fences across assistant turns", () => {
    const { messages } = build({ turns: 2, media: { charts: 2, chartNodes: 3 } })

    const fences = messages
      .flatMap((m) => m.parts)
      .filter((p) => typeof p.text === "string" && (p.text as string).startsWith("```mermaid"))
    expect(fences).toHaveLength(2)
    expect(fences[0].text).toContain("flowchart TD")
  })

  it("appends a dedicated turn for a large table", () => {
    const { messages } = build({ turns: 1, media: { tableRows: 3 } })

    expect(messages.map((m) => m.id)).toEqual([
      "seed-u-0",
      "seed-a-0",
      "seed-u-table",
      "seed-a-table",
    ])
    expect(partsOf(messages, "seed-a-table")[0].text).toContain("| 2 | item-2 |")
  })

  it("appends a dedicated turn for a large code block", () => {
    const { messages } = build({ turns: 1, media: { codeLines: 2 } })

    expect(messages.map((m) => m.id)).toEqual([
      "seed-u-0",
      "seed-a-0",
      "seed-u-code",
      "seed-a-code",
    ])
    expect(partsOf(messages, "seed-a-code")[0].text).toContain("```ts")
  })

  it("scatters tool calls over the turns, ahead of the answer, with distinct ids", () => {
    const { messages } = build({ turns: 4, media: { toolCalls: 10 } })
    expect(messages).toHaveLength(8)
    const tools = messages.flatMap((message) =>
      message.parts.filter((part) => String(part.type).startsWith("tool-"))
    )
    expect(tools.map((part) => part.toolCallId)).toEqual(
      Array.from({ length: 10 }, (_, index) => `seed-tool-${index}`)
    )
    // 10 calls over 4 turns: two or three each, and the answer closes the turn.
    for (let turn = 0; turn < 4; turn++) {
      const parts = partsOf(messages, `seed-a-${turn}`)
      expect(parts.length - 1).toBeGreaterThanOrEqual(2)
      expect(parts.at(-1)).toMatchObject({ type: "text" })
    }
  })

  it("holds a thousand calls in one turn", () => {
    const { messages } = build({ turns: 1, media: { toolCalls: 1000 } })
    expect(partsOf(messages, "seed-a-0")).toHaveLength(1001)
  })

  it("omits the table and code turns when their counts are zero", () => {
    const { messages } = build({ turns: 1, media: { tableRows: 0, codeLines: 0 } })

    expect(messages).toHaveLength(2)
  })

  it("keeps the clock monotonic across the appended table and code turns", () => {
    const { messages } = build({ turns: 1, media: { tableRows: 1, codeLines: 1 } })

    const times = messages.map((m) => m.metadata.createdAt)
    expect(times).toEqual([...times].sort((a, b) => a - b))
    expect(new Set(times).size).toBe(times.length)
  })
})

describe("toolCallPart", () => {
  const calls = Array.from({ length: 20 }, (_, index) => toolCallPart(index, 300))

  it("mixes long output, reads, a search, an edit, failures and a plugin's tool", () => {
    expect(calls.slice(0, 10).map((part) => part.type)).toEqual([
      "tool-Bash",
      "tool-Read",
      "tool-Read",
      "tool-Read",
      "tool-Read",
      "tool-Read",
      "tool-Grep",
      "tool-Edit",
      "tool-Bash",
      "tool-clipboard_history_list",
    ])
    expect(String(calls[0]!.output).split("\n")).toHaveLength(300)
    expect(JSON.parse(String(calls[9]!.output)).entries).toHaveLength(5)
  })

  it("has one call the command failed and one the person refused", () => {
    const failed = calls.filter((part) => part.state === "output-error")
    expect(failed).toHaveLength(2)
    expect(failed.map((part) => isRefusalText(String(part.errorText)))).toEqual([false, true])
  })
})

describe("encodedImageSize", () => {
  const url = (bytes: number[], type = "image/jpeg") =>
    `data:${type};base64,${btoa(String.fromCharCode(...bytes))}`

  it("reads a PNG's size from its header", () => {
    expect(encodedImageSize(TRANSPARENT_PIXEL)).toEqual({ width: 1, height: 1 })
  })

  it("finds a JPEG's size behind its metadata, and not in a Huffman table", () => {
    const jpeg = [
      ...[0xff, 0xd8],
      ...[0xff, 0xe0, 0x00, 0x04, 0x4a, 0x46],
      ...[0xff, 0xc4, 0x00, 0x09, 0, 0, 1, 0, 1, 0, 0],
      ...[0xff, 0xc0, 0x00, 0x0b, 8, 0x03, 0xd4, 0x06, 0x20, 1, 0, 0, 0],
    ]
    expect(encodedImageSize(url(jpeg))).toEqual({ width: 1568, height: 980 })
  })

  it("knows no size for anything else", () => {
    expect(encodedImageSize("https://example.com/a.png")).toBeNull()
    expect(encodedImageSize("data:image/jpeg;base64,***")).toBeNull()
    expect(encodedImageSize(url([0xff, 0xd8, 0xff, 0xd9]))).toBeNull()
  })
})

describe("measurePerfWorkload", () => {
  it("counts what the conversation carries, by kind", () => {
    const { messages } = build({
      turns: 2,
      media: { images: 3, charts: 2, chartNodes: 3, tableRows: 4, codeLines: 5, toolCalls: 20 },
    })
    const workload = measurePerfWorkload(messages)
    expect(workload).toMatchObject({
      messages: 8,
      images: 3,
      charts: 2,
      codeBlocks: 1,
      codeBytes: new TextEncoder().encode(buildCodeBlock(5)).length,
      tableRows: 4,
      toolCalls: 20,
      failedToolCalls: 2,
    })
    expect(workload.textBytes).toBeGreaterThan(workload.codeBytes)
    // Two commands of 200 lines each, and every other result.
    expect(workload.toolOutputBytes).toBeGreaterThan(2 * 200 * 20)
  })

  it("counts an image by what it decodes to", () => {
    const makeImage = () => TRANSPARENT_PIXEL
    const { messages } = build({ media: { images: 3 }, makeImage })
    expect(measurePerfWorkload(messages)).toMatchObject({ images: 3, decodedImageBytes: 12 })
  })

  it("names every field that fell below a minimum, never image bytes", () => {
    const minimum = measurePerfWorkload(build({ media: { images: 2, codeLines: 10 } }).messages)
    const smaller = measurePerfWorkload(build({ media: { images: 2 } }).messages)
    expect(workloadShortfall(smaller, minimum)).toEqual([
      `messages ${smaller.messages} < ${minimum.messages}`,
      `textBytes ${smaller.textBytes} < ${minimum.textBytes}`,
      "codeBlocks 0 < 1",
      `codeBytes 0 < ${minimum.codeBytes}`,
    ])
    expect(workloadShortfall({ ...minimum, imageBytes: 0 }, minimum)).toEqual([])
  })
})

describe("resolveChatPerfTier", () => {
  it("measures a named tier's own workload as its minimum", () => {
    const tier = resolveChatPerfTier({ CHAT_PERF_TIER: "adr0127-codeblock" })
    expect(tier.name).toBe("adr0127-codeblock")
    expect(tier.config.codeLines).toBe(2600)
    // The ~200 KB fence the ADR-0127 code-block bar is written against.
    expect(tier.minimum).toMatchObject({ codeBlocks: 1 })
    expect(tier.minimum!.codeBytes).toBeGreaterThan(180_000)
  })

  it("refuses a run whose override removed the tier's code block (audit A13)", () => {
    const tier = resolveChatPerfTier({
      CHAT_PERF_TIER: "adr0127-codeblock",
      CHAT_PERF_CODE_LINES: "0",
    })
    const seeded = measurePerfWorkload(
      buildPerfConversation({
        sessionId: "s",
        turns: tier.config.turns,
        media: tier.config,
        makeImage,
        baseTime: 0,
      }).messages
    )
    expect(workloadShortfall(seeded, tier.minimum!)).toEqual(
      expect.arrayContaining(["codeBlocks 0 < 1", `codeBytes 0 < ${tier.minimum!.codeBytes}`])
    )
  })

  it("lets an override grow a tier without a shortfall", () => {
    const tier = resolveChatPerfTier({ CHAT_PERF_TIER: "perf", CHAT_PERF_TURNS: "80" })
    const seeded = measurePerfWorkload(
      buildPerfConversation({
        sessionId: "s",
        turns: tier.config.turns,
        media: tier.config,
        makeImage: () => jpegOfSize(imageDimensions(tier.config.imageLongEdge)),
        baseTime: 0,
      }).messages
    )
    expect(workloadShortfall(seeded, tier.minimum!)).toEqual([])
  })

  it("refuses a run whose images came out as placeholders", () => {
    const tier = resolveChatPerfTier({ CHAT_PERF_TIER: "perf" })
    const seeded = measurePerfWorkload(
      buildPerfConversation({
        sessionId: "s",
        turns: tier.config.turns,
        media: tier.config,
        makeImage: () => TRANSPARENT_PIXEL,
        baseTime: 0,
      }).messages
    )
    expect(workloadShortfall(seeded, tier.minimum!)).toEqual([
      `decodedImageBytes ${40 * 4} < ${40 * 1568 * 980 * 4}`,
    ])
  })

  it("carries tool density from a tier and from the environment (audit V03)", () => {
    const agent = resolveChatPerfTier({ CHAT_PERF_TIER: "agent" })
    expect(agent.minimum).toMatchObject({ toolCalls: 400, failedToolCalls: 40, images: 12 })
    expect(agent.minimum!.toolOutputBytes).toBeGreaterThan(500_000)
    const custom = resolveChatPerfTier({
      CHAT_PERF_TIER: "custom",
      CHAT_PERF_TOOL_CALLS: "7",
      CHAT_PERF_TOOL_OUTPUT_LINES: "9",
    })
    expect(custom.config).toMatchObject({ toolCalls: 7, toolOutputLines: 9 })
  })

  it("has no minimum for a custom tier, and rejects an unknown tier or a bad size", () => {
    expect(resolveChatPerfTier({ CHAT_PERF_TIER: "custom", CHAT_PERF_TURNS: "3" })).toMatchObject({
      name: "custom",
      config: { turns: 3, images: 0 },
      minimum: null,
    })
    expect(() => resolveChatPerfTier({ CHAT_PERF_TIER: "fast" })).toThrow(/Unknown CHAT_PERF_TIER/)
    expect(() => resolveChatPerfTier({ CHAT_PERF_TURNS: "-1" })).toThrow(/non-negative integer/)
    expect(resolveChatPerfTier({}).name).toBe("perf")
  })
})

describe("dataUrlMediaType", () => {
  it("reads the media type out of a data URL", () => {
    expect(dataUrlMediaType("data:image/jpeg;base64,AAAA")).toBe("image/jpeg")
    expect(dataUrlMediaType("data:image/png,AAAA")).toBe("image/png")
  })

  it("falls back to png for anything that is not a data URL", () => {
    expect(dataUrlMediaType("https://example.com/a.gif")).toBe("image/png")
  })
})

describe("buildMermaidSource", () => {
  it("chains the requested number of nodes", () => {
    const source = buildMermaidSource(4, 7)

    expect(source.split("\n")[0]).toBe("flowchart TD")
    expect(source).toContain("n7_0")
    expect(source).toContain("n7_3")
    expect(source).not.toContain("n7_4")
  })

  it("adds a cross edge every fourth node", () => {
    expect(buildMermaidSource(6, 1)).toContain("n1_0 -.-> n1_4")
    expect(buildMermaidSource(4, 1)).not.toContain("-.->")
  })

  it("clamps to at least two nodes so the diagram always has an edge", () => {
    expect(buildMermaidSource(0, 0)).toContain("-->")
  })
})

describe("buildMarkdownTable", () => {
  it("emits a header, a separator and one line per row", () => {
    const lines = buildMarkdownTable(3).split("\n")

    expect(lines).toHaveLength(5)
    expect(lines[1]).toBe("| --- | --- | --- | --- |")
    expect(lines[2]).toContain("ok")
    expect(lines[3]).toContain("pending")
  })

  it("emits only the header for zero rows", () => {
    expect(buildMarkdownTable(0).split("\n")).toHaveLength(2)
  })
})

describe("buildCodeBlock", () => {
  it("emits one line per requested line", () => {
    const lines = buildCodeBlock(3).split("\n")

    expect(lines).toHaveLength(3)
    expect(lines[0]).toContain("value0")
    expect(lines[0]).toContain("enabled: true")
    expect(lines[1]).toContain("enabled: false")
  })

  it("returns an empty string for zero lines", () => {
    expect(buildCodeBlock(0)).toBe("")
  })
})

describe("imageDimensions", () => {
  it("derives a 16:10 frame from the long edge", () => {
    expect(imageDimensions(1568)).toEqual({ width: 1568, height: 980 })
  })
})

describe("createNoiseImageDataUrl", () => {
  const realDocument = (globalThis as { document?: unknown }).document

  afterEach(() => {
    if (realDocument === undefined) delete (globalThis as { document?: unknown }).document
    else (globalThis as { document?: unknown }).document = realDocument
  })

  function stubCanvas(getContext: () => unknown) {
    ;(globalThis as { document?: unknown }).document = {
      createElement: () => ({ width: 0, height: 0, getContext, toDataURL: () => "" }),
    }
  }

  it("returns the transparent pixel when there is no document", () => {
    delete (globalThis as { document?: unknown }).document

    expect(createNoiseImageDataUrl(64, 1)).toBe(TRANSPARENT_PIXEL)
  })

  it("returns the transparent pixel when the canvas has no 2D context", () => {
    stubCanvas(() => null)

    expect(createNoiseImageDataUrl(64, 1)).toBe(TRANSPARENT_PIXEL)
  })

  it("fills every pixel with opaque noise and encodes it", () => {
    let captured: Uint8ClampedArray | null = null
    ;(globalThis as { document?: unknown }).document = {
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => ({
          createImageData: (w: number, h: number) => ({
            data: new Uint8ClampedArray(w * h * 4),
          }),
          putImageData: (frame: { data: Uint8ClampedArray }) => {
            captured = frame.data
          },
        }),
        toDataURL: () => `data:image/jpeg;base64,${captured?.join("").slice(0, 32)}`,
      }),
    }

    const url = createNoiseImageDataUrl(16, 5)

    expect(url.startsWith("data:image/jpeg;base64,")).toBe(true)
    const data = captured as unknown as Uint8ClampedArray
    // 16x10 frame → 160 pixels → every alpha byte opaque.
    expect(data).toHaveLength(16 * 10 * 4)
    for (let i = 3; i < data.length; i += 4) expect(data[i]).toBe(255)
    expect(data.some((byte) => byte !== 0 && byte !== 255)).toBe(true)
  })

  it("produces different bytes for different seeds", () => {
    const frames: string[] = []
    ;(globalThis as { document?: unknown }).document = {
      createElement: () => {
        let snapshot = ""
        return {
          width: 0,
          height: 0,
          getContext: () => ({
            createImageData: (w: number, h: number) => ({
              data: new Uint8ClampedArray(w * h * 4),
            }),
            putImageData: (frame: { data: Uint8ClampedArray }) => {
              snapshot = frame.data.slice(0, 16).join(",")
            },
          }),
          toDataURL: () => `data:image/jpeg;base64,${snapshot}`,
        }
      },
    }

    frames.push(createNoiseImageDataUrl(16, 1), createNoiseImageDataUrl(16, 2))

    expect(frames[0]).not.toBe(frames[1])
  })
})

describe("buildStreamingReply", () => {
  it("reaches the target length with prose, code and a table", () => {
    const reply = buildStreamingReply(5_000)
    expect(reply.length).toBeGreaterThanOrEqual(5_000)
    expect(reply).toContain("```ts")
    expect(reply).toMatch(/^\| /m)
    expect(reply.endsWith(`\n\n${STREAMING_REPLY_ENDING}`)).toBe(true)
  })
})
