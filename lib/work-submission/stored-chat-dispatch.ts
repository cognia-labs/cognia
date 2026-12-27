import type { SendContent, SendOptions } from "@cognia/agent-config-types"

import { sendPrompt, TranscriptRuntimeRecoveryError } from "@/lib/ai/agent/execution/sidecar-client"
import { getWorkSubmissionBundle, type WorkSubmissionRow } from "@/lib/db/work-submissions"
import {
  abortRouterFusionSend,
  needsRouterFusionSend,
  prepareRouterFusionSend,
} from "@/lib/router-fusion/gate/chat-send"
import {
  budgetRejectionCode,
  enforceCostBudget,
  enforceOfficialQuotaProtection,
  isApiKeyAuth,
  isCostBudgetConfigured,
} from "@/lib/usage/cost-budget-gate"
import { useSettingsStore } from "@/stores/settings"

import { openWorkSubmissionPayload, type WorkSubmissionCryptoDeps } from "./crypto"
import { hostStateUploadRefs } from "./host-adapter"
import type { WorkDispatchOutcome } from "./outbox-runner"
import {
  executionContextDigest,
  workInputDigest,
  type FrozenExecutionContext,
  type FrozenExternalDispatchContext,
  type FrozenWorkInput,
} from "./service"

interface StoredChatDispatchDeps extends WorkSubmissionCryptoDeps {
  getBundle?: typeof getWorkSubmissionBundle
  /** Optional external-harness replay handler (e.g. HostExternalTurnRunner on Host Brain). */
  dispatchExternal?: (
    row: WorkSubmissionRow,
    input: FrozenWorkInput,
    external: FrozenExternalDispatchContext
  ) => Promise<WorkDispatchOutcome>
  /** Test seam for the Router + Fusion replay step. */
  prepareRouterFusionSend?: typeof prepareRouterFusionSend
  /** Test seams for the legacy cost ceiling a bypassed replay must pass (ADR-0188). */
  isCostBudgetConfigured?: typeof isCostBudgetConfigured
  enforceCostBudget?: typeof enforceCostBudget
  enforceOfficialQuotaProtection?: typeof enforceOfficialQuotaProtection
}

function recoveryRequired(errorCode: string): WorkDispatchOutcome {
  return { status: "recovery_required", errorCode }
}

function parseFrozenInput(value: string): FrozenWorkInput | null {
  const parsed: unknown = JSON.parse(value)
  if (!parsed || typeof parsed !== "object") return null
  const input = parsed as Partial<FrozenWorkInput>
  if (!Array.isArray(input.visibleMessageIds) || !Array.isArray(input.attachments)) return null
  return input as FrozenWorkInput
}

function parseFrozenContext(value: string): FrozenExecutionContext | null {
  const parsed: unknown = JSON.parse(value)
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  const context = parsed as FrozenExecutionContext
  const hasBuiltin = Boolean(context.sendOptions && typeof context.sendOptions === "object")
  const hasExternal = Boolean(
    context.externalDispatch &&
    typeof context.externalDispatch === "object" &&
    (context.externalDispatch.kind === "external" || context.externalDispatch.kind === "host") &&
    typeof context.externalDispatch.targetId === "string" &&
    context.externalDispatch.targetId.length > 0
  )
  if (!hasBuiltin && !hasExternal) return null
  return context
}

/**
 * Recreate a Direct Chat handoff strictly from the encrypted accepted payload.
 *
 * This deliberately calls the same `sendPrompt` boundary as the live chat and
 * HostState paths. It does not resolve a model, workspace, or provider again:
 * the persisted copy is authoritative, and missing proof parks the turn.
 */
