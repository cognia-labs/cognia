/**
 * One settings.json event, run and folded into one decision (ADR-0040).
 *
 * Kept apart from `./agent-hooks.ts` so the AI SDK rail reaches it without
 * loading the Claude Agent SDK: `./events.ts` takes its event list from the
 * SDK, and nothing here needs it.
 */

import os from "node:os"

import {
  emptyDecision,
  groupApplies,
  hookMatchTarget,
  piiSafeHookDecision,
  resolveAgentIdentity,
  withToolKind,
} from "@cognia/hooks-kernel"
import type { HookAudit, HookDecision, HookDeps, HookInput, HooksConfig } from "./kernel/types.ts"
import { groupsForEvent, runGroups } from "./run-groups.ts"
import { buildHookAuditPayload, buildHookFirePayload } from "./timeline.ts"
import { resolveToolProvenance } from "./tool-provenance.ts"

/**
 * A warning's fixed phrase: the runner's own text before the detail it names
 * (`hook exited with code 1: <first stderr line>` → `hook exited with code 1`).
 */
function warningPhrase(warning: string): string {
  const at = warning.indexOf(": ")
  return at === -1 ? warning : warning.slice(0, at)
}

function safeStringify(value: unknown): string | undefined {
  try {
    return JSON.stringify(value)
  } catch {
    return "{}"
  }
}

/** Sources whose groups exist only because the folder was trusted at launch. */
const FOLDER_SOURCES: ReadonlySet<string> = new Set(["project", "local"])

// Bound each transport frame, including its first entry ID.
const MAX_UNMATCHED_PER_FRAME = 512

function fromFolder(group: { source?: unknown } | null | undefined): boolean {
  return typeof group?.source === "string" && FOLDER_SOURCES.has(group.source)
}

/**
 * Run the settings.json groups configured for one event against `input` and
 * fold them into one decision: the identity and `tool_provenance` fields are
 * merged into the payload, the fire and audit frames are emitted, warnings are
 * logged. `null` when no group applies (none configured, or the only ones were
 * a folder's and the folder is no longer trusted).
 *
 * Shared by every rail: the Claude Agent SDK calls it through the callbacks
 * {@link buildAgentHooks} registers, and the AI SDK runtime calls it at its own
 * seams (`./ai-sdk-lifecycle.ts`), so a settings hook decides the same way
 * whichever runtime the turn ran on.
 */
