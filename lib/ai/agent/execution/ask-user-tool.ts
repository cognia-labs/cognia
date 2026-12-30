// The `ask_user` tool — lets the agent pause mid-task and ask the user a
// structured question (single/multi choice and/or free text), blocking until
// they answer. OpenCode-style elicitation.
//
// It rides the EXISTING plugin-tool round-trip (no sidecar/Rust changes): a
// manifest entry surfaces it to the sidecar's `cognia-plugin-tools` MCP
// server, the model's call comes back as a `plugin_tool_exec` event, and
// `handlePluginToolExec` routes the `ask_user` name to the renderer's
// ask-user dialog controller, which resolves with the formatted answer.

import type { PluginToolManifestEntry } from "@/lib/plugin/bridge/sidecar-tools-bridge"

export const ASK_USER_TOOL_NAME = "ask_user"

/** Synthetic plugin id namespacing the tool in the manifest / audit trail. */
export const ASK_USER_PLUGIN_ID = "cognia-ask-user"

/** A selectable choice offered to the user. */
export interface AskUserOption {
  value: string
  label: string
  /** Optional short tradeoff/impact subtitle shown beneath the option label. */
  description?: string
  /** Highlights this option as the recommended default choice. */
  recommended?: boolean
  /**
   * Optional rich option preview: Markdown/code/ASCII mockup, fenced Mermaid
   * diagram, or image URL / uploaded Feishu image_key.
   */
  preview?: string
  previewFormat?: "markdown" | "mermaid" | "image" | "html"
}

/** First-class visual or rendered artifact attached to a complex AUQ card. */
export type AskUserVisual =
  | { kind: "image"; title?: string; src: string; alt?: string }
  | { kind: "mermaid"; title?: string; code: string; imageSrc?: string }
  | { kind: "chart"; title?: string; chartSpec: Record<string, unknown>; heightPx?: number }
  | {
      kind: "table"
      title?: string
      columns: Array<{ name: string; label: string }>
      rows: Array<Record<string, string>>
    }

/** Parsed `ask_user` tool input (model-supplied). */
export interface AskUserRequest {
  question: string
  options: AskUserOption[]
  multiSelect: boolean
  allowText: boolean
  /** Short category badge (e.g. "架构选型", "视觉方案"). */
  header?: string
  /** Optional rich Markdown context displayed above visuals/options. */
  context?: string
  /** Optional question-level visual (VChart chart, comparison table, image, or Mermaid diagram). */
  visual?: AskUserVisual
  /** Optional multi-question wizard step indicator (e.g. step 2 of 3). */
  step?: { current: number; total: number }
}

/** The user's answer, handed back to the model as the tool result. */
export interface AskUserAnswer {
  /** Values of the selected options (empty when none / text-only). */
  selected: string[]
  /** Free-text answer (empty when not provided). */
  text: string
  /** True when the user dismissed the prompt without answering. */
  cancelled: boolean
}

export const ASK_USER_SCHEMA = {
  type: "object",
  properties: {
    question: {
      type: "string",
      description: "The question to ask the user.",
    },
    options: {
      type: "array",
      description: "Optional choices for the user to pick from.",
      items: {
        type: "object",
        properties: {
          value: { type: "string", description: "Machine value returned on selection." },
          label: { type: "string", description: "Human-readable choice label." },
          description: { type: "string", description: "Optional tradeoff or impact summary." },
          recommended: { type: "boolean", description: "Mark as recommended default choice." },
          preview: {
            type: "string",
            description: "Optional Markdown/code/ASCII mockup, Mermaid code, or image URL preview.",
          },
          previewFormat: {
            type: "string",
            enum: ["markdown", "mermaid", "image", "html"],
          },
        },
        required: ["value", "label"],
      },
    },
    header: { type: "string", description: "Short category tag shown on the question card." },
    context: { type: "string", description: "Optional Markdown context shown above the choices." },
    multiSelect: {
      type: "boolean",
      description: "Allow selecting more than one option (checkboxes instead of radios).",
    },
    allowText: {
      type: "boolean",
      description: "Also let the user type a free-text answer.",
    },
  },
  required: ["question"],
} as const

