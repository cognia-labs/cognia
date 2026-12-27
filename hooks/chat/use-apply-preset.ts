"use client"

/**
 * Apply a prompt preset to the active chat session — the `@preset:` mention's
 * pick behavior. A preset is a session-config template (system prompt + model +
 * permission mode + skills + agent mode …), so "applying" it patches the
 * session row and routes the non-row fields to their stores, rather than
 * inserting any text. Mirrors the chat-header config sheet's
 * `applyPresetWithStrategy` but persists immediately (an inline pick is an
 * explicit, unambiguous user action → `overwrite-all`).
 */

import { useCallback } from "react"
import { toast } from "sonner"

import type { ChatSession, SystemPromptPreset } from "@cognia/agent-config-types"
import {
  buildPresetApplicationPlan,
  type ExtendedPresetPatch,
  type PresetApplicationPlan,
} from "@/lib/presets/apply-to-session"
import { buildCoherentSessionModelPatch } from "@/lib/ai/model-options"
import { isExternalAgentProviderId } from "@/lib/ai/agent/external/session/session-models"
import { useSettingsStore } from "@/stores/settings"
import { useRecordPresetUsage, useUpdateSession } from "@/lib/data-hooks/context"
import { chooseSessionModel } from "@/lib/chat/session-model-choice"
import { useModeFeedback } from "./use-mode-feedback"
import { useChatStore } from "@/stores/chat/chat-store"
import { chooseSessionComposition, compositionFromModeId } from "@/lib/agent/session-runtime-choice"
import { useTranslations } from "next-intl"
import { loggers } from "@cognia/logging"

/** A manual preset pick applies the same mode and skill selection from each entry point. */
export async function applyPresetExtras(sessionId: string, extended: ExtendedPresetPatch) {
  const sync = extended.agentModeId
    ? await chooseSessionComposition(sessionId, compositionFromModeId(extended.agentModeId))
    : undefined
  if (extended.skillIds) {
    useChatStore.getState().setEphemeralSkillIds(extended.skillIds, sessionId)
  }
  return sync
}

/** The session's own values a preset is weighed against. An external agent's model is not one. */
export function presetFieldsOf(session: ChatSession) {
  return {
    systemPrompt: session.systemPrompt,
    model: isExternalAgentProviderId(session.providerOverride) ? undefined : session.model,
    permissionMode: session.permissionMode,
    workingDir: session.workingDir,
  }
}

/** Writes a preset's plan to a conversation. False when something was refused; it was reported. */
export function useWritePresetPlan() {
  const updateSession = useUpdateSession()
  const recordPresetUsage = useRecordPresetUsage()
  const { reportSync, saveFailed } = useModeFeedback()

  return useCallback(
    async (
      preset: SystemPromptPreset,
      session: ChatSession,
      plan: PresetApplicationPlan
    ): Promise<boolean> => {
      // Session-row fields. Exclude permissionMode from the patch — it is
      // mirrored into the chat store and persisted back by the composer's
      // permission-mode effect, so we set it via the store below to avoid the
      // effect reverting a direct row write with the stale store value.
      const { permissionMode, model, providerId, ...rowPatch } = plan.sessionPatch
      try {
        await updateSession(session.id, { ...rowPatch, activePresetId: preset.id })
        if (model !== undefined) {
          await chooseSessionModel(
            session.id,
            buildCoherentSessionModelPatch({
              nextModel: model,
              nextProvider: providerId,
              session,
              settings: useSettingsStore.getState().settings,
            })
          )
        }
        if (permissionMode !== undefined) {
          useChatStore.getState().setPermissionMode(permissionMode ?? null, session.id)
        }
        void reportSync(await applyPresetExtras(session.id, plan.extended))
      } catch (err) {
        saveFailed()
        loggers.chat.error("applying a preset failed", err, {
          sessionId: session.id,
          presetId: preset.id,
        })
        return false
      }

      void recordPresetUsage(preset.id).catch((err) => {
        loggers.chat.warn("recordPresetUsage failed", {
          presetId: preset.id,
          err: err instanceof Error ? err.message : String(err),
        })
      })
      return true
    },
    [updateSession, recordPresetUsage, reportSync, saveFailed]
  )
}

export interface ApplyPresetFn {
  (preset: SystemPromptPreset, session: ChatSession | null | undefined): Promise<boolean>
}

export function useApplyPreset(): ApplyPresetFn {
  const writePlan = useWritePresetPlan()
  const tPreset = useTranslations("chat.composer.presets")

  return useCallback(
    async (preset, session) => {
      if (!session) {
        toast.error(tPreset("needsSession"))
        return false
      }
      const plan = buildPresetApplicationPlan(preset, presetFieldsOf(session), "overwrite-all")
      if (!(await writePlan(preset, session, plan))) return false
      toast.success(tPreset("applied", { name: preset.name }))
      return true
    },
    [writePlan, tPreset]
  )
}
