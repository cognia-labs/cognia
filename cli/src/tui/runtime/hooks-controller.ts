/**
 * The `/hooks` panel (ADR-0040, 2026-11-24 amendment, F36): exactly what this
 * CLI runs — every scope, plugin and built-in, read by the resolver execution
 * uses (`resolveCliHooks`) — one row per configured entry under its stable id
 * (F09), and what a hook on each event can change on the agent this CLI talks
 * to, read from the capability table (`protocol/agent-capabilities.json`).
 */
import os from "node:os"
import { hookEntryIds, type HookDiagnostic, type HookSource } from "@cognia/hooks-kernel"
import {
  hookEventEffect,
  type HookEffect,
  type HookEntryPointEffects,
} from "@cognia/agent-contracts/hook-effects"
import { BUILTIN_HOOKS } from "@/lib/ai/agent/execution/hooks/builtin-hooks"
import {
  externalHookEffects,
  runtimeHookEffects,
} from "@/lib/ai/agent/external/capability/capability-manifest"
import { getPresetConfig } from "@/lib/ai/agent/external/config/presets"
import { nodeSettingsFs, type FileReader, type SettingsFs } from "../../hooks/load-hooks"
import type { DirLister } from "../../hooks/plugin-hooks"
import { resolveCliHooks } from "../../hooks/resolve-hooks-config"
import { HOOK_EVENTS, type HookEvent, type HooksConfig } from "../../hooks/types"
import type { ResolvedConfig } from "../../config/schema"
import type { TuiAction } from "../state/types"
import { createCliTranslator, type CliLocale } from "../i18n"

export interface HookPanelRow {
  /** The entry's stable id (`hookEntryIds`), or `builtin:<id>` for a built-in's toggle. */
  id: string
  label: string
  event: string
  source: HookSource
  detail: string
  builtinId?: string
  enabled?: boolean
  /** The file or plugin the entry came from. */
  sourcePath?: string
}
export interface HooksDeps {
  dispatch: (action: TuiAction) => void
  home: string
  osHome?: string
  config?: ResolvedConfig
  readFile?: FileReader
  /** Where managed settings live; defaults to Claude Code's OS path, `null` reads none. */
  managedDir?: string | null
  /** Lists plugin directories; the resolver's own when omitted. Injected in tests. */
  readDir?: DirLister
  /** Whether the Host trusts a folder; the trust file when omitted. Injected in tests. */
  isTrustedFolder?: (home: string, cwd: string) => boolean
}

/** One merge diagnostic as the `{error}` slot of `data.invalid` shows it. */
function describeDiagnostic(diagnostic: HookDiagnostic): string {
  const at = diagnostic.event ? ` (${diagnostic.event})` : ""
  return `${diagnostic.code}${at}${diagnostic.detail ? `: ${diagnostic.detail}` : ""}`
}

export function buildHooksDocument(config: HooksConfig, locale?: CliLocale): string {
  const t = createCliTranslator(locale, "cliUiHooks")
  const lines: string[] = []
  for (const event of HOOK_EVENTS) {
    for (const group of config[event] ?? []) {
      lines.push(
        `## ${event}`,
        t("data.matcher", { value: group.matcher || "*" }),
        t("data.agents", { value: group.agents || "*" })
      )
      for (const handler of group.hooks) {
        // Do not expose authentication headers in the inventory.
        const { headers: _headers, ...visible } = handler as Record<string, unknown>
        lines.push("```json", JSON.stringify(visible, null, 2), "```", "")
      }
    }
  }
  return lines.join("\n") || t("data.empty")
}

/** Display order: the strongest effect first. */
const EFFECT_ORDER: readonly HookEffect[] = ["deny", "ask", "rewrite", "inject", "observe"]

/** Where this CLI's hooks take effect: its built-in runtime, or the external agent it drives. */
interface PanelEntryPoint {
  /** A runtime's label key, or the external agent's name. */
  label: string
  hooks: HookEntryPointEffects
}

const NO_SEAM: HookEntryPointEffects = { owner: "host", toolGate: "none", events: {} }

function panelEntryPoint(
  config: ResolvedConfig | undefined,
  t: ReturnType<typeof createCliTranslator>
): PanelEntryPoint {
  const backend = config?.agentBackend
  if (backend && backend !== "builtin") {
    let preset: ReturnType<typeof getPresetConfig> = null
    try {
      preset = getPresetConfig(backend)
    } catch {
      // A malformed id reads as an agent the table knows nothing of.
    }
    return {
      label: preset?.name ?? backend,
      hooks: preset ? externalHookEffects(preset.protocol, backend) : NO_SEAM,
    }
  }
  // The built-in backend runs the Claude Agent SDK for Anthropic and the AI
  // SDK runtime, which fires the events at its own seams, for the rest.
  const runtime =
    config?.provider && config.provider !== "anthropic" ? "ai-sdk" : "claude-agent-sdk"
  return { label: t(`data.runtimes.${runtime}`), hooks: runtimeHookEffects(runtime) ?? NO_SEAM }
}