/** The manifest entry that surfaces `ask_user` to the sidecar tool server. */
export function buildAskUserManifestEntry(): PluginToolManifestEntry {
  return {
    name: ASK_USER_TOOL_NAME,
    description:
      "Pause and ask the user a question, then wait for their answer. Provide `options` for a choice prompt (set `multiSelect` for several), and/or `allowText` for free text. Use when you need a decision or missing information you cannot infer.",
    jsonSchema: ASK_USER_SCHEMA as unknown as object,
    pluginId: ASK_USER_PLUGIN_ID,
    // The user may take an arbitrarily long time to answer — disable the
    // sidecar's 120s round-trip timeout so the question never gets severed
    // mid-prompt. The renderer dialog always resolves (answer or cancel).
    timeoutMs: 0,
  }
}

/**
 * Normalize raw model-supplied args into a well-formed request. Drops
 * malformed options, coerces flags, and guarantees a non-empty question
 * string so the dialog never renders blank.
 */
export function parseAskUserArgs(args: Record<string, unknown>): AskUserRequest {
  const question = typeof args.question === "string" ? args.question.trim() : ""
  const rawOptions = Array.isArray(args.options) ? args.options : []
  const options: AskUserOption[] = []
  for (const o of rawOptions) {
    if (!o || typeof o !== "object") continue
    const rec = o as Record<string, unknown>
    const value = rec.value
    const label = rec.label
    if (typeof value !== "string") continue
    const description =
      typeof rec.description === "string" && rec.description.trim()
        ? rec.description.trim()
        : undefined
    const recommended = rec.recommended === true ? true : undefined
    const preview =
      typeof rec.preview === "string" && rec.preview.trim() ? rec.preview.trim() : undefined
    const previewFormat =
      rec.previewFormat === "markdown" ||
      rec.previewFormat === "mermaid" ||
      rec.previewFormat === "image" ||
      rec.previewFormat === "html"
        ? rec.previewFormat
        : undefined
    options.push({
      value,
      label: typeof label === "string" && label ? label : value,
      ...(description ? { description } : {}),
      ...(recommended ? { recommended } : {}),
      ...(preview ? { preview } : {}),
      ...(previewFormat ? { previewFormat } : {}),
    })
  }
  const header =
    typeof args.header === "string" && args.header.trim()
      ? args.header.trim().slice(0, 24)
      : undefined
  const context =
    typeof args.context === "string" && args.context.trim() ? args.context.trim() : undefined
  const rawStep = args.step as { current?: unknown; total?: unknown } | undefined
  const step =
    rawStep &&
    typeof rawStep === "object" &&
    typeof rawStep.current === "number" &&
    typeof rawStep.total === "number" &&
    Number.isInteger(rawStep.current) &&
    Number.isInteger(rawStep.total) &&
    rawStep.current >= 1 &&
    rawStep.total >= rawStep.current
      ? { current: rawStep.current, total: rawStep.total }
      : undefined
  const rawVisual = args.visual as Record<string, unknown> | undefined
  let visual: AskUserVisual | undefined
  if (rawVisual && typeof rawVisual === "object") {
    const title =
      typeof rawVisual.title === "string" && rawVisual.title.trim()
        ? rawVisual.title.trim()
        : undefined
    if (rawVisual.kind === "image" && typeof rawVisual.src === "string" && rawVisual.src.trim()) {
      visual = {
        kind: "image",
        ...(title ? { title } : {}),
        src: rawVisual.src.trim(),
        ...(typeof rawVisual.alt === "string" && rawVisual.alt.trim()
          ? { alt: rawVisual.alt.trim() }
          : {}),
      }
    } else if (
      rawVisual.kind === "mermaid" &&
      typeof rawVisual.code === "string" &&
      rawVisual.code.trim()
    ) {
      visual = {
        kind: "mermaid",
        ...(title ? { title } : {}),
        code: rawVisual.code.trim(),
        ...(typeof rawVisual.imageSrc === "string" && rawVisual.imageSrc.trim()
          ? { imageSrc: rawVisual.imageSrc.trim() }
          : {}),
      }
    } else if (
      rawVisual.kind === "chart" &&
      rawVisual.chartSpec &&
      typeof rawVisual.chartSpec === "object" &&
      !Array.isArray(rawVisual.chartSpec)
    ) {
      visual = {
        kind: "chart",
        ...(title ? { title } : {}),
        chartSpec: rawVisual.chartSpec as Record<string, unknown>,
        ...(typeof rawVisual.heightPx === "number" && Number.isFinite(rawVisual.heightPx)
          ? { heightPx: rawVisual.heightPx }
          : {}),
      }
    } else if (
      rawVisual.kind === "table" &&
      Array.isArray(rawVisual.columns) &&
      Array.isArray(rawVisual.rows)
    ) {
      const columns = rawVisual.columns
        .filter(
          (c): c is { name: string; label: string } =>
            Boolean(c) &&
            typeof c === "object" &&
            typeof (c as { name?: unknown }).name === "string" &&
            typeof (c as { label?: unknown }).label === "string"
        )
        .slice(0, 6)
      const rows = rawVisual.rows
        .filter(
          (r): r is Record<string, string> =>
            Boolean(r) && typeof r === "object" && !Array.isArray(r)
        )
        .slice(0, 20)
      if (columns.length > 0 && rows.length > 0) {
        visual = { kind: "table", ...(title ? { title } : {}), columns, rows }
      }
    }
  }
  return {
    question: question || "(no question provided)",
    options,
    multiSelect: args.multiSelect === true,
    // Always offer custom free-text input by default (unless explicitly opted
    // out with allowText: false when options exist) so users are never trapped.
    allowText: args.allowText !== false || options.length === 0,
    ...(header ? { header } : {}),
    ...(context ? { context } : {}),
    ...(visual ? { visual } : {}),
    ...(step ? { step } : {}),
  }
}

