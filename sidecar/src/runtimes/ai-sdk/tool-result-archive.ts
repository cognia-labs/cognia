// One in-memory archive per active AI SDK executor. It never sees a raw MCP
// response: only a reviewed tool's own model projection can enter the store.
import { randomUUID } from "node:crypto"
import { tool, type ToolSet } from "ai"
import { z } from "zod"
import { jsonOutline, projectJson } from "../../context/json-projection.ts"
import { prepareModelToolOutput } from "../../policy/content-safety.ts"
import type { WorkerToolAdmission } from "../../policy/fence/admission.ts"
import type { SessionToolPermissionGate } from "../../policy/permission/ai-sdk-gate.ts"
import { personalToolDenied } from "../../policy/personal-egress.ts"
import { BUILTIN_SERVER_NAME, namespacedName } from "../../policy/tool-catalog/catalog.ts"
import { PLUGIN_TOOLS_SERVER_NAME } from "../../policy/tool-catalog/names.ts"
import { formatResultRef, RESULT_READER } from "../../shared/text/recoverable-ref.ts"
import { resultByteLimit } from "../../shared/text/result-budget.ts"
import type { ToolOutputReviewFn } from "../../shared/tool-lifecycle-hooks.ts"
import type { SendOptions } from "../../shared/wire/inbound.ts"
import type { AiSdkModelOutput } from "../../tools/adapters/ai-sdk-output.ts"
import { getAiSdkToolSource, markAiSdkToolSource } from "../../tools/adapters/ai-sdk-tool-search.ts"
import { passesToolLists } from "../../tools/adapters/allow-list.ts"

const MAX_ENTRIES = 16
const MAX_BYTES = 4 * 1024 * 1024
const MAX_ENTRY_BYTES = 1024 * 1024
const TTL_MS = 5 * 60 * 1000
const readerInput = z.object({
  result_id: z.string().uuid(),
  fields: z.array(z.string().min(1).max(120)).max(20).optional(),
  max_items: z.number().int().min(1).max(500).optional(),
  offset: z.number().int().min(0).optional(),
})
type Query = z.infer<typeof readerInput>
type Entry = {
  text: string
  source: string
  expires: number
  timer: NodeJS.Timeout
}

const size = (out: unknown) => Buffer.byteLength(JSON.stringify(out))

// The offset is a UTF-16 string position. Measure the finished, escaped SDK
// output in UTF-8, including pagination metadata and the outer text wrapper.
function readPage(text: string, query: Query, limit: number): string {
  const { fields = [], max_items, offset = 0 } = query
  let info: Record<string, unknown> = {}
  if (fields.length || max_items) {
    const { value, missing_fields, truncated_arrays } = projectJson(
      JSON.parse(text),
      fields,
      max_items
    )
    text = JSON.stringify(value)
    if (missing_fields.length) info.missing_fields = missing_fields
    if (truncated_arrays) info.truncated_arrays = truncated_arrays
  }
  if (offset >= text.length || /[\uDC00-\uDFFF]/.test(text[offset]!))
    throw new Error("Invalid result offset. Use the next_offset for the same projection.")
  const page = (end: number) =>
    JSON.stringify({
      ...info,
      body_text: text.slice(offset, end),
      ...(end < text.length ? { next_offset: end } : {}),
    })
  const fits = (end: number) => size({ type: "text", value: page(end) }) <= limit
  if (!fits(offset)) info = { metadata_omitted: true }
  let low = offset
  let high = Math.min(text.length, offset + limit)
  if (fits(high)) low = high
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (fits(mid)) low = mid
    else high = mid - 1
  }
  if (low < text.length && /[\uDC00-\uDFFF]/.test(text[low]!)) low--
  if (low === offset) throw new Error("Result page metadata too large. Request fewer fields.")
  return page(low)
}