export async function runSettingsHookEvent(
  eventName: string,
  hooksConfig: HooksConfig,
  deps: HookDeps,
  input: HookInput,
  signal?: AbortSignal
): Promise<HookDecision | null> {
  let groups = groupsForEvent(hooksConfig, eventName)
  if (groups.length === 0) return null
  const agentIdentity = resolveAgentIdentity(input, deps)
  const identifiedInput = withToolKind(eventName, { ...input, ...agentIdentity })
  const target = hookMatchTarget(eventName, identifiedInput)
  const toolKind =
    typeof identifiedInput.tool_kind === "string" ? identifiedInput.tool_kind : undefined
  // Match before crossing the Host boundary. Audits still need every configured
  // group, including the ones that miss on tool name, kind or agent.
  const applicable = groups.filter((group) =>
    groupApplies(group, eventName, target, agentIdentity, toolKind)
  )
  if (!deps.emitAudit) {
    if (applicable.length === 0) return emptyDecision()
    groups = applicable
  }
  // The Host loaded the folder's hooks because it was trusted then; a
  // revocation since drops them from this dispatch on.
  // Asked only when it matters: a folder's groups, or a command that needs a
  // directory to run in.
  const placesCommand =
    Boolean(deps.cwd) &&
    applicable.some((group) => group.hooks?.some((handler) => handler?.type === "command"))
  let trusted = true
  let trustCheckMs: number | undefined
  if (deps.projectContentAllowed && (placesCommand || applicable.some(fromFolder))) {
    const start = deps.emitAudit && performance.now()
    trusted = await deps.projectContentAllowed()
    if (start !== undefined) trustCheckMs = performance.now() - start
  }
  if (!trusted && groups.some(fromFolder)) {
    groups = groups.filter((group) => !fromFolder(group))
    if (groups.length === 0) return null
  }
  // A command runs in the session's folder while the Host trusts it, and in
  // the home directory otherwise, as on the CLI and the Rust runner
  // (`hooks/runner-conformance.json`): a repository's own configuration — a
  // `.git/config` fsmonitor, an `.npmrc` — never runs through a user's hook.
  const cwd = deps?.cwd ? (trusted ? deps.cwd : os.homedir()) : undefined
  // `tool_provenance` joins the identity fields: resolved host-side from the
  // tool name + the session's plugin manifest, metadata only (never args).
  // Merged BEFORE serialization for the same reason `agent_kind` is — a hook
  // script reads it as a top-level field. Absent when the event carries no
  // resolvable tool name.
  const toolProvenance =
    applicable.length > 0 &&
    resolveToolProvenance(input?.tool_name, {
      pluginTools: deps?.pluginTools,
      mcpDeclaredBy: deps?.mcpDeclaredBy,
    })
  const payloadJson =
    applicable.length === 0
      ? "{}"
      : safeStringify({
          ...identifiedInput,
          // Only the session folder checked by the Host may carry its trust verdict.
          ...(placesCommand
            ? { cwd: deps.cwd, cwd_trusted: Boolean(deps.projectContentAllowed) && trusted }
            : {}),
          ...(toolProvenance ? { tool_provenance: toolProvenance } : {}),
        })!
  const hookDepth =
    input?.hook_origin === "hook" ? Math.max(1, Number(input?.hook_recursion_depth ?? 1) || 1) : 0
  // Unmatched records differ only by id within a run of identical selectors'
  // outcomes. Share the wire metadata, preserving order and every trace id.
  let batch: HookAudit | undefined
  function flush() {
    if (!batch) return
    deps.emitAudit!(buildHookAuditPayload(deps.sessionId, batch))
    batch = undefined
  }
  function onAudit(audit: HookAudit) {
    if (audit.stage === "unmatched") {
      if (
        batch &&
        batch.source === audit.source &&
        batch.handlerType === audit.handlerType &&
        batch.unmatchedBy === audit.unmatchedBy &&
        (batch.additionalEntryIds?.length ?? 0) < MAX_UNMATCHED_PER_FRAME - 1
      ) {
        const ids = (batch.additionalEntryIds ??= [])
        ids.push(audit.entryId)
        return
      }
      flush()
      batch = audit
      return
    }
    flush()
    if (trustCheckMs !== undefined) audit.trustCheckMs = trustCheckMs
    deps.emitAudit!(buildHookAuditPayload(deps.sessionId, audit))
  }
  const dec = await runGroups(groups, target, payloadJson, signal, cwd, {
    eventName,
    entryIds: deps.entryIds,
    supportsDefer: deps.supportsDefer,
    finalizeDecision: (folded) => {
      const safe = piiSafeHookDecision(folded)!
      return deps.finalizeDecision?.(safe) ?? safe
    },
    ...(toolKind ? { toolKind } : {}),
    provider: deps?.provider ?? "claude",
    sessionId: deps?.sessionId,
    agentIdentity,
    hookDepth,
    // Plugin-handler round-trip seam (`{ type: "plugin" }`).
    emitRaw: deps?.emit,
    pendingPluginHookCalls: deps?.pendingPluginHookCalls,
    newId: deps?.newId,
    executeNativeHandler: deps?.executeNativeHandler,
    personalEgressFenced: deps?.personalEgressFenced,
    beginPersonalEgress: deps?.beginPersonalEgress,
    ...(deps?.allowedHttpHookUrls !== undefined
      ? { allowedHttpHookUrls: deps.allowedHttpHookUrls }
      : {}),
    onAudit: deps.emitAudit ? onAudit : undefined,
  })
  flush()
  // Only the fixed phrase belongs in the log.
  if (dec.warnings.length > 0 && typeof deps?.log === "function") {
    // Host log signature: (level, message).
    for (const w of dec.warnings) deps.log("warn", `agent-hook ${eventName}: ${warningPhrase(w)}`)
  }
  const fire = buildHookFirePayload(deps?.sessionId, eventName, input?.tool_name ?? null, dec)
  if (fire && typeof deps?.emit === "function") deps.emit(fire)
  return dec
}
