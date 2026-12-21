/**
 * The CLI's own hook runner, for the events the sidecar cannot see (the TUI's
 * local lifecycle, the `/goal` judge bracket, a rail that cannot inject its
 * config). It is the shared kernel (`@cognia/hooks-kernel`) the sidecar runs
 * too — the same matcher targets, exit-code contract, failure contract and
 * merge — with the handler kinds this rail can run: `command` and `http`
 * (`webhook`). Plugin and model-backed handlers need the sidecar's renderer
 * and model round-trips; here they report that they cannot run.
 *
 * The spawner is injected so the runner unit-tests without real processes.
 */
import {
  fencedHookOutcome,
  hookFailure,
  hookMatchTarget,
  piiSafeHookDecision,
  refineEntryEffect,
  runCommandDetached,
  runCommandHandler,
  runHookGroups,
  runHttpHandler,
  policyForEntry,
  withToolKind,
  type HandlerPolicy,
  type HookDecision,
  type HookEntryAudit,
  type HookTimings,
  type HookHandler as KernelHookHandler,
  type HookOutcome,
  type HookSpawn,
} from "@cognia/hooks-kernel"
import {
  runPersonalEgressOperation,
  PersonalEgressDeniedError,
} from "@/lib/execution/personal-egress"
import type { PersonalCredentialContext } from "@/lib/execution/personal-credential"
import { emitHookEntrySpans } from "@/lib/ai/agent/execution/hooks/entry-audit-span"
import os from "node:os"

import { resolveHome } from "../config/load"
import { isTrusted } from "../config/trusted-folders"

import type { HookEvent, HookGroup } from "./types"

/** How the runner starts a command; `child_process.spawn` in production. */
export type Spawn = HookSpawn

/** Events whose block denies the action; on every other event it is advisory. */
const BLOCKING_EVENTS: ReadonlySet<HookEvent> = new Set<HookEvent>([
  "PreToolUse",
  "UserPromptSubmit",
])

interface RunContext {
  timings?: HookTimings
  event: HookEvent
  payloadJson: string
  spawn: Spawn
  /** The session's working directory, which a command runs in. */
  cwd?: string
  signal?: AbortSignal
  credentialContext?: PersonalCredentialContext
  allowedHttpHookUrls?: readonly string[]
  fetch?: typeof fetch
}

/** Run one handler kind this rail supports. */
function runOnThisRail(
  handler: KernelHookHandler,
  ctx: RunContext,
  policy: HandlerPolicy
): Promise<HookOutcome> | HookOutcome {
  if (handler.type === "command" && typeof handler.command === "string") {
    if (handler.async === true) {
      return runCommandDetached(handler.command, {
        payloadJson: ctx.payloadJson,
        timeout: handler.timeout,
        spawn: ctx.spawn,
        timings: ctx.timings,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
        ...(ctx.cwd ? { cwd: ctx.cwd } : {}),
      })
    }
    return runCommandHandler(handler.command, {
      timeout: handler.timeout,
      payloadJson: ctx.payloadJson,
      spawn: ctx.spawn,
      timings: ctx.timings,
      ...(ctx.cwd ? { cwd: ctx.cwd } : {}),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    })
  }
  if ((handler.type === "http" || handler.type === "webhook") && typeof handler.url === "string") {
    return runHttpHandler(handler.url, {
      headers: handler.headers,
      allowedEnvVars: handler.allowedEnvVars,
      ...(ctx.allowedHttpHookUrls !== undefined
        ? { allowedHttpHookUrls: ctx.allowedHttpHookUrls }
        : {}),
      timeout: handler.timeout,
      payloadJson: ctx.payloadJson,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      ...(ctx.fetch ? { fetch: ctx.fetch } : {}),
    })
  }
  if (
    handler.type === "plugin" ||
    handler.type === "prompt" ||
    handler.type === "agent" ||
    handler.type === "mcp_tool" ||
    policy.policyClass === "managed" ||
    policy.failClosed
  ) {
    return hookFailure.unavailable(handler.type)
  }
  // Keep unknown user entries quiet while recording that they did not run.
  return { failure: "unavailable" }
}

/** Handler kinds that open a channel off the machine or start a process. */
function opensEgress(handler: KernelHookHandler): boolean {
  return handler.type === "command" || handler.type === "http" || handler.type === "webhook"
}

async function execute(
  handler: KernelHookHandler | null | undefined,
  ctx: RunContext,
  policy: HandlerPolicy
): Promise<HookOutcome> {
  if (!handler || typeof handler !== "object") return hookFailure.invalid("not an object")
  if (!opensEgress(handler)) return runOnThisRail(handler, ctx, policy)
  try {
    return await runPersonalEgressOperation(
      ctx.credentialContext ?? {},
      async () => runOnThisRail(handler, ctx, policy),
      handler.type === "command"
    )
  } catch (error) {
    // A fence keeps the handler from running: a guard that cannot be
    // consulted denies a tool call, any other event only warns.
    if (error instanceof PersonalEgressDeniedError)
      return fencedHookOutcome(ctx.event, handler.type)
    throw error
  }
}

export interface RunHooksResult {
  /** The action is denied: a block on an event that can deny. */
  deny: boolean
  reason?: string
  /** Every handler folded together, for context and diagnostics. */
  decision: HookDecision
  /**
   * Each configured entry's record for this fire, in config order:
   * unmatched, skipped or ran, under its stable id. Carries no hook output.
   */
  audit: HookEntryAudit[]
}

