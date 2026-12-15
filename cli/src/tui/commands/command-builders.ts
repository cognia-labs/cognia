/**
 * Shared pure builders and parsers for slash commands.
 *
 * Centralizes the repeated patterns across config/picker/flag/content-part
 * commands so individual command modules stay declarative and cannot drift in
 * validation, hint formatting, or error wording.
 */
import { fileURLToPath } from "node:url"

import { validateA2UISurface } from "../a2ui/surface"
import { createCliTranslator, type CliLocale } from "../i18n"
import { sanitizeTerminalText } from "../render/terminal-block"
import type { ContentPartCell } from "../state/types"
import type {
  CommandArgSuggestion,
  CommandContext,
  CommandDescriptor,
  CommandEffect,
  CommandHandler,
} from "./types"

/** Configuration for {@link createEnumPickerHandler}. */
export interface EnumPickerOptions<T extends string> {
  /** Allowed values (static list or resolved per invocation). */
  modes: readonly T[] | ((ctx: CommandContext) => readonly T[])
  /** Title shown at the top of the select overlay. */
  title: string
  /** Noun used in the default unknown-value notice (`Unknown <noun> "…" — choose: …`). */
  noun: string
  /** Slash command re-dispatched when a row is picked in the select overlay. */
  onSelectCommand: string
  /** Read the active value from the current command context. */
  getCurrent: (ctx: CommandContext) => T
  /** Build the effect emitted for a valid value. */
  effect: (mode: T, ctx: CommandContext) => CommandEffect
  /** Optional per-mode description map or resolver (`current — <hint>` vs `"current"`). */
  hints?:
    Readonly<Partial<Record<T, string>>> | ((mode: T, ctx: CommandContext) => string | undefined)
  /** Preselect the current mode in the picker (default `true`; pass `false` for `index: 0`). */
  selectCurrentIndex?: boolean
  /** Optional custom unknown-value notice builder. */
  unknownNotice?: (value: string, modes: readonly T[]) => string
  /** Optional notice returned when the requested mode is already active (skips `effect`). */
  alreadyOnCurrentNotice?: (current: T) => string
}

/**
 * Build a pure command handler for an enum-valued setting:
 *   - bare invocation → open a select overlay listing `modes` with the active one marked
 *   - unknown value → return a notice listing valid choices
 *   - already active (when `alreadyOnCurrentNotice` is provided) → return that notice
 *   - valid value → emit `effect(mode, ctx)`
 */
export function createEnumPickerHandler<T extends string>(
  opts: EnumPickerOptions<T>
): CommandHandler {
  return (ctx: CommandContext): CommandEffect => {
    const requested = ctx.args.trim().toLowerCase()
    const current = opts.getCurrent(ctx)
    const modes = typeof opts.modes === "function" ? opts.modes(ctx) : opts.modes

    if (!requested) {
      const items = modes.map((mode) => {
        const rawHint =
          typeof opts.hints === "function" ? opts.hints(mode, ctx) : opts.hints?.[mode]
        const hint = mode === current ? (rawHint ? `current — ${rawHint}` : "current") : rawHint
        return { id: mode, label: mode, hint }
      })
      const index = opts.selectCurrentIndex === false ? 0 : Math.max(0, modes.indexOf(current))
      return {
        kind: "openOverlay",
        overlay: {
          kind: "select",
          title: opts.title,
          items,
          index,
          onSelectCommand: opts.onSelectCommand,
        },
      }
    }

    const matched = modes.find((m) => m.toLowerCase() === requested)
    if (!matched) {
      const message = opts.unknownNotice
        ? opts.unknownNotice(requested, modes)
        : `Unknown ${opts.noun} "${requested}" — choose: ${modes.join(", ")}`
      return { kind: "notice", message }
    }

    if (opts.alreadyOnCurrentNotice && matched === current) {
      return { kind: "notice", message: opts.alreadyOnCurrentNotice(current) }
    }

    return opts.effect(matched, ctx)
  }
}

/**
 * Build a `completeArg` function for the slash palette that completes the first
 * argument against a fixed set of enum values (with optional descriptions).
 */
export function enumCompleteArg<T extends string>(
  modes: readonly T[],
  hints?: Readonly<Partial<Record<T, string>>>
): NonNullable<CommandDescriptor["completeArg"]> {
  return (_ctx, argIndex, token): CommandArgSuggestion[] => {
    if (argIndex !== 0) return []
    const needle = token.toLowerCase()
    return modes
      .filter((mode) => mode.toLowerCase().startsWith(needle))
      .map((value) => {
        const description = hints?.[value]
        return description !== undefined ? { value, description } : { value }
      })
  }
}

