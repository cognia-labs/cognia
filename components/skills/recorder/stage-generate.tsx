"use client"

/**
 * Stage 4 — generate, and show exactly what that sends.
 *
 * The preview is not a summary or a reconstruction: `onGenerate` is handed the
 * very object it renders, and that object is what is sent. It belongs to one
 * revision of the timeline, so after an edit there is nothing to send until the
 * new one is on screen.
 *
 * When no model resolves, the fallback is a *complete* skill written from the
 * reviewed timeline — not a stub with TODOs. A template the user has to fill in
 * from scratch is barely better than an empty editor, and the timeline already
 * knows the steps.
 */

import { useEffect, useState } from "react"
import { useLocale, useTranslations } from "next-intl"
import { ShieldCheck, Sparkles } from "lucide-react"

import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { Spinner } from "@/components/ui/spinner"
import { stepMarker } from "@/lib/skills/recording/asset-promotion"
import { prepareGeneration, type PreparedGeneration } from "@/lib/skills/recording/controller"
import { draftIsStale } from "@/lib/skills/recording/state-machine"
import { useRecorderStore } from "@/stores/skills/recorder-store"
import {
  useRecorderBlockers,
  useRecorderDraft,
  useRecorderError,
  useRecorderPhase,
} from "@/hooks/skills/use-skill-recorder"
import { DraftDiffView } from "./draft-diff-view"
import { ReviewBlockers } from "./review-blockers"

interface Props {
  onGenerate: (prepared: PreparedGeneration) => void
  onManualTemplate: () => void
  hasModel: boolean
}

/** What would be sent for the timeline as it is now; `null` while that is worked out. */
function usePreparedGeneration(): { prepared: PreparedGeneration | null; failed: boolean } {
  const locale = useLocale()
  const recordingId = useRecorderStore((state) => state.recordingId)
  const revision = useRecorderStore((state) => state.revision)
  const [result, setResult] = useState<{
    recordingId: string | null
    revision: number
    prepared: PreparedGeneration | null
  } | null>(null)

  useEffect(() => {
    let cancelled = false
    void prepareGeneration(locale)
      .catch(() => null)
      .then((prepared) => {
        if (!cancelled) setResult({ recordingId, revision, prepared })
      })
    return () => {
      cancelled = true
    }
  }, [locale, recordingId, revision])

  const current = result?.recordingId === recordingId && result.revision === revision
  return {
    prepared: current ? result.prepared : null,
    failed: current && result.prepared === null,
  }
}

