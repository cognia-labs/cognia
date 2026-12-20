/**
 * The slash-command registry for the interactive TUI — a single source of truth
 * for the `/` palette, `/help`, and the dispatcher.
 *
 * Map-based (insertion-ordered) so commands can be contributed from feature
 * modules (`cognia-commands.ts`, `mcp-commands.ts`, …) without editing a central
 * switch. Core commands seed at module load; features call `registerCommands`
 * from the `commands/index.ts` barrel the App imports once.
 *
 * Each command's handler is a PURE function of a read-only {@link CommandContext}
 * returning a {@link CommandEffect}; the App interprets the effect. See
 * `dispatch.ts`.
 */
import { createCliTranslator } from "../i18n"
import { ATTACHMENT_COMMANDS } from "../input/image-attachments"
import { PERMISSION_MODES, resolveNotices } from "../../config/schema"
import { deriveEffortSliderState } from "../../config/thinking"
import {
  isBuiltinBackend,
  supportsFeature,
  unsupportedFeatureMessage,
} from "../runtime/backend-capabilities"
import {
  lastCodeBlock,
  lastToolResultText,
  lastUserText,
  nthAssistantText,
} from "../state/selectors"
import { aboutLine, buildToolCatalogEntries } from "./builtins"
import { buildCommandHelpDocument } from "./command-help"
import { resolveSettingsEntryTarget, settingsSections } from "../runtime/settings-sections"
import { collectProviderOptions } from "./provider-options"
import { rt } from "./runtime-handler"
import { statusbarCommand } from "./statusbar-command"
import { mascotCommand } from "./mascot-command"
import { themeCommand } from "./theme-command"
import { outputStyleCommand } from "./output-style-command"
import { agentModeCommand } from "./agent-mode-command"
import { backendCommand } from "./backend-command"
import { layoutCommand } from "./layout-command"
import { mouseCommand } from "./mouse-command"
import { selectCommand } from "./select-command"
import { editorCommands } from "./editor-command"
import type { CommandDescriptor, CommandEffect } from "./types"
import { cellToTerminalBlock, VERBATIM_RENDER_PREFS } from "../render/cell-terminal-block"

/** Settings fields edited via the panel's single-field form (`/settings <field> <value>`). */
export const SETTINGS_FORM_FIELDS = [
  "systemPrompt",
  "skillDirs",
  "allowedTools",
  "disabledTools",
  "gitProtectedBranches",
  "gitBaseBranch",
] as const

// ── Core command catalog ──────────────────────────────────────────────────────
// Order is meaningful: it drives the palette + `/help` listing and keeps the
// `mo` prefix-match stable (`model` before `mode`).