export function createStoredChatDispatch(
  deps: StoredChatDispatchDeps = {}
): (row: WorkSubmissionRow) => Promise<WorkDispatchOutcome> {
  return async (row) => {
    if (row.sourceKind !== "chat" || !row.sessionId) {
      return { status: "failed", errorCode: "unsupported_submission_source" }
    }

    const bundle = await (deps.getBundle ?? getWorkSubmissionBundle)(row.id)
    if (!bundle?.inputBatch) return recoveryRequired("missing_frozen_input")
    if (!bundle.contextBundle) return recoveryRequired("missing_frozen_context")

    let input: FrozenWorkInput | null
    let context: FrozenExecutionContext | null
    try {
      const [inputJson, contextJson] = await Promise.all([
        openWorkSubmissionPayload(
          bundle.inputBatch.envelope,
          { accountId: row.accountId, submissionId: row.id, kind: "input-batch" },
          deps
        ),
        openWorkSubmissionPayload(
          bundle.contextBundle.envelope,
          { accountId: row.accountId, submissionId: row.id, kind: "context-bundle" },
          deps
        ),
      ])
      input = parseFrozenInput(inputJson)
      context = parseFrozenContext(contextJson)
    } catch {
      return recoveryRequired("frozen_payload_unreadable")
    }

    if (!input) return recoveryRequired("invalid_frozen_input")
    if (!context) return recoveryRequired("missing_frozen_send_options")
    if (workInputDigest(input) !== bundle.inputBatch.digest) {
      return recoveryRequired("frozen_input_digest_mismatch")
    }
    if (executionContextDigest(context) !== bundle.contextBundle.digest) {
      return recoveryRequired("frozen_context_digest_mismatch")
    }
    // A HostState turn's frozen input is its text plus the staged uploads it
    // named, which the HostState dispatcher turns into content and this
    // replay does not. Sending the words alone would deliver "look at this
    // screenshot" without it.
    if (hostStateUploadRefs(input.attachments).length > 0) {
      return recoveryRequired("frozen_input_attachments_unavailable")
    }

    // External-harness turns never replay through the builtin sidecar. When a
    // Host-side external dispatcher is provided (pre-dispatch crash recovery),
    // hand it off there; otherwise park for human recovery.
    if (context.externalDispatch) {
      if (deps.dispatchExternal) {
        return deps.dispatchExternal(row, input, context.externalDispatch)
      }
      return recoveryRequired("external_turn_recovery_required")
    }

    // Router + Fusion (ADR-0188): the frozen stamp names a run that ended with
    // the window that accepted the turn. A replay is a new run on the SAME
    // deployment — re-checked against the hard filters, never re-resolved.
    let sendOptions = context.sendOptions as SendOptions
    if (needsRouterFusionSend(sendOptions, true)) {
      const fusionSend = await (deps.prepareRouterFusionSend ?? prepareRouterFusionSend)({
        sessionId: row.sessionId,
        options: sendOptions,
        reused: true,
        workspaceId: context.projectId ?? null,
        settings: useSettingsStore.getState().settings,
      })
      if (fusionSend.kind === "refused") {
        return { status: "failed", errorCode: `router_fusion_refused:${fusionSend.code}` }
      }
      sendOptions = fusionSend.options
    }
    // Any replay that goes out unledgered is checked against the ceiling now,
    // when it spends: the spend has moved since the turn was accepted. D35: a
    // turn that skipped the legacy ceiling because its run held the budget has
    // no run left once Router + Fusion is off or faulted, so the ceiling
    // applies to it too — the same late check the chat controller makes.
    if ((deps.isCostBudgetConfigured ?? isCostBudgetConfigured)()) {
      const usesApiKeyAuth = isApiKeyAuth(sendOptions)
      const gateInput = {
        ...(sendOptions.provider ? { providerId: sendOptions.provider } : {}),
        ...(sendOptions.model ? { modelId: sendOptions.model } : {}),
        ...(usesApiKeyAuth ? { usesApiKeyAuth: true } : {}),
        ...(context.projectId ? { projectId: context.projectId } : {}),
        runId: row.runId,
        sessionId: row.sessionId,
      }
      const budget = sendOptions.routerFusion
        ? await (deps.enforceOfficialQuotaProtection ?? enforceOfficialQuotaProtection)(gateInput)
        : await (deps.enforceCostBudget ?? enforceCostBudget)(gateInput)
      if (!budget.allowed) {
        if (sendOptions.routerFusion) {
          await abortRouterFusionSend(row.sessionId, sendOptions, "official_quota_protection")
        }
        return { status: "failed", errorCode: budgetRejectionCode(budget) }
      }
    }

    try {
      await sendPrompt(row.sessionId, input.content as SendContent, sendOptions, {
        commandId: row.triggerId ?? row.id,
        transcriptRuntime: "frozen",
      })
    } catch (error) {
      await abortRouterFusionSend(
        row.sessionId,
        sendOptions,
        error instanceof Error ? error.message : String(error)
      )
      if (error instanceof TranscriptRuntimeRecoveryError) return recoveryRequired(error.code)
      throw error
    }
    return { status: "dispatched" }
  }
}
