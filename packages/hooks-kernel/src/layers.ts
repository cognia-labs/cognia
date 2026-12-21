/**
 * Multi-scope hook layer merging, validation, and diagnostics.
 *
 * Combines hook entries across managed, user, project, local, plugin, and
 * built-in scopes in precedence order without allowing invalid entries in one
 * scope to break other scopes.
 */

import { canonicalJson } from "./entry-audit"
import { KNOWN_HOOK_EVENTS } from "./events"
import { hookUrlRefusal, narrowAllowedHttpHookUrls } from "./http-url"
import {
  asRecord,
  type HandlerPolicy,
  type HookGroup,
  type HookHandler,
  type HookSource,
  type HooksConfig,
} from "./types"

/** A file-backed or plugin scope the runner read (built-ins come from the registry). */
export type HookLayerSource = Exclude<HookSource, "builtin">

/** Precedence order in which non-builtin hook layers are merged per event. */
export const HOOK_LAYER_ORDER: readonly HookLayerSource[] = [
  "managed",
  "user",
  "project",
  "local",
  "plugin",
]

/** Why a scope could not be used at all. */
export type HookLayerFailure = "denied" | "unreadable" | "invalid-json" | "not-object"

/** Parsed settings layer and read metadata for a single hook configuration scope. */
export interface HookLayer {
  source: HookLayerSource
  /** The file path, or the plugin id, for diagnostics. */
  origin: string
  /** The parsed settings object, when the scope could be read. */
  settings?: unknown
  failure?: { kind: HookLayerFailure; detail?: string }
  /**
   * A managed file (or its directory) the current user can write. Such a
   * file gets user authority only: anyone who can edit it could otherwise
   * declare their own entries managed.
   */
  writableByCurrentUser?: boolean
}

/** Machine-readable diagnostic code emitted when validating or merging hook layers. */
export type HookDiagnosticCode =
  | "managed-unusable"
  | "managed-writable"
  | "source-denied"
  | "source-unusable"
  | "invalid-hooks"
  | "unknown-event"
  | "invalid-event"
  | "invalid-group"
  | "invalid-handler"
  | "unknown-handler-type"
  | "policy-class-ignored"
  | "fail-closed-ignored"
  | "invalid-setting"
  | "disable-all-ignored"
  | "managed-only-ignored"
  | "managed-only-skipped"
  | "builtin-unavailable"
  | "builtin-disable-ignored"
  | "unknown-builtin"
  | "duplicate"

/** Structured validation or merge diagnostic emitted for a hook layer or entry. */
export interface HookDiagnostic {
  code: HookDiagnosticCode
  severity: "error" | "warning" | "info"
  source: HookSource
  origin: string
  event?: string
  detail?: string
}

/** A built-in entry as the merge needs it: its id and default. */
export interface BuiltinEntry {
  id: string
  defaultEnabled: boolean
}

/** Merged effective hooks configuration along with collected layer diagnostics. */
export interface EffectiveHooks {
  /** Every group carries its `source` and `origin`, set here, never read from a file. */
  hooks: HooksConfig
  /** The built-in entries that should run, in registry order. */
  enabledBuiltins: string[]
  /**
   * Set when a managed scope could not be read: every event that can block
   * then blocks with this reason, as Claude Code refuses to start.
   */
  managedFailure?: string
  /**
   * Merged `allowedHttpHookUrls` allowlist from `managed`/`user` settings,
   * when configured (`user` may only narrow `managed`; an entry survives when
   * the other scope's patterns cover it). Absent means no URL allowlist was
   * declared (the destination guard still applies: public HTTPS, or this
   * machine over http or https).
   */
  allowedHttpHookUrls?: string[]
  diagnostics: HookDiagnostic[]
}

/** The handler kind a managed failure becomes on every blocking event. */
export const MANAGED_FAILURE_HANDLER = "managed-failure"

/** Events a managed failure blocks: the ones whose block denies an action. */
export const MANAGED_FAILURE_EVENTS: readonly string[] = ["UserPromptSubmit", "PreToolUse"]

/** Settings-file scopes, whose identical handlers run once (Claude Code). */
const DEDUPED_SOURCES: ReadonlySet<HookSource> = new Set(["managed", "user", "project", "local"])

const KNOWN_EVENTS: ReadonlySet<string> = new Set(KNOWN_HOOK_EVENTS)