export const CORE_COMMANDS: CommandDescriptor[] = [
  {
    name: "settings",
    aliases: ["config"],
    description: "open the unified settings panel",
    category: "config",
    argumentHint: "[section | search]",
    handler: (ctx) => {
      // `/settings <field> <value>` applies a file-only field from the panel's
      // single-field form; `/settings <section|query>` jumps or filters.
      const args = ctx.args.trim()
      if (args) {
        const [field] = args.split(/\s+/, 1)
        if ((SETTINGS_FORM_FIELDS as readonly string[]).includes(field)) {
          return { kind: "settingsSet", field, value: args.slice(field.length).trimStart() }
        }
      }
      const sections = settingsSections(ctx.config, ctx.state.backendCapabilities)
      const target = resolveSettingsEntryTarget(sections, args)
      return {
        kind: "openOverlay",
        overlay: {
          kind: "settings",
          // Capabilities come from state so rows that cannot reach the hosting
          // agent are marked unavailable with a reason rather than presented live.
          sections,
          section: target.section,
          index: 0,
          ...(target.query ? { query: target.query } : {}),
        },
      }
    },
  },
  {
    name: "provider",
    description: "switch the AI provider",
    category: "config",
    handler: (ctx) => ({
      kind: "openOverlay",
      overlay: { kind: "provider", options: collectProviderOptions(ctx.config), index: 0 },
    }),
    // The operation plane (ADR-0163): the same modules `cognia-agent provider`
    // runs, so the panel and the terminal cannot answer differently.
    subcommands: [
      {
        name: "usage",
        description: "local spend per provider and model: usage [provider]",
        handler: rt("provider", "usage"),
      },
      {
        name: "inspect",
        description: "one provider's models and operation profile: inspect [provider]",
        handler: rt("provider", "inspect"),
      },
      {
        name: "capabilities",
        description: "operation profile per configured provider: capabilities [provider]",
        handler: rt("provider", "capabilities"),
      },
      {
        name: "probe",
        description: "one real request per provider (billable): probe [model]",
        handler: rt("provider", "probe"),
      },
    ],
  },
  {
    name: "model",
    description: "switch the model",
    category: "config",
    // Which models exist depends on WHO is answering, and an external agent has
    // to be asked over the wire — neither fits a pure handler, so the App owns
    // opening this (it also owns the "nothing configured" guidance, which would
    // otherwise be duplicated here and drift).
    handler: () => ({ kind: "modelPicker" }),
  },
  {
    name: "mode",
    description: "switch the permission mode",
    argumentHint: `[${PERMISSION_MODES.join(" | ")}]`,
    category: "config",
    // Bare → the picker. Named → apply directly, which is also how the
    // danger-tier acknowledgement re-enters the switch (`--force`).
    handler: (ctx) => {
      const [name, ...rest] = ctx.args.trim().split(/\s+/).filter(Boolean)
      if (!name) {
        return {
          kind: "openOverlay",
          overlay: { kind: "mode", options: [...PERMISSION_MODES], index: 0 },
        }
      }
      const mode = PERMISSION_MODES.find((m) => m.toLowerCase() === name.toLowerCase())
      if (!mode) {
        return {
          kind: "notice",
          message: `Unknown permission mode "${name}" — pick one of: ${PERMISSION_MODES.join(", ")}.`,
        }
      }
      return {
        kind: "permissionMode",
        mode,
        ...(rest.includes("--force") ? { force: true } : {}),
        ...(rest.includes("--remember") ? { remember: true } : {}),
      }
    },
  },
  {
    name: "think",
    aliases: ["thinking", "effort"],
    description: "set the reasoning effort (thinking level)",
    category: "config",
    handler: (ctx) => {
      // Reasoning effort reaches an external agent only through the Codex
      // metadata channel. On a backend without it the slider used to open and
      // change a value that was never forwarded — a setting that silently does
      // nothing is worse than one that explains why it cannot.
      const caps = ctx.state.backendCapabilities
      if (!supportsFeature(caps, "thinking")) {
        return { kind: "notice", message: unsupportedFeatureMessage(caps, "thinking") }
      }
      // An external agent's ladder lives in its live session — Devin derives it
      // from the model's own effort variants, so `swe-2-*` offers three rungs
      // where the built-in ladder has six. The App must ask the session before
      // the slider can be seeded, the same reason `/model` is an effect.
      if (caps && !caps.builtin) return { kind: "effortPicker" }
      return {
        kind: "openOverlay",
        // Seed the slider from the persisted level so it opens on the current pick.
        overlay: { kind: "effortSlider", ...deriveEffortSliderState(ctx.config.thinkingLevel) },
      }
    },
  },
  {
    name: "sessions",
    description: "browse and resume past sessions",
    category: "session",
    handler: () => ({ kind: "openSessions" }),
  },
  {
    name: "usage",
    aliases: ["cost"],
    description: "show token and cost usage",
    category: "config",
    handler: () => ({ kind: "openOverlay", overlay: { kind: "usage" } }),
  },
  statusbarCommand,
  mascotCommand,
  themeCommand,
  outputStyleCommand,
  agentModeCommand,
  backendCommand,
  layoutCommand,
  {
    name: "sidebar",
    description: "toggle or focus the session sidebar",
    category: "config",
    argumentHint: "[on | off | toggle | focus]",
    handler: ({ args }) => {
      const action = args.trim().toLowerCase() || "toggle"
      return action === "on" || action === "off" || action === "toggle" || action === "focus"
        ? { kind: "sidebar", action }
        : { kind: "notice", message: "/sidebar [on | off | toggle | focus]" }
    },
  },
  mouseCommand,
  selectCommand,
  ...editorCommands,
  {
    name: "retry",
    aliases: ["resend"],
    description: "re-send the last message",
    category: "chat",
    handler: (ctx) => {
      const prev = lastUserText(ctx.state)
      return prev
        ? { kind: "send", prompt: prev }
        : { kind: "notice", message: "Nothing to re-send yet." }
    },
  },
  {
    name: "transcript",
    aliases: ["history"],
    description: "open the complete searchable transcript pager",
    category: "chat",
    handler: (ctx) => ({
      kind: "openOverlay",
      overlay: {
        kind: "document",
        title: "Transcript",
        body: ctx.state.cells
          .map(
            (cell) =>
              cellToTerminalBlock(cell, {
                width: 160,
                verbose: true,
                locale: ctx.config.locale,
                // Verbatim: the pager is read and copied as source, so it must
                // not inherit the transcript's line cap or its number gutter.
                prefs: VERBATIM_RENDER_PREFS,
              }).plainText
          )
          .join("\n"),
        format: "text",
      },
    }),
  },
  {
    name: "copy",
    description: "copy a reply, code block, tool result, or your last message",
    category: "chat",
    argumentHint: "[n|code|tool|user]",
    handler: (ctx) => {
      const notices = resolveNotices(ctx.config.notices)
      const arg = ctx.args.trim().toLowerCase()
      if (arg === "code") {
        const code = lastCodeBlock(ctx.state)
        return code
          ? { kind: "copy", text: code }
          : { kind: "notice", message: notices.noCodeBlockToCopy }
      }
      if (arg === "tool") {
        const out = lastToolResultText(ctx.state)
        return out
          ? { kind: "copy", text: out }
          : { kind: "notice", message: notices.noToolResultToCopy }
      }
      if (arg === "user") {
        const mine = lastUserText(ctx.state)
        return mine
          ? { kind: "copy", text: mine }
          : { kind: "notice", message: notices.noUserMessageToCopy }
      }
      const n = arg ? Number(arg) : 1
      if (!Number.isInteger(n) || n < 1) {
        return {
          kind: "notice",
          message: "Usage: /copy [n|code|tool|user] — n is a positive reply index (1 = latest).",
        }
      }
      const reply = nthAssistantText(ctx.state, n)
      return reply
        ? { kind: "copy", text: reply }
        : { kind: "notice", message: n === 1 ? notices.noReplyToCopy : `No reply #${n} to copy.` }
    },
  },
  {
    name: ATTACHMENT_COMMANDS[0],
    aliases: [...ATTACHMENT_COMMANDS.slice(1)],
    description: "manage pasted image attachments",
    category: "chat",
    // The overlay carries no rows — AttachmentsPanel derives them live from
    // `state.input` so removals and new pastes re-render the open panel.
    handler: () => ({ kind: "openOverlay", overlay: { kind: "attachments" } }),
  },
  {
    name: "queue",
    description: "view, edit or delete messages queued for the next turn",
    category: "chat",
    // Rows are read live from `state.steerQueue`, and every edit goes through
    // `useSteerQueue` (which owns the queue), so the panel needs no payload.
    handler: () => ({ kind: "openOverlay", overlay: { kind: "queuedMessages" } }),
  },
  {
    name: "extensions",
    description: "browse companion tools, skills, plugins and MCP presets",
    category: "system",
    argumentHint: "[tools [id] | skills | plugins | mcp]",
    handler: ({ args, config }) => {
      const [section, id, ...rest] = args.trim().split(/\s+/)
      if (!section) return { kind: "openOverlay", overlay: { kind: "extensions", index: 0 } }
      if (section === "tools" && !rest.length)
        return { kind: "openOverlay", overlay: { kind: "companionTools", initialTool: id } }
      if (!id && section === "skills")
        return { kind: "openOverlay", overlay: { kind: "skillMarketplace" } }
      if (!id && section === "plugins")
        return { kind: "runtime", runtime: { feature: "plugin", action: "marketplace" } }
      if (!id && section === "mcp")
        return { kind: "runtime", runtime: { feature: "mcp", action: "presets" } }
      return {
        kind: "notice",
        message: createCliTranslator(config.locale, "cliUiExtensions")("usage"),
      }
    },
  },
  {
    name: "preview",
    description: "review and open a local file or URL in a companion pane",
    category: "system",
    argumentHint: "[--agent] <path | url>",
    handler: ({ args, config, state }) => {
      const t = createCliTranslator(config.locale, "cliUiExtensions")
      const agentPreview = /^--agent(?:\s|$)/.test(args.trim())
      const target = agentPreview ? args.trim().slice(7).trim() : args.trim()
      if (
        state.attached ||
        process.env.COGNIA_DISABLE_PREVIEW === "1" ||
        (agentPreview &&
          (!target ||
            process.env.COGNIA_DISABLE_PREVIEW_AGENT === "1" ||
            config.permissionMode === "plan" ||
            config.permissionMode === "dontAsk" ||
            (config.sandbox?.enabled && config.sandbox.tier && config.sandbox.tier !== "os") ||
            (!isBuiltinBackend(config.agentBackend) &&
              (!state.backendCapabilities ||
                state.backendCapabilities.backend !== config.agentBackend ||
                (!state.backendCapabilities.features.plugins?.supported &&
                  !state.backendCapabilities.canStartToolHost)))))
      )
        return { kind: "notice", message: t("agentUnavailable") }
      if (!target)
        return {
          kind: "openForm",
          form: {
            title: t("preview"),
            commandName: "preview",
            specs: [
              {
                name: "path",
                label: t("target"),
                type: "string",
                style: "positional",
                required: true,
              },
            ],
          },
        }
      return {
        kind: "openOverlay",
        overlay: {
          kind: "companionTools",
          initialTool: "terminal-browser",
          previewTarget: target,
          agentPreview,
        },
      }
    },
  },
  {
    name: "tools",
    description: "browse the built-in tool catalog",
    category: "system",
    handler: (ctx) => ({
      kind: "openOverlay",
      overlay: {
        kind: "toolBrowser",
        entries: buildToolCatalogEntries(ctx.config.builtinTools, ctx.config.locale),
      },
    }),
  },
  {
    name: "cwd",
    aliases: ["cd"],
    description: "browse or change the working directory",
    category: "system",
    handler: (ctx) => {
      const dir = ctx.args.trim()
      return dir
        ? { kind: "changeCwd", dir }
        : { kind: "openOverlay", overlay: { kind: "workspaceFolder", mode: "cwd" } }
    },
  },
  {
    name: "about",
    aliases: ["version"],
    description: "show version and provider info",
    category: "system",
    handler: (ctx) => ({
      kind: "notice",
      message: aboutLine(ctx.config, ctx.version, ctx.state.backendCapabilities?.presetId),
    }),
  },
  {
    name: "handoff",
    description: "push this session to the desktop app",
    category: "session",
    handler: () => ({ kind: "handoff" }),
  },
  {
    name: "attach",
    description: "attach this TUI to a Host-authoritative target/session",
    category: "session",
    argumentHint: "--target <id> [--session <id>] [--account <id>]",
    handler: (ctx) => {
      const tokens = ctx.args.trim().split(/\s+/).filter(Boolean)
      const valueAfter = (flag: string): string | undefined => {
        const index = tokens.indexOf(flag)
        if (index < 0) return undefined
        const next = tokens[index + 1]
        // Reject another `--flag` consumed as a missing value (P41).
        return next && !next.startsWith("--") ? next : undefined
      }
      const hasTargetFlag = tokens.includes("--target")
      const targetId = hasTargetFlag
        ? valueAfter("--target")
        : !tokens[0]?.startsWith("--")
          ? tokens[0]
          : undefined
      if (!targetId) {
        return { kind: "notice", message: "Usage: /attach --target <id> [--session <id>]" }
      }
      const sessionId = valueAfter("--session")
      const accountId = valueAfter("--account")
      return {
        kind: "attachHost",
        targetId,
        ...(sessionId ? { sessionId } : {}),
        ...(accountId ? { accountId } : {}),
      }
    },
  },
  {
    name: "detach",
    description: "detach from the Host and keep standalone JSONL unchanged",
    category: "session",
    handler: () => ({ kind: "detachHost" }),
  },
  {
    name: "sync",
    description: "inspect attached HostState synchronization",
    category: "session",
    subcommands: [
      {
        name: "status",
        description: "show Host generation, sequence, and recovery queues",
        handler: () => ({ kind: "hostSyncStatus" }),
      },
    ],
  },
  {
    name: "clear",
    aliases: ["new"],
    description: "start a fresh session",
    category: "session",
    // Not actually destructive: the transcript is appended per turn to
    // ~/.cognia/sessions/<id>.jsonl, so the cleared session stays listed in
    // /sessions and resumable via /resume. Matches Claude Code / Codex /
    // Gemini `/clear` — reset immediately, no confirmation gate.
    handler: () => ({ kind: "clear" }),
  },
  {
    name: "help",
    description: "show the command list, or detail on one command (/help <command>)",
    category: "system",
    argumentHint: "[command]",
    // Bare `/help` opens the category-grouped overlay; `/help <command>` opens a
    // focused detail document (description · aliases · usage · args · subcommands)
    // so the user can drill into one command without scanning the whole list.
    handler: (ctx) => {
      const name = ctx.args.trim().replace(/^\//, "").split(/\s+/)[0]
      if (!name) return { kind: "openOverlay", overlay: { kind: "help" } }
      const target = getCommand(name)
      if (!target) {
        return {
          kind: "notice",
          message: createCliTranslator(ctx.config.locale, "cliUiCommands")("unknownCommand", {
            command: name,
          }),
        }
      }
      const doc = buildCommandHelpDocument(target, ctx.config.locale)
      return {
        kind: "openOverlay",
        overlay: { kind: "document", title: doc.title, body: doc.body, format: "markdown" },
      }
    },
  },
  {
    name: "exit",
    aliases: ["quit"],
    description: "quit",
    category: "system",
    handler: () => ({ kind: "exit" }),
  },
]

// ── Registry ───────────────────────────────────────────────────────────────────

const registry = new Map<string, CommandDescriptor>()
const aliasIndex = new Map<string, string>()

function indexAlias(desc: CommandDescriptor): void {
  for (const alias of desc.aliases ?? [])
    aliasIndex.set(alias.toLowerCase(), desc.name.toLowerCase())
}

/** Register one command. Throws on a name/alias collision so mistakes surface. */
export function registerCommand(desc: CommandDescriptor): void {
  const name = desc.name.toLowerCase()
  if (registry.has(name) || aliasIndex.has(name)) {
    throw new Error(`duplicate slash command: ${desc.name}`)
  }
  for (const alias of desc.aliases ?? []) {
    const a = alias.toLowerCase()
    if (registry.has(a) || aliasIndex.has(a)) {
      throw new Error(`alias "${alias}" of /${desc.name} collides with an existing command`)
    }
  }
  registry.set(name, desc)
  indexAlias(desc)
  visibleCommandsCache = null
}

/** Register many commands in order. */
export function registerCommands(descs: CommandDescriptor[]): void {
  for (const d of descs) registerCommand(d)
}

/**
 * The active project's own commands (`.claude/commands` prompt templates). A
 * separate layer, replaced whole when the active pane's project changes, so
 * two projects' commands of one name never mix. Built-in names win.
 */
let projectCommands = new Map<string, CommandDescriptor>()

/**
 * Make `descs` the project commands lookups see, dropping any whose name a
 * built-in already owns. Returns the ones that took effect.
 */
export function setProjectCommands(descs: readonly CommandDescriptor[]): CommandDescriptor[] {
  const next = new Map<string, CommandDescriptor>()
  for (const desc of descs) {
    const name = desc.name.toLowerCase()
    if (next.has(name)) continue
    if (registry.has(name) || aliasIndex.has(name)) {
      // Disambiguate custom commands that collide with built-in names (e.g.
      // `review.md` → `/project:review` or `/user:review`, P43) instead of
      // silently dropping them.
      const scope =
        ((desc as unknown as Record<string, unknown>).__scope as string | undefined) === "user"
          ? "user"
          : "project"
      const namespaced = `${scope}:${name}`
      if (!registry.has(namespaced) && !aliasIndex.has(namespaced) && !next.has(namespaced)) {
        next.set(namespaced, { ...desc, name: namespaced })
      }
      continue
    }
    next.set(name, desc)
  }
  projectCommands = next
  visibleCommandsCache = null
  return [...next.values()]
}

let visibleCommandsCache: CommandDescriptor[] | null = null

/** All registered commands, in registration order, then the project's own. */
export function listCommands(): CommandDescriptor[] {
  return [...registry.values(), ...projectCommands.values()]
}

/** Registered commands the palette + `/help` should show (drops `hidden`). */
export function listVisibleCommands(): CommandDescriptor[] {
  if (!visibleCommandsCache) {
    visibleCommandsCache = listCommands().filter((c) => !c.hidden)
  }
  return [...visibleCommandsCache]
}

/** Resolve a typed command name or alias to its descriptor. */
export function getCommand(name: string): CommandDescriptor | undefined {
  const lower = name.toLowerCase()
  const direct = registry.get(lower)
  if (direct) return direct
  const aliased = aliasIndex.get(lower)
  return aliased ? registry.get(aliased) : projectCommands.get(lower)
}

function seedCore(): void {
  registry.clear()
  aliasIndex.clear()
  projectCommands = new Map()
  visibleCommandsCache = null
  for (const c of CORE_COMMANDS) registerCommand(c)
}

/** Test-only: wipe the registry back to the core catalog. */
export function __resetForTesting(): void {
  seedCore()
}

seedCore()

// Re-export so a CommandEffect consumer needn't reach into `./types`.
export type { CommandEffect }
