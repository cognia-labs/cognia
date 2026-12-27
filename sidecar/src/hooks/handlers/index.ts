/**
 * Dispatcher routing individual hook handlers (command, HTTP, prompt, agent, plugin) to their executors.
 */

import {
  errorMessage,
  fencedHookOutcome,
  gateHookPayload,
  hookFailure,
  parseZeroExitOutput,
  redactHookText,
  runCommandDetached,
  runCommandHandler,
  runHttpHandler,
} from "@cognia/hooks-kernel"
import { parseSandboxLauncher, SANDBOX_LAUNCHER_ENV } from "../../platform/process/env.ts"
import type { HookHandler, HookOutcome, HookDeps } from "../kernel/types.ts"
import { runPluginHookHandler } from "./plugin.ts"

/**
 * A detached handler's later failure, as a second record for the entry whose
 * first said `detached`: it never took part in the decision.
 */
function reportDetachedFailure(deps: HookDeps) {
  return (error: string) =>
    deps.onAudit?.({
      entryId: deps.entryId ?? "",
      hookEvent: deps.eventName ?? "unknown",
      stage: "ran",
      provider: deps.provider ?? "unknown",
      handlerType: "command",
      ...(deps.entrySource ? { source: deps.entrySource } : {}),
      policyClass: deps.handlerPolicy?.policyClass ?? "user",
      result: "failed",
      failure: "spawn",
      effect: "none",
      outcome: "warning",
      latencyMs: 0,
      redacted: false,
      error: redactHookText(error),
    })
}

