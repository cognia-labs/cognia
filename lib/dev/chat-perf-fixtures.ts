/**
 * Fixture builders for the chat render-performance benchmark
 * (`tests/e2e/mobile/chat-render-perf.spec.ts`).
 *
 * Dev/E2E only — reached exclusively through `expose-test-globals.tsx`, which
 * is dead-code-eliminated unless `NEXT_PUBLIC_E2E === "1"`.
 *
 * Split from the seeder so the message-shaping logic is unit-testable in
 * jsdom: `buildPerfConversation` is pure and takes the image factory as a
 * parameter (the same seam `prepareComposerAttachments` uses for
 * `optimizeImage`), while `createNoiseImageDataUrl` is the browser-only half
 * that needs a real canvas.
 */

/** 1x1 transparent PNG — the jsdom / no-canvas fallback. */
export const TRANSPARENT_PIXEL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="

export interface ChatPerfMediaOptions {
  /** Total images to scatter across assistant turns, round-robin. */
  images?: number
  /** Long edge in px of each generated image. Default 1568. */
  imageLongEdge?: number
  /** Total mermaid diagrams to scatter across assistant turns. */
  charts?: number
  /** Nodes per generated mermaid diagram. Default 12. */
  chartNodes?: number
  /** When set, append one assistant turn carrying a markdown table of N rows. */
  tableRows?: number
  /** When set, append one assistant turn carrying a fenced code block of N lines. */
  codeLines?: number
  /** Total tool calls to scatter across assistant turns, with mixed results (`toolCallPart`). */
  toolCalls?: number
  /** Lines in the output of every tenth call, a shell command. Default 200. */
  toolOutputLines?: number
}

export interface SeededPerfMessage {
  id: string
  role: "user" | "assistant"
  parts: Array<Record<string, unknown>>
  metadata: { sessionId: string; createdAt: number }
}

export interface BuildPerfConversationInput {
  sessionId: string
  /** Number of user/assistant pairs. */
  turns: number
  media?: ChatPerfMediaOptions
  /** Produces a data URL for image `index`. Injected so tests can stub it. */
  makeImage: (index: number) => string
  /** Deterministic clock base — callers pass `Date.now()` once. */
  baseTime: number
}

export interface BuildPerfConversationResult {
  messages: SeededPerfMessage[]
}

/**
 * Aspect ratio of a typical desktop screenshot (16:10). The benchmark's whole
 * point is to reproduce the agent-screenshot shape, so the short edge is
 * derived rather than configurable.
 */
const SHORT_EDGE_RATIO = 10 / 16

export interface PixelSize {
  width: number
  height: number
}

export function imageDimensions(longEdge: number): PixelSize {
  return { width: longEdge, height: Math.round(longEdge * SHORT_EDGE_RATIO) }
}

const decodedBytes = ({ width, height }: PixelSize) => width * height * 4

/**
 * The pixel size a PNG or JPEG data URL decodes to, read from its header. A
 * frame that fell back to a placeholder is the same kind of part with the same
 * count; only its size tells.
 */
export function encodedImageSize(url: string): PixelSize | null {
  const comma = url.indexOf(",")
  if (comma < 0) return null
  // 64 KB of bytes: a JPEG's size sits behind its metadata segments.
  let bytes: Uint8Array
  try {
    bytes = Uint8Array.from(atob(url.slice(comma + 1, comma + 1 + 87_380)), (c) => c.charCodeAt(0))
  } catch {
    return null
  }
  const view = new DataView(bytes.buffer)
  if (bytes.length >= 24 && view.getUint32(0) === 0x89504e47) {
    return { width: view.getUint32(16), height: view.getUint32(20) }
  }
  if (bytes.length < 4 || view.getUint16(0) !== 0xffd8) return null
  for (let at = 2; at + 9 <= bytes.length && bytes[at] === 0xff; at += 2 + view.getUint16(at + 2)) {
    const marker = bytes[at + 1]!
    // SOF0–SOF15 name the frame size, except DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { width: view.getUint16(at + 7), height: view.getUint16(at + 5) }
    }
  }
  return null
}