/** What a hook on `event` can change on the entry point, and why not more. */
function reachText(
  event: string,
  entryPoint: PanelEntryPoint,
  t: ReturnType<typeof createCliTranslator>
): string {
  const cell = hookEventEffect(entryPoint.hooks, event)
  const effects = EFFECT_ORDER.filter((effect) => cell.effects.includes(effect))
  const line = t("data.reach", {
    agent: entryPoint.label,
    effects: effects.length
      ? effects.map((effect) => t(`data.effects.${effect}`)).join(", ")
      : t("data.effects.none"),
  })
  return cell.reasonKey ? `${line}\n${t(`data.reasons.${cell.reasonKey}`)}` : line
}

/** What one entry runs, for its row's label. */
function handlerSummary(handler: unknown): string {
  if (!handler || typeof handler !== "object") return "?"
  const record = handler as Record<string, unknown>
  const target = [record.command, record.url, record.pluginId, record.server].find(
    (value): value is string => typeof value === "string" && value.length > 0
  )
  const type = typeof record.type === "string" ? record.type : "?"
  return target ? `${type} ${target.length > 48 ? `${target.slice(0, 47)}…` : target}` : type
}

/** The merge's problems, one line per file or plugin. */
function diagnosticLines(
  diagnostics: readonly HookDiagnostic[],
  t: ReturnType<typeof createCliTranslator>
): string[] {
  const byOrigin = new Map<string, string[]>()
  for (const diagnostic of diagnostics) {
    if (diagnostic.severity === "info") continue
    const text =
      diagnostic.detail === "not-object" ? t("data.invalidObject") : describeDiagnostic(diagnostic)
    byOrigin.set(diagnostic.origin, [...(byOrigin.get(diagnostic.origin) ?? []), text])
  }
  return [...byOrigin].map(([origin, problems]) =>
    t("data.invalid", { path: origin, error: problems.join("; ") })
  )
}

export function readHooksPanel(deps: Omit<HooksDeps, "dispatch">): {
  rows: HookPanelRow[]
  diagnostics: string[]
} {
  const locale = deps.config?.locale
  const t = createCliTranslator(locale, "cliUiHooks")
  const settingsFs: SettingsFs = {
    ...nodeSettingsFs,
    ...(deps.readFile ? { readFile: deps.readFile } : {}),
  }
  // The resolver execution uses, so the panel lists exactly what runs: the
  // managed, user, project and local scopes, every enabled plugin, and the
  // built-ins the merge turned on (D05).
  const resolved = resolveCliHooks({
    home: deps.home,
    osHome: deps.osHome ?? os.homedir(),
    cwd: deps.config?.cwd,
    managedDir: deps.managedDir,
    settingsFs,
    builtinHooksDir: null,
    ...(deps.readDir ? { readDir: deps.readDir } : {}),
    ...(deps.isTrustedFolder ? { isTrustedFolder: deps.isTrustedFolder } : {}),
  })
  const entryPoint = panelEntryPoint(deps.config, t)
  const rows: HookPanelRow[] = []
  for (const event of HOOK_EVENTS) {
    const groups = resolved.hooks[event] ?? []
    const ids = hookEntryIds(event, groups)
    for (const [groupIndex, group] of groups.entries()) {
      for (const [handlerIndex, handler] of group.hooks.entries()) {
        const id = ids[groupIndex]?.[handlerIndex] ?? `${event}:${groupIndex}:${handlerIndex}`
        const origin = group.origin ?? ""
        rows.push({
          id,
          source: group.source ?? "user",
          ...(origin ? { sourcePath: origin } : {}),
          event,
          label: `${event} · ${group.matcher || "*"} · ${handlerSummary(handler)}`,
          detail: [
            `${t("data.source", { path: origin })}\n${t("data.entry", { id })}`,
            reachText(event, entryPoint, t),
            buildHooksDocument({ [event]: [{ ...group, hooks: [handler] }] }, locale),
          ].join("\n\n"),
        })
      }
    }
  }
  const enabledBuiltins = new Set(resolved.enabledBuiltins)
  const settingsText = createCliTranslator(locale, "cliUiSettings")
  for (const builtin of BUILTIN_HOOKS) {
    rows.push({
      id: `builtin:${builtin.id}`,
      label: builtin.id,
      event: builtin.event,
      source: "builtin",
      builtinId: builtin.id,
      enabled: enabledBuiltins.has(builtin.id),
      detail: `${settingsText(`rows.hook:${builtin.id}.description`)}\n\n${t("data.event", { event: builtin.event })}\n${t("data.matcher", { value: builtin.matcher || "*" })}\n${t("data.script", { path: builtin.script })}\n\n${reachText(builtin.event, entryPoint, t)}\n\n${t("data.toggleHelp")}`,
    })
  }
  return {
    rows,
    diagnostics: [
      t("data.inventory", { agent: entryPoint.label }),
      ...diagnosticLines(resolved.diagnostics, t),
    ],
  }
}

export function hooksList(deps: HooksDeps): void {
  deps.dispatch({ type: "OVERLAY_OPEN", overlay: { kind: "hooks", ...readHooksPanel(deps) } })
}
export type { HookEvent }
