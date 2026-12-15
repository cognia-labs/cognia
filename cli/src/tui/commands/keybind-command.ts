/**
 * `/keybind` — view and rebind the customizable keyboard chords.
 *
 *   /keybind                      open the action picker (reuses the select overlay)
 *   /keybind <action>             show the action's current binding + how to change it
 *   /keybind <action> <spec>      rebind it (e.g. `/keybind inspect ctrl+n`)
 *   /keybind <action> default     reset it to the built-in default
 *
 * Pure handler: returns a `keybind` effect the App persists via `setKeybindings`
 * and live-merges. The picker re-dispatches `/keybind <action>` through the
 * generic select overlay — no bespoke wiring (mirrors `/theme`). The settings
 * panel's rebind form and its reset key route through this handler too, so a
 * rebind and a reset are both checked by {@link findKeybindingConflict}, the
 * same rule {@link resolveKeybindings} applies to the table the keys dispatch from.
 */
import {
  DEFAULT_KEYBINDINGS,
  KEYBINDABLE_ACTIONS,
  KEYBINDING_LABELS,
  findKeybindingConflict,
  legacyAliasedStep,
  formatKeySpec,
  parseKeySequence,
  resolveKeybindings,
  type KeybindableAction,
  type KeybindingConflict,
} from "../input/keybindings"
import { createCliTranslator } from "../i18n"
import type { CommandContext, CommandDescriptor, CommandEffect } from "./types"

type Translate = ReturnType<typeof createCliTranslator>

function isAction(x: string): x is KeybindableAction {
  return (KEYBINDABLE_ACTIONS as readonly string[]).includes(x)
}

/** One sentence naming why the binding cannot be reached. */
function describeConflict(conflict: KeybindingConflict, t: Translate): string {
  if (conflict.kind === "reserved") return t("keybind.reserved", { key: conflict.key })
  const names = conflict.actions.map((a) => KEYBINDING_LABELS[a]).join(t("keybind.listSeparator"))
  if (conflict.kind === "duplicate") return t("keybind.duplicate", { key: conflict.key, names })
  if (conflict.kind === "shadowed") {
    return t("keybind.shadowed", { key: conflict.key, names, sequence: conflict.sequence })
  }
  return t("keybind.shadows", { key: conflict.key, names })
}

/** The saved override for `action` when the live table ignores it, with why. */
function ignoredOverride(
  ctx: CommandContext,
  action: KeybindableAction,
  bindings: Record<KeybindableAction, string>,
  t: Translate
): string | undefined {
  const saved = ctx.config.keybindings?.[action]
  if (typeof saved !== "string" || !parseKeySequence(saved)) return undefined
  if (formatKeySpec(saved) === formatKeySpec(bindings[action])) return undefined
  const conflict = findKeybindingConflict(bindings, action, saved)
  const key = formatKeySpec(saved)
  return conflict
    ? t("keybind.savedIgnored", { key, reason: describeConflict(conflict, t) })
    : t("keybind.savedIgnoredOther", { key })
}

export function keybindHandler(ctx: CommandContext): CommandEffect {
  const t = createCliTranslator(ctx.config.locale, "cliUiCommands")
  const bindings = resolveKeybindings(ctx.config.keybindings)
  const args = ctx.args.trim()
  if (!args) {
    return {
      kind: "openOverlay",
      overlay: {
        kind: "select",
        title: t("keybind.pickerTitle"),
        items: KEYBINDABLE_ACTIONS.map((a) => ({
          id: a,
          label: KEYBINDING_LABELS[a],
          hint: formatKeySpec(bindings[a]),
        })),
        index: 0,
        onSelectCommand: "keybind",
      },
    }
  }

  const [action, ...rest] = args.split(/\s+/)
  if (!isAction(action)) {
    return {
      kind: "notice",
      message: t("keybind.unknownAction", { action, actions: KEYBINDABLE_ACTIONS.join(", ") }),
    }
  }
  const spec = rest.join(" ").trim()
  if (!spec) {
    const current = t("keybind.current", {
      label: KEYBINDING_LABELS[action],
      key: formatKeySpec(bindings[action]),
      action,
    })
    const ignored = ignoredOverride(ctx, action, bindings, t)
    return { kind: "notice", message: ignored ? `${current}\n${ignored}` : current }
  }
  if (spec.toLowerCase() === "default" || spec.toLowerCase() === "reset") {
    // Restoring the default is a rebind like any other: another action may have
    // taken that key (or its first step) since, and a duplicate default would
    // leave one of the two unreachable.
    const conflict = findKeybindingConflict(bindings, action, DEFAULT_KEYBINDINGS[action])
    if (conflict) {
      return {
        kind: "notice",
        message: t("keybind.resetBlocked", {
          label: KEYBINDING_LABELS[action],
          key: formatKeySpec(DEFAULT_KEYBINDINGS[action]),
          reason: describeConflict(conflict, t),
          action: conflict.kind === "reserved" ? action : conflict.actions[0],
        }),
      }
    }
    // Empty spec = reset to the built-in default.
    return { kind: "keybind", action, spec: "" }
  }
  if (!parseKeySequence(spec)) {
    return { kind: "notice", message: t("keybind.invalid", { spec }) }
  }
  // Refuse a binding that could never fire or that would hide another action:
  // the runtime table drops such an override anyway, so saving it would only
  // pretend to work.
  const conflict = findKeybindingConflict(bindings, action, spec)
  if (conflict) {
    const next =
      conflict.kind === "reserved"
        ? t("keybind.pickAnother")
        : t("keybind.pickAnotherOrChange", { action: conflict.actions[0] })
    return {
      kind: "notice",
      message: t("keybind.refused", { reason: describeConflict(conflict, t), next }),
    }
  }
  const legacy = legacyAliasedStep(spec)
  return {
    kind: "keybind",
    action,
    spec,
    ...(legacy
      ? {
          warning: t("keybind.legacyAlias", {
            key: legacy.key,
            sentAs: t(`keybind.sentAs.${legacy.sentAs}`),
          }),
        }
      : {}),
  }
}

export const KEYBIND_COMMANDS: CommandDescriptor[] = [
  {
    name: "keybind",
    aliases: ["keybinding", "keys"],
    description: "view and customize keyboard shortcuts",
    category: "config",
    argumentHint: "[<action> [<key> | default]]",
    handler: keybindHandler,
  },
]