/**
 * Build the message array for a benchmark conversation.
 *
 * Images ride as `file` parts (`{type:"file", url, mediaType, filename}`) —
 * the shape `MessageRenderer` collects into `MessageImageGallery` and the
 * shared lightbox, i.e. the same path a real attachment or agent screenshot
 * takes. Charts/tables/code ride as markdown inside a `text` part so they go
 * through `MarkdownRenderer`'s fence routing.
 */
export function buildPerfConversation({
  sessionId,
  turns,
  media = {},
  makeImage,
  baseTime,
}: BuildPerfConversationInput): BuildPerfConversationResult {
  const {
    images = 0,
    charts = 0,
    chartNodes = 12,
    tableRows = 0,
    codeLines = 0,
    toolCalls = 0,
    toolOutputLines = 200,
  } = media

  const messages: SeededPerfMessage[] = []
  let clock = baseTime

  // Spread N artifacts over `turns` assistant turns as evenly as possible:
  // turn `t` carries images with index in [floor(t*N/turns), floor((t+1)*N/turns)).
  const spread = (total: number, turn: number): [number, number] =>
    turns <= 0
      ? [0, 0]
      : [Math.floor((turn * total) / turns), Math.floor(((turn + 1) * total) / turns)]

  for (let turn = 0; turn < turns; turn++) {
    messages.push({
      id: `seed-u-${turn}`,
      role: "user",
      parts: [{ type: "text", text: `Question number ${turn}` }],
      metadata: { sessionId, createdAt: clock++ },
    })

    const [toolFrom, toolTo] = spread(toolCalls, turn)
    const parts: Array<Record<string, unknown>> = [
      ...Array.from({ length: toolTo - toolFrom }, (_, offset) =>
        toolCallPart(toolFrom + offset, toolOutputLines)
      ),
      {
        type: "text",
        // Long enough that a handful of turns overflow the viewport, which is
        // the precondition for anything scroll-related.
        text: `Answer number ${turn}. ${"filler ".repeat(40)}`,
      },
    ]

    const [chartFrom, chartTo] = spread(charts, turn)
    for (let c = chartFrom; c < chartTo; c++) {
      parts.push({
        type: "text",
        text: "```mermaid\n" + buildMermaidSource(chartNodes, c) + "\n```",
      })
    }

    const [imgFrom, imgTo] = spread(images, turn)
    for (let i = imgFrom; i < imgTo; i++) {
      const url = makeImage(i)
      parts.push({
        type: "file",
        url,
        mediaType: dataUrlMediaType(url),
        filename: `screenshot-${i}.jpg`,
      })
    }

    messages.push({
      id: `seed-a-${turn}`,
      role: "assistant",
      parts,
      metadata: { sessionId, createdAt: clock++ },
    })
  }

  if (tableRows > 0) {
    messages.push({
      id: "seed-u-table",
      role: "user",
      parts: [{ type: "text", text: "Show me the table" }],
      metadata: { sessionId, createdAt: clock++ },
    })
    messages.push({
      id: "seed-a-table",
      role: "assistant",
      parts: [{ type: "text", text: buildMarkdownTable(tableRows) }],
      metadata: { sessionId, createdAt: clock++ },
    })
  }

  if (codeLines > 0) {
    messages.push({
      id: "seed-u-code",
      role: "user",
      parts: [{ type: "text", text: "Show me the code" }],
      metadata: { sessionId, createdAt: clock++ },
    })
    messages.push({
      id: "seed-a-code",
      role: "assistant",
      parts: [{ type: "text", text: "```ts\n" + buildCodeBlock(codeLines) + "\n```" }],
      metadata: { sessionId, createdAt: clock++ },
    })
  }

  return { messages }
}