export function StageGenerate({ onGenerate, onManualTemplate, hasModel }: Props) {
  const t = useTranslations("skills.recorder")
  const phase = useRecorderPhase()
  const draft = useRecorderDraft()
  const candidate = useRecorderStore((state) => state.candidateDraft)
  const generation = useRecorderStore((state) => state.generation)
  const stale = useRecorderStore(draftIsStale)
  const error = useRecorderError()
  const blockers = useRecorderBlockers()
  const dispatch = useRecorderStore((state) => state.dispatch)
  const toolsConfirmed = useRecorderStore((state) => state.toolsConfirmed)
  const { prepared, failed } = usePreparedGeneration()
  const envelope = prepared?.envelope

  const generating = phase === "generating"
  const blocked = blockers.length > 0
  const generationFailed = error?.code === "generationFailed"
  const unknownTools = generation?.unknownTools.length ?? 0

  return (
    <div className="space-y-5">
      <Collapsible defaultOpen>
        <CollapsibleTrigger asChild>
          <Button variant="ghost" size="sm" className="px-2">
            <ShieldCheck className="size-4" aria-hidden />
            {t("generate.preview")}
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent className="space-y-2 pt-2">
          <p className="text-xs text-muted-foreground">{t("generate.previewDescription")}</p>
          {envelope ? (
            <>
              {envelope.redacted ? (
                <Alert>
                  <AlertDescription className="text-xs">{t("generate.redacted")}</AlertDescription>
                </Alert>
              ) : null}
              {envelope.truncatedSteps > 0 ? (
                <p className="text-xs text-muted-foreground">
                  {t("generate.truncated", { count: envelope.truncatedSteps })}
                </p>
              ) : null}
              <div className="space-y-1">
                <Label className="text-xs">{t("generate.previewSystem")}</Label>
                <pre className="max-h-40 overflow-auto rounded-md border border-transparent bg-muted/70 p-2 text-[11px] leading-relaxed whitespace-pre-wrap">
                  {envelope.systemPrompt}
                </pre>
              </div>
              <div className="space-y-1">
                <Label className="text-xs">{t("generate.previewUser")}</Label>
                <pre className="max-h-60 overflow-auto rounded-md border border-transparent bg-muted/70 p-2 text-[11px] leading-relaxed whitespace-pre-wrap">
                  {envelope.userPrompt}
                </pre>
              </div>
            </>
          ) : failed ? null : (
            <Spinner className="size-4" />
          )}
        </CollapsibleContent>
      </Collapsible>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant={draft ? "outline" : "default"}
          onClick={() => {
            if (prepared) onGenerate(prepared)
          }}
          disabled={generating || blocked || !hasModel || !prepared}
        >
          {generating ? (
            <Spinner className="size-4" />
          ) : (
            <Sparkles className="size-4" aria-hidden />
          )}
          {generating
            ? t("generate.running")
            : draft
              ? t("generate.regenerate")
              : t("generate.run")}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={onManualTemplate}
          disabled={generating || blocked}
        >
          {t("generate.manualFallback")}
        </Button>
      </div>

      <ReviewBlockers blockers={blockers} intro={t("generate.blocked")} />

      {generationFailed || failed ? (
        <Alert variant="destructive">
          <AlertDescription className="space-y-1 text-xs">
            <p>{t("generate.failed")}</p>
            {generationFailed && error.detail ? (
              <p className="break-words">{error.detail}</p>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}

      {!hasModel ? (
        <p className="text-xs text-muted-foreground">
          {t("generate.noModel")} {t("generate.manualFallbackHint")}
        </p>
      ) : null}

      {stale ? (
        <Alert>
          <AlertDescription className="space-y-1 text-xs">
            <p>{t("generate.stale")}</p>
            <p className="text-muted-foreground">{t("generate.staleHint")}</p>
          </AlertDescription>
        </Alert>
      ) : null}

      {candidate && draft ? (
        <DraftDiffView
          current={draft.content}
          candidate={candidate.content}
          onAccept={(content) =>
            dispatch({ type: "MERGE_CANDIDATE", draft: { ...candidate, content } })
          }
          onDiscard={() => dispatch({ type: "DISCARD_CANDIDATE" })}
        />
      ) : null}

      {draft ? (
        <section className="flex flex-col gap-2 border-y py-3">
          <h3 className="text-sm font-medium">{t("generate.tools.title")}</h3>
          <p className="text-xs text-muted-foreground">{t("generate.tools.description")}</p>
          {draft.allowedTools.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t("generate.tools.none")}</p>
          ) : (
            <div className="flex flex-wrap gap-1">
              {draft.allowedTools.map((name) => (
                <Badge key={name} variant="secondary">
                  {name}
                </Badge>
              ))}
            </div>
          )}
          {unknownTools > 0 ? (
            <p className="text-xs text-destructive">
              {t("generate.tools.unknown", { count: unknownTools })}
            </p>
          ) : null}
          {draft.allowedTools.length > 0 && !toolsConfirmed ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => dispatch({ type: "TOOLS_CONFIRMED" })}
            >
              {t("generate.tools.confirm")}
            </Button>
          ) : null}
        </section>
      ) : null}

      {draft ? (
        <section className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="recorder-draft-name">{t("draft.name")}</Label>
            <Input
              id="recorder-draft-name"
              value={draft.name}
              onChange={(event) =>
                dispatch({ type: "DRAFT_EDITED", patch: { name: event.target.value } })
              }
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="recorder-draft-description">{t("draft.descriptionField")}</Label>
            <Input
              id="recorder-draft-description"
              value={draft.description}
              onChange={(event) =>
                dispatch({ type: "DRAFT_EDITED", patch: { description: event.target.value } })
              }
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="recorder-draft-content">{t("draft.content")}</Label>
            <Textarea
              id="recorder-draft-content"
              rows={12}
              aria-describedby="recorder-draft-content-hint"
              className="font-mono text-xs"
              value={draft.content}
              onChange={(event) =>
                dispatch({ type: "DRAFT_EDITED", patch: { content: event.target.value } })
              }
            />
            <p id="recorder-draft-content-hint" className="text-xs text-muted-foreground">
              {t("draft.contentHint", { example: stepMarker(3) })}
            </p>
          </div>
        </section>
      ) : null}
    </div>
  )
}