/**
 * Parse a boolean toggle argument:
 *   - `""` → `!current`
 *   - `on | true | enable` → `true`
 *   - `off | false | disable` → `false`
 *   - anything else → `null`
 */
export function parseBooleanToggle(arg: string, current: boolean): boolean | null {
  const normalized = arg.trim().toLowerCase()
  if (normalized === "") return !current
  if (normalized === "on" || normalized === "true" || normalized === "enable") return true
  if (normalized === "off" || normalized === "false" || normalized === "disable") return false
  return null
}

/** Result of {@link parsePositiveIntFlag}. */
export interface PositiveIntFlagResult {
  value?: number
  rest: string[]
  error?: string
}

/**
 * Extract an integer flag (`--flag=N` or `--flag N`) from `tokens`. Rejects
 * missing or non-integer values with an explicit error message and clamps valid
 * integers with `clamp`.
 */
export function parsePositiveIntFlag(
  tokens: string[],
  flagNames: readonly string[],
  clamp: (n: number) => number
): PositiveIntFlagResult {
  const rest: string[] = []
  let value: number | undefined

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    const eqFlag = flagNames.find((flag) => token.startsWith(`${flag}=`))
    if (eqFlag) {
      const rawVal = token.slice(eqFlag.length + 1)
      if (!/^\d+$/.test(rawVal)) {
        return {
          ...(value !== undefined ? { value } : {}),
          rest,
          error: `Invalid ${eqFlag} value "${rawVal}" — expected a positive integer.`,
        }
      }
      value = clamp(Number(rawVal))
      continue
    }

    if (flagNames.includes(token)) {
      const next = tokens[i + 1]
      if (!next || !/^\d+$/.test(next)) {
        return {
          ...(value !== undefined ? { value } : {}),
          rest,
          error: `Invalid ${token} value "${next ?? ""}" — expected a positive integer.`,
        }
      }
      value = clamp(Number(next))
      i++
      continue
    }

    rest.push(token)
  }

  return { ...(value !== undefined ? { value } : {}), rest }
}

function resolveFilePartPath(uri: string): string | null {
  const trimmed = uri.trim()
  if (!trimmed) return null
  if (/^file:\/\//i.test(trimmed)) {
    try {
      return fileURLToPath(trimmed)
    } catch {
      return null
    }
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return null
  return trimmed
}

/**
 * Resolve a transcript {@link ContentPartCell} to a {@link CommandEffect} for
 * `/open <partId>` and `/view <partId>`:
 *   - optionally handles `file` and `canvas-ref` parts (`opts.handleFileAndCanvas`)
 *   - validates `a2ui` surfaces via `validateA2UISurface`
 *   - falls back to a sanitized JSON document overlay for any other part kind
 */
export function openContentPartEffect(
  partId: string,
  cell: ContentPartCell,
  locale?: CliLocale,
  opts: { handleFileAndCanvas?: boolean } = {}
): CommandEffect {
  const part = cell.part
  if (opts.handleFileAndCanvas) {
    if (part.type === "file") {
      const localPath = resolveFilePartPath(part.uri)
      if (localPath) return { kind: "openFile", file: localPath }
      return {
        kind: "openOverlay",
        overlay: {
          kind: "document",
          title: `File · ${part.name}`,
          body: [
            `Name: ${part.name}`,
            `URI: ${part.uri}`,
            ...(part.mediaType ? [`Media type: ${part.mediaType}`] : []),
            ...(part.preview ? ["", part.preview] : []),
          ].join("\n"),
          format: "text",
        },
      }
    }
    if (part.type === "canvas-ref") {
      return {
        kind: "openOverlay",
        overlay: {
          kind: "document",
          title: `Canvas · ${part.title ?? part.canvasId}`,
          body: [
            `# ${part.title ?? part.canvasId}`,
            "",
            `Canvas ID: \`${part.canvasId}\``,
            "",
            "Interactive canvases open in the Cognia desktop app.",
          ].join("\n"),
          format: "markdown",
        },
      }
    }
  }

  const t = createCliTranslator(locale, "cliUiCommands")
  if (part.type === "a2ui") {
    const validated = validateA2UISurface(part.surfaceId, part.payload)
    return validated.ok
      ? { kind: "openOverlay", overlay: { kind: "a2ui", surface: validated.surface } }
      : { kind: "notice", message: t("viewA2uiFailed", { reason: validated.reason }) }
  }

  let body: string
  try {
    body = sanitizeTerminalText(JSON.stringify(part, null, 2))
  } catch {
    body = t("viewContentUnavailable")
  }
  return {
    kind: "openOverlay",
    overlay: {
      kind: "document",
      title: t("viewContentTitle", { target: partId }),
      body,
      format: "text",
    },
  }
}