/** What the engine answers for a call the person refused (`isRefusalText` reads it). */
const REFUSED_BY_USER = "The user doesn't want to proceed with this tool use."

const fileLines = (index: number, lines: number) =>
  Array.from({ length: lines }, (_, line) => `export const value${index}_${line} = ${line}`).join(
    "\n"
  )

/**
 * Call `index` of an agent run, settled, in the shape the engine adapter
 * stores. Every ten calls hold the mix a working session has: one command with
 * long output, five reads, a search, an edit, a failed or refused command and
 * a plugin's tool.
 */
export function toolCallPart(index: number, outputLines: number): Record<string, unknown> {
  const call = (name: string, input: Record<string, unknown>, result: Record<string, unknown>) => ({
    type: `tool-${name}`,
    toolCallId: `seed-tool-${index}`,
    input,
    ...result,
  })
  const done = (output: string) => ({ state: "output-available", output })
  const failed = (errorText: string) => ({ state: "output-error", errorText })
  const file = `/workspace/src/file-${index}.ts`
  switch (index % 10) {
    case 0:
      return call(
        "Bash",
        { command: `pnpm test -- src/file-${index}.test.ts` },
        done(
          Array.from(
            { length: outputLines },
            (_, line) => `  ok ${line} - case ${line} of file-${index} (${line % 7} ms)`
          ).join("\n")
        )
      )
    case 6:
      return call(
        "Grep",
        { pattern: `value${index}`, path: "/workspace/src" },
        done(
          Array.from({ length: 12 }, (_, line) => `${file}:${line + 1}: value${index}`).join("\n")
        )
      )
    case 7:
      return call(
        "Edit",
        {
          file_path: file,
          old_string: fileLines(index, 6),
          new_string: fileLines(index + 1, 8),
        },
        done(`The file ${file} has been updated.`)
      )
    case 8: {
      const command = { command: `rm -rf build-${index}` }
      // Alternately the command failed and the person refused it.
      return index % 20 === 8
        ? call("Bash", command, failed(`rm: build-${index}: Permission denied`))
        : call("Bash", command, failed(REFUSED_BY_USER))
    }
    case 9:
      return call(
        "clipboard_history_list",
        {},
        done(
          JSON.stringify({
            ok: true,
            entries: Array.from({ length: 5 }, (_, entry) => ({
              text: `Clipboard entry ${entry} of call ${index}`,
              capturedAt: entry,
            })),
          })
        )
      )
    default:
      return call("Read", { file_path: file }, done(fileLines(index, 40)))
  }
}

/**
 * The work one benchmark conversation actually carries, counted off its
 * messages. A result reports this beside its timings, and a named tier refuses
 * a run whose workload fell below the tier's own (audit A13): shrinking a code
 * block from 185 KB to nothing used to pass the same bar.
 */
export interface PerfWorkload {
  messages: number
  /** UTF-8 bytes of every text part, fences included. */
  textBytes: number
  /** Fenced code blocks other than mermaid, and their body bytes. */
  codeBlocks: number
  codeBytes: number
  /** Mermaid fences. */
  charts: number
  /** Data rows of every Markdown table. */
  tableRows: number
  images: number
  /** Bytes of image payload embedded; depends on the encoder, so never a minimum. */
  imageBytes: number
  /** What the images take once decoded, at 4 bytes a pixel. */
  decodedImageBytes: number
  toolCalls: number
  /** Calls that failed or were refused. */
  failedToolCalls: number
  /** UTF-8 bytes of every tool result, failures included. */
  toolOutputBytes: number
}

const FENCE = /```([\w-]*)\n([\s\S]*?)\n```/g
const utf8 = new TextEncoder()

/** Data rows of the Markdown tables in `text`: each table minus header and separator. */
function tableRowsOf(text: string): number {
  let rows = 0
  let run = 0
  for (const line of [...text.split("\n"), ""]) {
    if (line.startsWith("|")) {
      run += 1
      continue
    }
    if (run >= 2) rows += run - 2
    run = 0
  }
  return rows
}