/** Required string fields per known handler kind. */
const REQUIRED_FIELDS: Readonly<Record<string, readonly string[]>> = {
  command: ["command"],
  http: ["url"],
  webhook: ["url"],
  plugin: ["pluginId", "hookId"],
  prompt: ["prompt"],
  agent: ["prompt"],
  mcp_tool: ["server", "tool"],
}

/**
 * The failure policy of one entry, decided by where it came from: a
 * managed or built-in entry fails closed; a user entry fails closed only when
 * it asks to (`failClosed: true`); any other source never does. A file cannot
 * raise its own authority — `source` is set by the merge, and `policyClass`
 * is no longer read.
 */
export function policyForEntry(
  source: HookSource | undefined,
  handler: HookHandler | null | undefined
): HandlerPolicy {
  if (source === "managed" || source === "builtin") {
    return { policyClass: "managed", failClosed: false }
  }
  return {
    policyClass: "user",
    failClosed:
      source === "user" && (handler?.failClosed === true || handler?.onFailure === "block"),
  }
}

interface Effective {
  source: HookLayerSource
  origin: string
  settings: Record<string, unknown>
}

function cleanHandler(
  raw: unknown,
  layer: Effective,
  event: string,
  diagnostics: HookDiagnostic[],
  allowedEnvCeiling?: readonly string[]
): HookHandler | null {
  const at = { source: layer.source, origin: layer.origin, event }
  const record = asRecord(raw)
  if (!record || Array.isArray(raw) || typeof record.type !== "string" || record.type === "") {
    diagnostics.push({
      code: "invalid-handler",
      severity: "warning",
      ...at,
      detail: "not a handler object with a type",
    })
    return null
  }
  const required = REQUIRED_FIELDS[record.type]
  if (required) {
    const missing = required.filter(
      (field) => typeof record[field] !== "string" || record[field] === ""
    )
    if (missing.length > 0) {
      diagnostics.push({
        code: "invalid-handler",
        severity: "warning",
        ...at,
        detail: `${record.type} handler lacks ${missing.join(", ")}`,
      })
      return null
    }
  } else {
    diagnostics.push({ code: "unknown-handler-type", severity: "info", ...at, detail: record.type })
  }
  const { policyClass, failClosed, onFailure, ...rest } = record
  if (policyClass !== undefined) {
    diagnostics.push({ code: "policy-class-ignored", severity: "warning", ...at })
  }
  const handler: HookHandler = { ...rest, type: record.type }
  if (failClosed !== undefined) {
    if (typeof failClosed !== "boolean") {
      diagnostics.push({
        code: "invalid-setting",
        severity: "warning",
        ...at,
        detail: "failClosed must be a boolean",
      })
    } else if (layer.source !== "user") {
      if (failClosed) diagnostics.push({ code: "fail-closed-ignored", severity: "warning", ...at })
    } else if (failClosed) {
      handler.failClosed = true
    }
  }
  if (onFailure !== undefined) {
    if (onFailure !== "continue" && onFailure !== "block") {
      diagnostics.push({
        code: "invalid-setting",
        severity: "warning",
        ...at,
        detail: 'onFailure must be "continue" or "block"',
      })
    } else if (onFailure === "block") {
      if (layer.source === "user") {
        handler.onFailure = "block"
      } else if (layer.source !== "managed") {
        diagnostics.push({ code: "fail-closed-ignored", severity: "warning", ...at })
      }
    } else {
      handler.onFailure = "continue"
    }
  }
  // Security boundary for `allowedEnvVars`: project, local, and plugin hooks
  // cannot self-grant access to arbitrary host environment secrets (such as
  // ANTHROPIC_API_KEY). They may only read env vars explicitly granted by
  // managed/user `httpHookAllowedEnvVars`. Managed/user hooks honour their own
  // `allowedEnvVars`, narrowed by `httpHookAllowedEnvVars` when configured.
  if (handler.type === "http" || handler.type === "webhook") {
    // The runner refuses these URLs on every call; say so when the
    // configuration loads instead of only in the per-run failure.
    const refusal = hookUrlRefusal(record.url as string)
    if (refusal) {
      diagnostics.push({ code: "invalid-handler", severity: "warning", ...at, detail: refusal })
    }
    const rawVars = (handler as Record<string, unknown>).allowedEnvVars
    if (rawVars !== undefined) {
      if (!Array.isArray(rawVars) || !rawVars.every((v) => typeof v === "string")) {
        diagnostics.push({
          code: "invalid-setting",
          severity: "warning",
          ...at,
          detail: "allowedEnvVars must be an array of strings",
        })
        delete (handler as Record<string, unknown>).allowedEnvVars
      } else if (layer.source !== "managed" && layer.source !== "user") {
        const ceiling = new Set(allowedEnvCeiling ?? [])
        const kept = rawVars.filter((v) => ceiling.has(v))
        if (kept.length > 0) handler.allowedEnvVars = kept
        else delete (handler as Record<string, unknown>).allowedEnvVars
      } else if (allowedEnvCeiling !== undefined) {
        const ceiling = new Set(allowedEnvCeiling)
        const kept = rawVars.filter((v) => ceiling.has(v))
        if (kept.length > 0) handler.allowedEnvVars = kept
        else delete (handler as Record<string, unknown>).allowedEnvVars
      }
    }
  }
  return handler
}