function runHandlerUnchecked(
  handler: HookHandler | null | undefined,
  payloadJson: string,
  signal: AbortSignal | undefined,
  cwd: string | undefined,
  deps: HookDeps = {}
): Promise<HookOutcome> {
  if (!handler || typeof handler !== "object") {
    return Promise.resolve(hookFailure.invalid("not an object"))
  }
  // Configured handlers receive turn content and may open arbitrary channels.
  if (
    deps.personalEgressFenced?.() &&
    ["command", "http", "webhook", "mcp_tool"].includes(handler.type ?? "")
  ) {
    if (
      handler.type !== "command" ||
      deps.eventName !== "PreToolUse" ||
      typeof handler.command !== "string"
    )
      return Promise.resolve(fencedHookOutcome(deps.eventName, handler.type))
    const launcher = parseSandboxLauncher(process.env[SANDBOX_LAUNCHER_ENV])
    if (!launcher || process.platform === "win32")
      return Promise.resolve(fencedHookOutcome(deps.eventName, handler.type))
    return runCommandHandler(handler.command, {
      timings: deps.timings,
      timeout: handler.timeout,
      payloadJson,
      signal,
      cwd,
      launcher,
    }).then((outcome) =>
      outcome.warning
        ? {
            ...outcome,
            block: `Guard hook could not be consulted with network off: ${outcome.warning}`,
          }
        : outcome
    )
  }
  if (handler.type === "command" && typeof handler.command === "string") {
    // SC05: when the session runs with sandbox confinement enabled and a
    // sandbox launcher is provisioned, confine command hooks instead of running
    // unsandboxed with full host process.env.
    const sandboxLauncher =
      deps.sandboxEnabled && process.platform !== "win32"
        ? parseSandboxLauncher(process.env[SANDBOX_LAUNCHER_ENV])
        : null
    if (handler.async === true) {
      // Fire-and-forget: spawn detached and resolve immediately — the child
      // may still be running when the turn ends, by design, though not past
      // its own deadline.
      return Promise.resolve(
        runCommandDetached(handler.command, {
          timings: deps.timings,
          payloadJson,
          timeout: handler.timeout,
          signal,
          cwd,
          onFailure: reportDetachedFailure(deps),
          onSettled: deps.finishDetachedPersonalEgress,
        })
      )
    }
    return runCommandHandler(handler.command, {
      timings: deps.timings,
      timeout: handler.timeout,
      payloadJson,
      signal,
      cwd,
      ...(sandboxLauncher ? { launcher: sandboxLauncher } : {}),
    })
  }
  if ((handler.type === "http" || handler.type === "webhook") && typeof handler.url === "string") {
    // SC05: refuse outbound HTTP/webhook hooks under sandbox `network: "off"`.
    if (deps.sandboxNetworkOff) {
      return Promise.resolve(fencedHookOutcome(deps.eventName, handler.type))
    }
    return runHttpHandler(handler.url, {
      headers: handler.headers,
      allowedEnvVars: handler.allowedEnvVars,
      ...(deps.allowedHttpHookUrls !== undefined
        ? { allowedHttpHookUrls: deps.allowedHttpHookUrls }
        : {}),
      timeout: handler.timeout,
      payloadJson,
      signal,
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
    })
  }
  if (handler.type === "plugin") {
    // The settings.json ⇄ plugin bridge. A plugin handler is third-party code,
    // so it gets the same outbound treatment as an HTTP hook, not the raw turn.
    const gated = gateHookPayload(payloadJson)
    if ("block" in gated) return Promise.resolve({ block: gated.block })
    return runPluginHookHandler(handler, gated.body, {
      timings: deps.timings,
      emit: deps.emitRaw,
      sessionId: deps.sessionId,
      pendingPluginHookCalls: deps.pendingPluginHookCalls,
      ...(signal ? { signal } : {}),
      newId: deps.newId,
    }).catch((e) => hookFailure.crash(`plugin bridge: ${errorMessage(e)}`))
  }
  if (
    (handler.type === "prompt" || handler.type === "agent" || handler.type === "mcp_tool") &&
    typeof deps.executeNativeHandler === "function"
  ) {
    const gated = gateHookPayload(payloadJson)
    if ("block" in gated) return Promise.resolve({ block: gated.block })
    return Promise.resolve()
      .then(() =>
        deps.executeNativeHandler!(handler, gated.body, {
          timings: deps.timings,
          signal,
          depth: deps.hookDepth ?? 0,
          eventName: deps.eventName,
        })
      )
      .then((result) => {
        if (result && typeof result.output === "string") return parseZeroExitOutput(result.output)
        return result ?? {}
      })
      .catch((error) => hookFailure.crash(`${handler.type} adapter: ${errorMessage(error)}`))
  }
  if (
    handler.type === "prompt" ||
    handler.type === "agent" ||
    handler.type === "mcp_tool" ||
    deps.handlerPolicy?.policyClass === "managed" ||
    deps.handlerPolicy?.failClosed
  ) {
    return Promise.resolve(hookFailure.unavailable(handler.type))
  }
  // Unknown user entries round-trip silently, but the group audit must show a skip.
  return Promise.resolve(deps.handlerPolicy ? { failure: "unavailable" } : {})
}

/** Execute a single lifecycle hook handler according to its configured type. */
export function runHandler(
  handler: HookHandler | null | undefined,
  payloadJson: string,
  signal: AbortSignal | undefined,
  cwd: string | undefined,
  deps: HookDeps = {}
): Promise<HookOutcome> {
  if (!handler || deps.personalEgressFenced?.())
    return runHandlerUnchecked(handler, payloadJson, signal, cwd, deps)
  let toolUseId: string | undefined
  try {
    const input = JSON.parse(payloadJson)
    if (typeof input.tool_use_id === "string") toolUseId = input.tool_use_id
  } catch {
    /* Invalid payload retains conservative tracking. */
  }
  const finish = deps.beginPersonalEgress?.(handler.type === "command", toolUseId)
  try {
    if (handler.type === "command" && typeof handler.command === "string" && handler.async === true)
      return runHandlerUnchecked(handler, payloadJson, signal, cwd, {
        ...deps,
        finishDetachedPersonalEgress: finish,
      })
    return runHandlerUnchecked(handler, payloadJson, signal, cwd, deps).finally(() => finish?.())
  } catch (error) {
    finish?.()
    throw error
  }
}