export function measurePerfWorkload(messages: readonly SeededPerfMessage[]): PerfWorkload {
  const workload: PerfWorkload = {
    messages: messages.length,
    textBytes: 0,
    codeBlocks: 0,
    codeBytes: 0,
    charts: 0,
    tableRows: 0,
    images: 0,
    imageBytes: 0,
    decodedImageBytes: 0,
    toolCalls: 0,
    failedToolCalls: 0,
    toolOutputBytes: 0,
  }
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type === "text" && typeof part.text === "string") {
        workload.textBytes += utf8.encode(part.text).length
        workload.tableRows += tableRowsOf(part.text)
        for (const [, language, body] of part.text.matchAll(FENCE)) {
          if (language === "mermaid") {
            workload.charts += 1
          } else {
            workload.codeBlocks += 1
            workload.codeBytes += utf8.encode(body).length
          }
        }
      } else if (part.type === "file" && typeof part.url === "string") {
        workload.images += 1
        workload.imageBytes += part.url.length
        const size = encodedImageSize(part.url)
        if (size) workload.decodedImageBytes += decodedBytes(size)
      } else if (typeof part.type === "string" && part.type.startsWith("tool-")) {
        workload.toolCalls += 1
        if (part.state === "output-error") workload.failedToolCalls += 1
        const result = part.output ?? part.errorText
        if (typeof result === "string") workload.toolOutputBytes += utf8.encode(result).length
      }
    }
  }
  return workload
}

/** The workload fields where `actual` falls below `minimum`, as `field actual < minimum`. */
export function workloadShortfall(actual: PerfWorkload, minimum: PerfWorkload): string[] {
  return (Object.keys(minimum) as Array<keyof PerfWorkload>)
    .filter((field) => field !== "imageBytes" && actual[field] < minimum[field])
    .map((field) => `${field} ${actual[field]} < ${minimum[field]}`)
}

/** Bumped whenever a builder here changes what a tier seeds or what a reply streams. */
export const CHAT_PERF_FIXTURE_VERSION = 2

export interface ChatPerfTier {
  turns: number
  images: number
  imageLongEdge: number
  charts: number
  chartNodes: number
  tableRows: number
  codeLines: number
  toolCalls: number
  toolOutputLines: number
}

/**
 * The benchmark's named tiers, matching the acceptance bars: `perf` must feel
 * smooth, `robust` only has to survive. `robust` seeds Retina-sized frames —
 * the default `screenshotScaling` is off, so that IS what a computer-use run
 * puts into a session today. `custom` has no tier of its own: every size comes
 * from the environment, and nothing is held to a bar or a minimum.
 */
export const CHAT_PERF_TIERS: Record<string, ChatPerfTier> = {
  perf: {
    turns: 60,
    images: 40,
    imageLongEdge: 1568,
    charts: 12,
    chartNodes: 12,
    tableRows: 0,
    codeLines: 0,
    toolCalls: 0,
    toolOutputLines: 0,
  },
  // ADR-0127 §5 — the two seedable acceptance scenarios. The streaming
  // (100 tok/s) and Companion-frames bars are pinned deterministically by
  // `hooks/chat/stream-coalescing.test.ts` and
  // `crates/cognia-companion-bus/src/event_batcher.rs`, not here.
  "adr0127-long": {
    // 1000 turns ⇒ 2000 messages, 40 images, 12 mermaid charts.
    turns: 1000,
    images: 40,
    imageLongEdge: 1568,
    charts: 12,
    chartNodes: 12,
    tableRows: 0,
    codeLines: 0,
    toolCalls: 0,
    toolOutputLines: 0,
  },
  "adr0127-codeblock": {
    // One turn carrying a ~200 KB code fence (≈ 80 chars/line × 2600 lines).
    turns: 1,
    images: 0,
    imageLongEdge: 0,
    charts: 0,
    chartNodes: 0,
    tableRows: 0,
    codeLines: 2600,
    toolCalls: 0,
    toolOutputLines: 0,
  },
  robust: {
    turns: 200,
    images: 150,
    imageLongEdge: 2560,
    charts: 40,
    chartNodes: 40,
    tableRows: 5000,
    codeLines: 10000,
    toolCalls: 0,
    toolOutputLines: 0,
  },
  // A working session: ten calls a turn, some of them failed or refused, long
  // command output and screenshots. The reply it streams runs tools as well.
  agent: {
    turns: 40,
    images: 12,
    imageLongEdge: 1568,
    charts: 0,
    chartNodes: 0,
    tableRows: 0,
    codeLines: 0,
    toolCalls: 400,
    toolOutputLines: 400,
  },
}

