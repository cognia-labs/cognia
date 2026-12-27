"use client"

/**
 * useAiDiffReview — run an AI code review over a working-tree file's diff and
 * write per-hunk findings into the diff-review store, where they render beside
 * the human accept/reject/comment controls in `HunkReviewList`.
 *
 * Mirrors `useAiCommitMessage`: owns its own loading/error state, resolves the
 * model through `buildUtilityLlmClient` (honors the provider/model override,
 * works across providers), and gates every outbound field through
 * `gateTextForModel` — redacting with a non-blocking toast on a hit, and
 * withholding the request when a field still leaks after redaction. Gated
 * behind `gitSettings.reviewAI.enabled`.
 */

import { useCallback, useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import {
  buildUtilityLlmClient,
  utilityCallRefusal,
  type BuildUtilityClientArgs,
} from "@/lib/ai/generation/utility-client"
import { gateTextForModel, type GatedText } from "@cognia/redact"
import { generateDiffReview } from "@/lib/git/ai-review"
import { hunkContentHash, normalizeReviewKey } from "@/lib/git/hunk-review"
import { useDiffReviewStore } from "@/stores/git/diff-review-store"
import { useSettingsStore } from "@/stores/settings/settings-store"
import {
  DEFAULT_GIT_SETTINGS,
  type GitDiff,
  type GitFileChange,
} from "@cognia/plugin-contract/types/git/index"

export interface UseAiDiffReviewResult {
  reviewing: boolean
  error: string | null
  /** Run the review + write findings. Returns the finding count, or null if skipped. */
  review: () => Promise<number | null>
}

export function useAiDiffReview(
  rootDir: string,
  change: GitFileChange,
  diff: GitDiff
): UseAiDiffReviewResult {
  const t = useTranslations("sourceControl")
  const [reviewing, setReviewing] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const settings = useSettingsStore((s) => s.settings)
  const config = useMemo(
    () => settings?.gitSettings?.reviewAI ?? DEFAULT_GIT_SETTINGS.reviewAI ?? { enabled: false },
    [settings]
  )
  const setAiFinding = useDiffReviewStore((s) => s.setAiFinding)
  const clearAiFindings = useDiffReviewStore((s) => s.clearAiFindings)

  const review = useCallback(async (): Promise<number | null> => {
    setError(null)
    if (diff.hunks.length === 0) {
      toast.info(t("review.ai.noHunks"))
      return null
    }
    setReviewing(true)
    try {
      // PII gate on every outbound field (file path, each hunk, the custom
      // instructions): what can be made safe is redacted, and a field that
      // still leaks after redaction withholds the whole request. The local
      // `change` keeps the real path for reviewKey.
      const pathGate = gateTextForModel(change.path)
      const hunkGates = diff.hunks.map((h) => gateTextForModel(h.patch))
      const instructionsGate =
        config.customInstructions !== undefined
          ? gateTextForModel(config.customInstructions)
          : undefined
      const gates = [pathGate, ...hunkGates, ...(instructionsGate ? [instructionsGate] : [])]
      if (gates.some((gate) => !gate.ok)) {
        toast.error(t("review.ai.withheld"))
        return null
      }
      if (gates.some((gate) => gate.ok && gate.redacted)) toast.warning(t("review.ai.redacted"))
      const textOf = (gate: GatedText) => (gate.ok ? gate.text : "")
      const hunks = hunkGates.map((gate) => ({ patch: textOf(gate) }))
      const gatedPath = textOf(pathGate)
      const gatedCustomInstructions = instructionsGate ? textOf(instructionsGate) : undefined

      const clientArgs: BuildUtilityClientArgs = {
        session: null,
        appSettings: settings,
        override: { providerOverride: config.providerOverride, model: config.model },
        featureId: "git.reviewDiff",
      }
      const client = buildUtilityLlmClient(clientArgs)
      if (!client) {
        const barred = utilityCallRefusal(clientArgs) === "data-policy"
        toast.error(t(barred ? "aiDataPolicy" : "review.ai.failed"))
        return null
      }

      const findings = await generateDiffReview(
        {
          file: { path: gatedPath, status: change.status },
          hunks,
          config: { customInstructions: gatedCustomInstructions },
        },
        client
      )

      // Replace any prior AI findings for this file, then write the new set.
      const reviewKey = normalizeReviewKey(change)
      clearAiFindings(rootDir, reviewKey)
      for (const f of findings) {
        const index = f.hunk - 1
        const hunk = diff.hunks[index]
        if (!hunk) continue
        setAiFinding(rootDir, reviewKey, index, hunkContentHash(hunk), {
          severity: f.severity,
          note: f.note,
        })
      }

      if (findings.length === 0) toast.info(t("review.ai.noFindings"))
      return findings.length
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setError(message)
      toast.error(t("review.ai.failed"))
      return null
    } finally {
      setReviewing(false)
    }
  }, [rootDir, change, diff, settings, config, setAiFinding, clearAiFindings, t])

  return { reviewing, error, review }
}
