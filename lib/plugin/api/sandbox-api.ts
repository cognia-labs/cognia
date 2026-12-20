import { personalOperationToolIds } from "@/lib/execution/personal-operation"
import { runPersonalEgressOperation } from "@/lib/execution/personal-egress"
import {
  pluginExecutionContext,
  pluginEgressContextResolver,
} from "@/lib/plugin/core/invocation-identity"
import { getMicrovmExec, setMicrovmExec } from "@/lib/sandbox/microvm-bridge"
import { HOST_FALLBACK_RUNTIME_REF, sandboxSessionRuntime } from "@/lib/sandbox/session-runtime"
import { createGuardedAPI } from "@/lib/plugin/security/permission-guard"
import type { PluginSandboxAPI } from "@cognia/plugin-contract/lib/plugin/api/sandbox-api"
export type { PluginSandboxAPI } from "@cognia/plugin-contract/lib/plugin/api/sandbox-api"

/**
 * The sandbox capability is process-global: `registerMicrovmAdapter` replaces
 * the single host exec adapter every sandboxed command routes through, and
 * `execute` runs argv on the resolved placement. The contract catalog declares
 * the required permissions but its `sandbox` namespace is `enforcement:
 * "shadow"` (audit-only), so `createGuardedAPI` — not the catalog — is what
 * actually keeps a zero-permission plugin out of them.
 *
 * The four synchronous members are `consentExempt`: they still hard-require
 * their permission, they just skip the async per-call overlay so their
 * signatures stay synchronous (`registerMicrovmAdapter` returns its disposer
 * inline, `clampRequest` returns the clamped request).
 */
/** Track the owning plugin of the process-global MicroVM adapter to prevent cross-plugin clobbering. */
let microvmAdapterOwner: string | null = null
let microvmAdapterRef: unknown = null

/** Test-only reset for MicroVM adapter ownership. */
export function __resetSandboxAdapterOwnerForTesting(): void {
  microvmAdapterOwner = null
  microvmAdapterRef = null
  setMicrovmExec(null)
}

export function createSandboxAPI(pluginId: string): PluginSandboxAPI {
  const egressContext = pluginEgressContextResolver(pluginId)
  const api: PluginSandboxAPI = {
    hostFallbackRuntimeRef: HOST_FALLBACK_RUNTIME_REF,
    registerMicrovmAdapter: (adapter) => {
      if (microvmAdapterOwner && microvmAdapterOwner !== pluginId) {
        throw new Error(
          `Plugin "${pluginId}" cannot overwrite MicroVM adapter owned by "${microvmAdapterOwner}"`
        )
      }
      microvmAdapterOwner = pluginId
      microvmAdapterRef = adapter
      setMicrovmExec(adapter)
      return () => {
        if (microvmAdapterOwner === pluginId && microvmAdapterRef === adapter) {
          microvmAdapterOwner = null
          microvmAdapterRef = null
          if (getMicrovmExec() === adapter) setMicrovmExec(null)
        }
      }
    },
    activeRefForSession: (sessionId) => sandboxSessionRuntime.activeRefForSession(sessionId),
    decorateComputerUseContext: (ref, base) =>
      sandboxSessionRuntime.decorateComputerUseContext(ref, base),
    execute: (ref, payload, options) => {
      const caller = pluginExecutionContext(pluginId)
      const executionRunId = caller?.executionRunId
      const tools = caller?.sessionId
        ? personalOperationToolIds(caller, caller.sessionId, "local")
        : []
      // Neither the target run nor the callback may be supplied by the plugin.
      // Ambiguous, remote and cancelled calls publish no activity.
      const signal = options?.signal
      const onFirstOutput =
        executionRunId && tools.length === 1
          ? () => {
              if (signal?.aborted) return
              const ts = Date.now()
              void import("@/lib/db/execution-runs")
                .then(({ runEventJournal, semanticRunEvent }) => {
                  if (signal?.aborted) return
                  return runEventJournal.append(
                    executionRunId,
                    semanticRunEvent(
                      "step.progress",
                      {
                        stepId: "tool:" + tools[0],
                        safeSummary: true,
                        summary: "Sandbox output started",
                      },
                      { ts }
                    )
                  )
                })
                .catch(() => undefined)
            }
          : undefined
      const trustedOptions = { signal, executionRunId, onFirstOutput }
      return runPersonalEgressOperation(egressContext(), () =>
        options || caller
          ? sandboxSessionRuntime.executeSandbox(ref, payload, trustedOptions)
          : sandboxSessionRuntime.executeSandbox(ref, payload)
      )
    },
    fileOperation: (ref, request, options) =>
      sandboxSessionRuntime.fileOperation(ref, request, options),
    clampRequest: (ref, request) => sandboxSessionRuntime.clampRequest(ref, request),
    assertWritablePath: (ref, path, label) =>
      sandboxSessionRuntime.assertWritablePath(ref, path, label),
  }

  return createGuardedAPI(
    pluginId,
    api,
    {
      registerMicrovmAdapter: "native:process",
      execute: "native:process",
      fileOperation: "native:filesystem",
      clampRequest: "native:process",
      assertWritablePath: "native:filesystem",
      activeRefForSession: "session:read",
      decorateComputerUseContext: ["native:input", "session:read"],
    },
    {
      consentExempt: [
        "registerMicrovmAdapter",
        "activeRefForSession",
        "clampRequest",
        "assertWritablePath",
      ],
    }
  )
}