/** The one question of an {@link askUserInputQuestion} form. */
const ASK_USER_QUESTION_ID = "answer"

/** The question as an agent's structured user-input request carries it to another device. */
export function askUserInputQuestion(request: AskUserRequest) {
  return {
    id: ASK_USER_QUESTION_ID,
    ...(request.header ? { header: request.header } : {}),
    question: request.context ? `${request.context}\n\n${request.question}` : request.question,
    options: request.options.map(({ label, description, preview }) => ({
      label,
      ...(description ? { description } : {}),
      ...(preview ? { preview } : {}),
    })),
    isOther: request.allowText,
    multiple: request.multiSelect,
  }
}

/** The answer to an {@link askUserInputQuestion}: labels it offered, and what was typed. */
export function askUserAnswerFromInput(
  request: AskUserRequest,
  answers: Record<string, string[]> | undefined
): AskUserAnswer {
  const given = answers?.[ASK_USER_QUESTION_ID]
  if (!given) return { selected: [], text: "", cancelled: true }
  const selected: string[] = []
  const typed: string[] = []
  for (const entry of given) {
    const option = request.options.find(({ label }) => label === entry)
    if (option) selected.push(option.value)
    else typed.push(entry)
  }
  return { selected, text: typed.join("\n"), cancelled: false }
}

/**
 * Render the answer as the plain-text tool result the model reads. Labels are
 * preferred over raw values for readability; falls back to the value.
 */
export function formatAskUserAnswer(request: AskUserRequest, answer: AskUserAnswer): string {
  if (answer.cancelled) return "The user dismissed the question without answering."
  const parts: string[] = []
  if (answer.selected.length > 0) {
    const labels = answer.selected.map(
      (v) => request.options.find((o) => o.value === v)?.label ?? v
    )
    parts.push(`Selected: ${labels.join(", ")}`)
  }
  if (answer.text.trim()) parts.push(`Answer: ${answer.text.trim()}`)
  return parts.length > 0 ? parts.join("\n") : "The user submitted an empty answer."
}