function mergeGroups(
  layer: Effective,
  out: HooksConfig,
  seen: Set<string>,
  diagnostics: HookDiagnostic[],
  allowedEnvCeiling?: readonly string[]
): void {
  const raw = layer.settings.hooks
  if (raw === undefined || raw === null) return
  const hooks = asRecord(raw)
  if (!hooks || Array.isArray(raw)) {
    diagnostics.push({
      code: "invalid-hooks",
      severity: "warning",
      source: layer.source,
      origin: layer.origin,
      detail: "hooks must be an object keyed by event",
    })
    return
  }
  for (const [event, groups] of Object.entries(hooks)) {
    const at = { source: layer.source, origin: layer.origin, event }
    if (!KNOWN_EVENTS.has(event)) {
      diagnostics.push({ code: "unknown-event", severity: "warning", ...at })
      continue
    }
    if (!Array.isArray(groups)) {
      diagnostics.push({
        code: "invalid-event",
        severity: "warning",
        ...at,
        detail: "expected an array of groups",
      })
      continue
    }
    for (const rawGroup of groups) {
      const group = asRecord(rawGroup)
      if (
        !group ||
        Array.isArray(rawGroup) ||
        !Array.isArray(group.hooks) ||
        (group.matcher !== undefined && typeof group.matcher !== "string") ||
        (group.agents !== undefined && typeof group.agents !== "string") ||
        (group.toolKinds !== undefined && typeof group.toolKinds !== "string")
      ) {
        diagnostics.push({ code: "invalid-group", severity: "warning", ...at })
        continue
      }
      const matcher = group.matcher as string | undefined
      const handlers: HookHandler[] = []
      for (const rawHandler of group.hooks as unknown[]) {
        const handler = cleanHandler(rawHandler, layer, event, diagnostics, allowedEnvCeiling)
        if (!handler) continue
        if (DEDUPED_SOURCES.has(layer.source)) {
          // Compare the full rule in memory. Audit ids deliberately omit header values.
          const key = canonicalJson([
            event,
            matcher ?? "",
            group.agents ?? null,
            group.toolKinds ?? null,
            handler,
          ])
          if (seen.has(key)) {
            diagnostics.push({
              code: "duplicate",
              severity: "info",
              ...at,
              detail: String(handler.command ?? handler.url ?? handler.type),
            })
            continue
          }
          seen.add(key)
        }
        handlers.push(handler)
      }
      if (handlers.length === 0) continue
      const next: HookGroup = {
        ...(matcher !== undefined ? { matcher } : {}),
        ...(group.agents !== undefined ? { agents: group.agents as string } : {}),
        ...(group.toolKinds !== undefined ? { toolKinds: group.toolKinds as string } : {}),
        source: layer.source,
        origin: layer.origin,
        hooks: handlers,
      }
      ;(out[event] ??= []).push(next)
    }
  }
}

function stringListSetting(
  layer: Effective,
  key: string,
  diagnostics: HookDiagnostic[]
): string[] | undefined {
  const value = layer.settings[key]
  if (value === undefined) return undefined
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    diagnostics.push({
      code: "invalid-setting",
      severity: "warning",
      source: layer.source,
      origin: layer.origin,
      detail: `${key} must be an array of strings`,
    })
    return undefined
  }
  return value
}

/** Exact-name intersection, for lists whose entries are names, not patterns. */
function narrowAllowlist(current: string[] | undefined, next: string[]): string[] {
  if (current === undefined) return [...next]
  const allowed = new Set(next)
  return current.filter((item) => allowed.has(item))
}