/**
 * Run every handler of the groups that apply to this event, in parallel, and
 * fold them in config order. `async: true` command handlers spawn
 * detached and never take part in the decision.
 */
export async function runHooks(opts: {
  credentialContext?: PersonalCredentialContext
  event: HookEvent
  toolName?: string
  payload: Record<string, unknown>
  groups: HookGroup[]
  spawn: Spawn
  /** Cancels the run: a command still going ends with everything it started. */
  signal?: AbortSignal
  /** Optional `allowedHttpHookUrls` allowlist merged from managed/user settings. */
  allowedHttpHookUrls?: readonly string[]
  /** Injectable HTTP fetch implementation (used in tests). */
  fetch?: typeof fetch
  /** Whether the Host trusts a folder; defaults to the Host trust file. Injected in tests. */
  isTrustedFolder?: (cwd: string) => boolean
  /**
   * Which agent this event came from. Matched by a group's `agents` selector
   * and forwarded to the hook script as `agent_kind` / `agent_ref`, exactly as
   * the desktop rails emit them.
   */
  identity?: { agentKind?: string; agentRef?: string }
  /**
   * Land each entry's record on the trace, its effect read by what the
   * caller does with this event's decision (`acts`, the capability table's
   * effects). A caller that hands the decision to one that lands it — the
   * hook plane, through `fireAgentHook` — leaves it out.
   */
  trace?: { sessionId: string; acts: readonly string[] }
}): Promise<RunHooksResult> {
  // A tool event names what the call does in `tool_kind`, which the
  // built-in guards and `toolKinds` selectors read.
  const input: Record<string, unknown> = withToolKind(opts.event, {
    hook_event_name: opts.event,
    ...(opts.toolName != null ? { tool_name: opts.toolName } : {}),
    ...(opts.identity?.agentKind ? { agent_kind: opts.identity.agentKind } : {}),
    ...(opts.identity?.agentRef ? { agent_ref: opts.identity.agentRef } : {}),
    ...opts.payload,
  })
  // Only matching entries need a trust verdict and serialized payload.
  let ctx: RunContext | undefined
  let trustCheckMs: number | undefined
  function buildContext(): RunContext {
    // A command runs in the session's directory, the `cwd` the payload names,
    // while the Host trusts it, and in the home directory otherwise, as on the
    // sidecar and the Rust runner (`hooks/runner-conformance.json`): a
    // repository's own configuration never runs through a user's hook. Never
    // in the CLI process's own directory.
    const sessionCwd = typeof input.cwd === "string" && input.cwd ? input.cwd : undefined
    const trusted =
      opts.isTrustedFolder ??
      ((folder: string) => isTrusted(resolveHome(process.env, os.homedir()), folder))
    const start = sessionCwd !== undefined ? performance.now() : undefined
    const cwdTrusted = sessionCwd !== undefined && trusted(sessionCwd)
    if (start !== undefined) trustCheckMs = performance.now() - start
    const cwd = sessionCwd ? (cwdTrusted ? sessionCwd : os.homedir()) : undefined
    let payloadJson: string
    try {
      payloadJson = JSON.stringify({ ...input, cwd_trusted: cwdTrusted })
    } catch {
      payloadJson = "{}"
    }
    return {
      event: opts.event,
      payloadJson,
      spawn: opts.spawn,
      ...(cwd ? { cwd } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.allowedHttpHookUrls !== undefined
        ? { allowedHttpHookUrls: opts.allowedHttpHookUrls }
        : {}),
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
      credentialContext: opts.credentialContext,
    }
  }
  const records: HookEntryAudit[] = []
  const safe = await runHookGroups({
    eventName: opts.event,
    supportsDefer: false,
    finalizeDecision: (decision) => piiSafeHookDecision(decision)!,
    groups: opts.groups,
    target: hookMatchTarget(opts.event, input),
    ...(typeof input.tool_kind === "string" ? { toolKind: input.tool_kind } : {}),
    ...(typeof input.tool_name === "string" && input.tool_name
      ? { toolName: input.tool_name }
      : {}),
    ...(input.tool_input !== undefined ? { toolInput: input.tool_input } : {}),
    identity: {
      ...(opts.identity?.agentKind ? { agent_kind: opts.identity.agentKind } : {}),
      ...(opts.identity?.agentRef ? { agent_ref: opts.identity.agentRef } : {}),
    },
    execute: (handler, { policy, timings }) =>
      execute(handler, { ...(ctx ??= buildContext()), timings }, policy),
    // `resolveCliHooks` tagged every group with its source; a file
    // cannot raise its own authority.
    policyOf: (handler, group) => policyForEntry(group.source, handler),
    onEntry: (record, _outcome, position) => {
      if (record.stage !== "unmatched" && trustCheckMs !== undefined)
        record.trustCheckMs = trustCheckMs
      records[position] = opts.trace ? refineEntryEffect(record, opts.trace.acts) : record
    },
  })
  const deny = BLOCKING_EVENTS.has(opts.event) && safe.block !== undefined
  if (opts.trace) emitHookEntrySpans(opts.trace.sessionId, "cli", records)
  return { deny, ...(deny ? { reason: safe.block } : {}), decision: safe, audit: records }
}