export function createResultArchive({
  options,
  gate,
  worker,
  review,
  now = Date.now,
}: {
  options: SendOptions
  gate: SessionToolPermissionGate
  worker?: WorkerToolAdmission | undefined
  review?: ToolOutputReviewFn | undefined
  now?: () => number
}) {
  if (options.compaction?.enabled === false) return
  const budget = resultByteLimit(options.compaction?.maxToolResultTokens)
  if (budget === null || options.toolSurface === "none") return
  const name = namespacedName(RESULT_READER)
  if (
    !gate.canRequest(name, {}) ||
    !passesToolLists(
      RESULT_READER,
      BUILTIN_SERVER_NAME,
      new Set(options.allowedTools),
      new Set(options.disallowedTools)
    )
  )
    return

  // Preserve enough room even under a tiny token hint for a usable handle and
  // cursor. The existing cap is a token estimate; this is a serialized byte cap.
  const limit = Math.max(256, budget)
  const entries = new Map<string, Entry>()
  const refreshed = new Map<string, Set<string>>()
  let used = 0
  let generation = 0
  let closed = false
  const check = (value: unknown) =>
    prepareModelToolOutput(value, options.contentSafety?.injectionProtection)

  function remove(id: string) {
    const entry = entries.get(id)
    if (!entry) return
    clearTimeout(entry.timer)
    entries.delete(id)
    used -= Buffer.byteLength(entry.text)
  }

  function clear() {
    generation++
    for (const id of entries.keys()) remove(id)
  }

  function lookup(id: string) {
    const entry = entries.get(id)
    // A projection carries no original arguments or fresh execution permission.
    // Recheck the current source rules on both sides of asynchronous review.
    if (!entry || entry.expires <= now() || !gate.canRequest(entry.source, {})) {
      remove(id)
      throw new Error(
        "Result unavailable (expired, evicted, or no longer authorized). Do not rerun automatically."
      )
    }
    return entry
  }

  const reader = markAiSdkToolSource(
    tool({
      description:
        'Read a temporary result in this session without calling its source again. Project fields like items[].name or ["a.b"], optionally limit each array with max_items. Join body_text pages by passing next_offset as offset with the same fields and limit. Handles expire after five minutes, on eviction or at a paired device request boundary.',
      inputSchema: readerInput,
      execute: async (input, context) => {
        const parse = (value: unknown) => readerInput.parse(value)
        const effective = await gate(name, parse(input), context.abortSignal, parse, {
          annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
        })
        const query = parse(effective)
        if (worker) {
          await worker.admit(name, context.toolCallId)
          worker.assertAllowed()
        }
        context.abortSignal?.throwIfAborted()
        const page = readPage(lookup(query.result_id).text, query, Math.min(limit, 16_384))
        const reviewed = await review?.(name, context.toolCallId, page, false, effective)
        context.abortSignal?.throwIfAborted()
        lookup(query.result_id)
        const approved = check(reviewed ?? page)
        const result = typeof approved === "string" ? approved : JSON.stringify(approved)
        if (size({ type: "text", value: result }) > Math.min(limit, 16_384))
          throw new Error("Reviewed result page exceeds the output limit")
        return result
      },
      toModelOutput: ({ output }) => ({
        type: "text",
        value: typeof output === "string" ? output : JSON.stringify(output),
      }),
    }),
    { serverName: BUILTIN_SERVER_NAME, alwaysLoad: true }
  )

  function shorten(source: string, output: AiSdkModelOutput): AiSdkModelOutput {
    if (closed || personalToolDenied(source, options))
      throw new Error("Tool result unavailable in the current session")
    for (const [prefix, current] of refreshed)
      if (source.startsWith(prefix) && !current.has(source))
        throw new Error("Tool result unavailable after a catalog change")
    if (
      (output.type !== "json" && output.type !== "text" && output.type !== "content") ||
      size(output) <= limit
    )
      return output

    // Preserve non-JSON text and binary parts. Some MCP servers include the
    // same JSON twice. Archive each distinct representation only once.
    const texts = new Set<string>()
    const keep =
      output.type === "content"
        ? output.value.filter((part) => {
            if (part.type !== "text" || !isStructured(part.text)) return true
            texts.add(part.text)
            return false
          })
        : []
    if (output.type === "json" && output.value && typeof output.value === "object")
      texts.add(JSON.stringify(output.value))
    if (output.type === "text" && isStructured(output.value)) texts.add(output.value)
    if (!texts.size) return output
    const text = texts.size === 1 ? [...texts][0]! : "[" + [...texts].join(",") + "]"
    const render = (summary: string): AiSdkModelOutput =>
      keep.length
        ? { type: "content", value: [{ type: "text", text: summary }, ...keep] }
        : { type: "text", value: summary }
    if (Buffer.byteLength(text) > MAX_ENTRY_BYTES)
      return render(
        "JSON exceeds the temporary archive limit. Request fewer records from the source."
      )
    const safe = check(text)
    if (typeof safe !== "string" || !isStructured(safe))
      throw new Error("Reviewed output is unavailable for structured retrieval")
    const bytes = Buffer.byteLength(safe)
    if (bytes > MAX_ENTRY_BYTES) return render("Reviewed JSON exceeds the temporary archive limit.")
    const id = randomUUID()
    if (!gate.canRequest(name, { result_id: id })) return output
    const ref = formatResultRef(id)
    const paths = jsonOutline(JSON.parse(safe))
    const summary = () => ref + "\n" + JSON.stringify({ bytes, fields: paths })
    // Count media once. It must remain intact even when it consumes the
    // entire text allowance, in which case emit just the recovery handle.
    const fixed = size(render("")) - size("")
    while (paths.length && fixed + size(summary()) > limit) paths.pop()
    const result = render(fixed + size(summary()) <= limit ? summary() : ref)
    while (used + bytes > MAX_BYTES || entries.size >= MAX_ENTRIES)
      remove(entries.keys().next().value!)
    const timer = setTimeout(() => remove(id), TTL_MS)
    timer.unref()
    entries.set(id, { source, text: safe, expires: now() + TTL_MS, timer })
    used += bytes
    return result
  }

  return {
    clear,
    refreshServer(server: string, current: object) {
      const prefix = "mcp__" + server + "__"
      refreshed.set(prefix, new Set(Object.keys(current)))
      for (const [id, entry] of entries) if (entry.source.startsWith(prefix)) remove(id)
    },
    close() {
      closed = true
      clear()
    },
    // Called on the permission-filtered map before aliases and ToolSearch.
    // Deferred calls delegate to these same mappers. Never replace execute.
    bind(tools: ToolSet): ToolSet {
      if (closed || Object.hasOwn(tools, RESULT_READER)) return tools
      const result: ToolSet = { ...tools }
      let active = false
      for (const [key, definition] of Object.entries(tools)) {
        const meta = getAiSdkToolSource(definition)
        const plugin = meta?.serverName === PLUGIN_TOOLS_SERVER_NAME
        if (!plugin && !key.startsWith("mcp__")) continue
        const mapper = definition.toModelOutput
        if (!definition.execute || !mapper) continue
        const source = plugin ? "mcp__" + PLUGIN_TOOLS_SERVER_NAME + "__" + key : key
        result[key] = markAiSdkToolSource(
          {
            ...definition,
            toModelOutput: async (args: Parameters<typeof mapper>[0]) => {
              const owner = generation
              const output = await mapper(args)
              if (owner !== generation)
                throw new Error("Tool result unavailable after archive reset")
              return shorten(source, output)
            },
          },
          meta ?? {}
        )
        active = true
      }
      if (active) result[RESULT_READER] = reader
      return result
    },
  }
}

function isStructured(text: string): boolean {
  if (!/^\s*[[{]/.test(text)) return false
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}