export const CUSTOM_CHAT_PERF_TIER = "custom"

const ZERO_TIER: ChatPerfTier = {
  turns: 0,
  images: 0,
  imageLongEdge: 0,
  charts: 0,
  chartNodes: 0,
  tableRows: 0,
  codeLines: 0,
  toolCalls: 0,
  toolOutputLines: 0,
}

export interface ResolvedChatPerfTier {
  name: string
  config: ChatPerfTier
  /** The named tier's own workload; `null` for `custom`. */
  minimum: PerfWorkload | null
}

/**
 * The tier a run asks for, with any `CHAT_PERF_*` size overrides applied. An
 * unknown name is an error rather than a silent `perf`: a result must name
 * the dataset it measured.
 */
export function resolveChatPerfTier(env: Record<string, string | undefined>): ResolvedChatPerfTier {
  const name = env.CHAT_PERF_TIER ?? "perf"
  const named = CHAT_PERF_TIERS[name]
  if (!named && name !== CUSTOM_CHAT_PERF_TIER) {
    throw new Error(
      `Unknown CHAT_PERF_TIER "${name}"; use one of ${[...Object.keys(CHAT_PERF_TIERS), CUSTOM_CHAT_PERF_TIER].join(", ")}`
    )
  }
  const base = named ?? ZERO_TIER
  const num = (value: string | undefined, fallback: number) => {
    if (value === undefined) return fallback
    const parsed = Number(value)
    if (!Number.isInteger(parsed) || parsed < 0) {
      throw new Error(`A CHAT_PERF_* size must be a non-negative integer, got "${value}"`)
    }
    return parsed
  }
  const config: ChatPerfTier = {
    turns: num(env.CHAT_PERF_TURNS, base.turns),
    images: num(env.CHAT_PERF_IMAGES, base.images),
    imageLongEdge: num(env.CHAT_PERF_IMAGE_EDGE, base.imageLongEdge),
    charts: num(env.CHAT_PERF_CHARTS, base.charts),
    chartNodes: num(env.CHAT_PERF_CHART_NODES, base.chartNodes),
    tableRows: num(env.CHAT_PERF_TABLE_ROWS, base.tableRows),
    codeLines: num(env.CHAT_PERF_CODE_LINES, base.codeLines),
    toolCalls: num(env.CHAT_PERF_TOOL_CALLS, base.toolCalls),
    toolOutputLines: num(env.CHAT_PERF_TOOL_OUTPUT_LINES, base.toolOutputLines),
  }
  const minimum = named
    ? {
        ...measurePerfWorkload(
          buildPerfConversation({
            sessionId: "tier",
            turns: named.turns,
            media: named,
            makeImage: () => TRANSPARENT_PIXEL,
            baseTime: 0,
          }).messages
        ),
        decodedImageBytes: named.images * decodedBytes(imageDimensions(named.imageLongEdge)),
      }
    : null
  return { name, config, minimum }
}

/** `data:image/jpeg;base64,…` → `image/jpeg`; falls back to `image/png`. */
export function dataUrlMediaType(url: string): string {
  const match = /^data:([^;,]+)/.exec(url)
  return match ? match[1] : "image/png"
}