function booleanSetting(
  layer: Effective,
  key: string,
  diagnostics: HookDiagnostic[]
): boolean | undefined {
  const value = layer.settings[key]
  if (value === undefined) return undefined
  if (typeof value !== "boolean") {
    diagnostics.push({
      code: "invalid-setting",
      severity: "warning",
      source: layer.source,
      origin: layer.origin,
      detail: `${key} must be a boolean`,
    })
    return undefined
  }
  return value
}

/**
 * Combine every scope into the hooks that run. Pure: the runner reads the
 * files (and probes managed-file writability) and passes what it found.
 */
export function mergeHookLayers(
  layers: readonly HookLayer[],
  opts: { builtins: readonly BuiltinEntry[] }
): EffectiveHooks {
  const diagnostics: HookDiagnostic[] = []
  const usable: Effective[] = []
  let managedFailure: string | undefined

  const ordered = [...layers].sort(
    (a, b) => HOOK_LAYER_ORDER.indexOf(a.source) - HOOK_LAYER_ORDER.indexOf(b.source)
  )
  for (const layer of ordered) {
    let source = layer.source
    if (source === "managed" && layer.writableByCurrentUser) {
      diagnostics.push({
        code: "managed-writable",
        severity: "warning",
        source,
        origin: layer.origin,
      })
      source = "user"
    }
    if (layer.failure) {
      const { kind, detail } = layer.failure
      if (kind === "denied") {
        diagnostics.push({
          code: "source-denied",
          severity: "warning",
          source,
          origin: layer.origin,
          detail,
        })
      } else if (source === "managed") {
        diagnostics.push({
          code: "managed-unusable",
          severity: "error",
          source,
          origin: layer.origin,
          detail: detail ?? kind,
        })
        managedFailure ??=
          `Managed settings ${layer.origin} could not be used (${detail ?? kind}); ` +
          "tool calls and prompts stay blocked until an administrator fixes the file."
      } else {
        diagnostics.push({
          code: "source-unusable",
          severity: "warning",
          source,
          origin: layer.origin,
          detail: detail ?? kind,
        })
      }
      continue
    }
    const settings = asRecord(layer.settings)
    if (!settings || Array.isArray(layer.settings)) {
      if (layer.settings === undefined) continue
      if (source === "managed") {
        diagnostics.push({
          code: "managed-unusable",
          severity: "error",
          source,
          origin: layer.origin,
          detail: "not-object",
        })
        managedFailure ??=
          `Managed settings ${layer.origin} could not be used (not-object); ` +
          "tool calls and prompts stay blocked until an administrator fixes the file."
      } else {
        diagnostics.push({
          code: "source-unusable",
          severity: "warning",
          source,
          origin: layer.origin,
          detail: "not-object",
        })
      }
      continue
    }
    usable.push({ source, origin: layer.origin, settings })
  }
  // A managed file demoted to user scope sorts with the user scope.
  usable.sort((a, b) => HOOK_LAYER_ORDER.indexOf(a.source) - HOOK_LAYER_ORDER.indexOf(b.source))

  // Locks (Claude Code semantics, narrowed by D05: a project or local scope can
  // only add, so it can neither switch every hook off nor restrict them).
  let disableAll = false
  let disableNonManaged = false
  let managedOnly = false
  for (const layer of usable) {
    const disable = booleanSetting(layer, "disableAllHooks", diagnostics)
    const only = booleanSetting(layer, "allowManagedHooksOnly", diagnostics)
    if (layer.source === "managed") {
      if (disable) disableAll = true
      if (only) managedOnly = true
      continue
    }
    if (disable !== undefined) {
      if (layer.source === "user") {
        if (disable) disableNonManaged = true
      } else if (layer.source !== "plugin") {
        diagnostics.push({
          code: "disable-all-ignored",
          severity: "warning",
          source: layer.source,
          origin: layer.origin,
        })
      }
    }
    if (only !== undefined) {
      diagnostics.push({
        code: "managed-only-ignored",
        severity: "warning",
        source: layer.source,
        origin: layer.origin,
      })
    }
  }

  // HTTP hook security ceilings (`allowedHttpHookUrls` and
  // `httpHookAllowedEnvVars`): managed sets the hard ceiling; user may only
  // narrow (never widen); project/local/plugin cannot declare them.
  let allowedHttpHookUrls: string[] | undefined
  let allowedEnvCeiling: string[] | undefined
  for (const layer of usable) {
    const urls = stringListSetting(layer, "allowedHttpHookUrls", diagnostics)
    const envVars = stringListSetting(layer, "httpHookAllowedEnvVars", diagnostics)
    if (layer.source === "managed" || layer.source === "user") {
      // URL entries are patterns: a user entry inside a managed wildcard
      // narrows it rather than vanishing because the strings differ.
      if (urls !== undefined) {
        allowedHttpHookUrls = narrowAllowedHttpHookUrls(allowedHttpHookUrls, urls)
      }
      if (envVars !== undefined) allowedEnvCeiling = narrowAllowlist(allowedEnvCeiling, envVars)
    } else {
      if (urls !== undefined) {
        diagnostics.push({
          code: "invalid-setting",
          severity: "warning",
          source: layer.source,
          origin: layer.origin,
          detail: "allowedHttpHookUrls is honoured only in managed or user settings",
        })
      }
      if (envVars !== undefined) {
        diagnostics.push({
          code: "invalid-setting",
          severity: "warning",
          source: layer.source,
          origin: layer.origin,
          detail: "httpHookAllowedEnvVars is honoured only in managed or user settings",
        })
      }
    }
  }

  const hooks: HooksConfig = {}
  const seen = new Set<string>()
  for (const layer of usable) {
    if (disableAll) break
    if (layer.source !== "managed") {
      if (disableNonManaged) continue
      if (managedOnly) {
        if (asRecord(layer.settings.hooks)) {
          diagnostics.push({
            code: "managed-only-skipped",
            severity: "info",
            source: layer.source,
            origin: layer.origin,
          })
        }
        continue
      }
    }
    mergeGroups(layer, hooks, seen, diagnostics, allowedEnvCeiling)
  }

  // Built-ins: only the user scope can turn one off; managed, project and
  // local scopes can only turn one on. One managed settings turned on is
  // a managed hook, so nothing below managed switches it off; under a managed
  // lock, only those run.
  const known = new Set(opts.builtins.map((b) => b.id))
  const enabledBy = new Map<string, HookLayerSource>()
  const disabled = new Set<string>()
  for (const layer of usable) {
    const overrides = layer.settings.builtinHookOverrides
    if (overrides === undefined) continue
    const record = asRecord(overrides)
    if (!record || Array.isArray(overrides)) {
      diagnostics.push({
        code: "invalid-setting",
        severity: "warning",
        source: layer.source,
        origin: layer.origin,
        detail: "builtinHookOverrides must map ids to booleans",
      })
      continue
    }
    for (const [id, value] of Object.entries(record)) {
      if (!known.has(id)) {
        diagnostics.push({
          code: "unknown-builtin",
          severity: "info",
          source: layer.source,
          origin: layer.origin,
          detail: id,
        })
        continue
      }
      if (typeof value !== "boolean") {
        diagnostics.push({
          code: "invalid-setting",
          severity: "warning",
          source: layer.source,
          origin: layer.origin,
          detail: `builtinHookOverrides.${id} must be a boolean`,
        })
        continue
      }
      if (value) {
        if (!enabledBy.has(id) || layer.source === "managed") enabledBy.set(id, layer.source)
      } else if (layer.source === "user" && enabledBy.get(id) !== "managed") {
        disabled.add(id)
      } else {
        diagnostics.push({
          code: "builtin-disable-ignored",
          severity: "warning",
          source: layer.source,
          origin: layer.origin,
          detail: id,
        })
      }
    }
  }
  const enabledBuiltins = disableAll
    ? []
    : opts.builtins
        .filter((b) => {
          if (enabledBy.get(b.id) === "managed") return true
          if (managedOnly || disableNonManaged || disabled.has(b.id)) return false
          return enabledBy.has(b.id) || b.defaultEnabled
        })
        .map((b) => b.id)

  return {
    hooks,
    enabledBuiltins,
    ...(managedFailure ? { managedFailure } : {}),
    ...(allowedHttpHookUrls !== undefined ? { allowedHttpHookUrls } : {}),
    diagnostics,
  }
}

/**
 * Add the block a managed failure stands for: one managed group on each event
 * that can deny an action, whose single handler blocks with the reason.
 */
export function withManagedFailure(hooks: HooksConfig, reason: string | undefined): HooksConfig {
  if (!reason) return hooks
  const out: HooksConfig = { ...hooks }
  for (const event of MANAGED_FAILURE_EVENTS) {
    out[event] = [
      {
        source: "managed",
        origin: "managed-failure",
        hooks: [{ type: MANAGED_FAILURE_HANDLER, reason }],
      },
      ...(hooks[event] ?? []),
    ]
  }
  return out
}