/**
 * A flowchart with `nodes` nodes chained in a line plus a few cross edges, so
 * layout cost grows with the node count rather than degenerating into a
 * trivially-laid-out chain.
 */
export function buildMermaidSource(nodes: number, seed: number): string {
  const count = Math.max(2, nodes)
  const lines = [`flowchart TD`]
  for (let i = 0; i < count - 1; i++) {
    lines.push(`  n${seed}_${i}["Step ${i} of diagram ${seed}"] --> n${seed}_${i + 1}`)
  }
  // Cross edges every 4th node give the layout engine real work to do.
  for (let i = 0; i + 4 < count; i += 4) {
    lines.push(`  n${seed}_${i} -.-> n${seed}_${i + 4}`)
  }
  return lines.join("\n")
}

/** A GFM table of `rows` data rows over 4 columns. */
export function buildMarkdownTable(rows: number): string {
  const lines = ["| id | name | status | detail |", "| --- | --- | --- | --- |"]
  for (let r = 0; r < rows; r++) {
    lines.push(`| ${r} | item-${r} | ${r % 3 === 0 ? "ok" : "pending"} | detail text ${r} |`)
  }
  return lines.join("\n")
}

/** `lines` lines of plausible TypeScript, for the Shiki highlight path. */
export function buildCodeBlock(lines: number): string {
  const out: string[] = []
  for (let i = 0; i < lines; i++) {
    out.push(`export const value${i} = { id: ${i}, label: "row ${i}", enabled: ${i % 2 === 0} }`)
  }
  return out.join("\n")
}

/**
 * A full-frame noise image at the requested long edge, encoded as JPEG.
 *
 * Two properties the benchmark depends on:
 *   - **Noise, not a gradient** — a compressible frame would encode to a few
 *     KB and measure nothing. Full noise lands in the same byte band as a real
 *     Retina screenshot.
 *   - **Distinct per seed** — reusing one string would let V8 share the
 *     backing store across every message, and the heap measurement would
 *     under-report by the whole point of the test.
 *
 * Returns the transparent pixel when there is no 2D context (jsdom), matching
 * how `packages/ocr/src/image-prep.ts` degrades.
 */
export function createNoiseImageDataUrl(longEdge: number, seed: number): string {
  if (typeof document === "undefined") return TRANSPARENT_PIXEL
  const { width, height } = imageDimensions(longEdge)
  const canvas = document.createElement("canvas")
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext("2d")
  if (!ctx) return TRANSPARENT_PIXEL

  const frame = ctx.createImageData(width, height)
  const data = frame.data
  // xorshift32 — seeded per image so no two frames share bytes.
  let state = seed * 2654435761 || 1
  for (let i = 0; i < data.length; i += 4) {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    state |= 0
    data[i] = state & 0xff
    data[i + 1] = (state >>> 8) & 0xff
    data[i + 2] = (state >>> 16) & 0xff
    data[i + 3] = 255
  }
  ctx.putImageData(frame, 0, 0)
  return canvas.toDataURL("image/jpeg", 0.92)
}

/** The last words of a streamed reply, in more than one script, to look for on screen. */
export const STREAMING_REPLY_ENDING = "The reply ends here. 回复到此结束。✅"

/** A long mixed-Markdown reply for the streaming benchmark. */
export function buildStreamingReply(targetChars: number): string {
  const blocks: string[] = []
  let length = 0
  for (let i = 0; length < targetChars; i++) {
    const block =
      i % 8 === 3
        ? `\`\`\`ts\n${buildCodeBlock(20)}\n\`\`\``
        : i % 8 === 6
          ? buildMarkdownTable(6)
          : `Paragraph ${i}: the agent reads **the files** it needs, writes a short plan with \`steps\`, and then edits code while it runs the tests. ${"More detail follows. ".repeat(4)}`
    blocks.push(block)
    length += block.length + 2
  }
  return [...blocks, STREAMING_REPLY_ENDING].join("\n\n")
}
