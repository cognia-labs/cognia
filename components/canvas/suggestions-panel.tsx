"use client"

/**
 * SuggestionsPanel - Displays AI-generated suggestions for Canvas documents
 */

import { useCallback, useEffect, useMemo, useRef } from "react"
import { useTranslations } from "next-intl"
import { Loader2 } from "lucide-react"
import { toast } from "sonner"
import { ScrollArea } from "@/components/ui/scroll-area"
import { useArtifactStore } from "@/stores"
import { flushPendingCanvasEdits } from "@/lib/canvas/pending-edits"
import { applyCanvasSuggestionToContent } from "@/lib/canvas/utils"
import { SuggestionItem } from "./suggestion-item"
import type { CanvasSuggestion } from "@cognia/plugin-contract/types/artifact/artifact"

interface SuggestionsPanelProps {
  documentId: string
  suggestions: CanvasSuggestion[]
  isGenerating?: boolean
  proposalFirst?: boolean
}

export function SuggestionsPanel({
  documentId,
  suggestions,
  isGenerating = false,
  proposalFirst = false,
}: SuggestionsPanelProps) {
  const t = useTranslations("canvas")
  const applySuggestion = useArtifactStore((state) => state.applySuggestion)
  const updateSuggestionStatus = useArtifactStore((state) => state.updateSuggestionStatus)
  const proposeCanvasReview = useArtifactStore((state) => state.proposeCanvasReview)
  const document = useArtifactStore((state) => state.canvasDocuments[documentId])
  const documentRef = useRef(document)
  useEffect(() => {
    documentRef.current = document
  }, [document])

  const pendingSuggestions = useMemo(
    () => suggestions.filter((s) => s.status === "pending"),
    [suggestions]
  )
  const pendingSuggestionsRef = useRef(pendingSuggestions)
  useEffect(() => {
    pendingSuggestionsRef.current = pendingSuggestions
  }, [pendingSuggestions])

  const handleApply = useCallback(
    (id: string) => {
      const suggestion = pendingSuggestionsRef.current.find((s) => s.id === id)
      if (!suggestion) return
      flushPendingCanvasEdits(documentId)
      const liveDoc =
        useArtifactStore.getState?.()?.canvasDocuments?.[documentId] ?? documentRef.current
      if (!proposalFirst || !liveDoc) {
        applySuggestion(documentId, suggestion.id)
        return
      }
      const proposedContent = applyCanvasSuggestionToContent(liveDoc.content, suggestion)
      if (proposedContent === null) {
        toast.warning(t("suggestionOutdated"))
        return
      }
      proposeCanvasReview(documentId, proposedContent, {
        requestId: suggestion.id,
        actionType: "improve",
        baselineContent: liveDoc.content,
        sourceSuggestionId: suggestion.id,
      })
    },
    [applySuggestion, documentId, proposalFirst, proposeCanvasReview, t]
  )

  const handleReject = useCallback(
    (id: string) => updateSuggestionStatus(documentId, id, "rejected"),
    [documentId, updateSuggestionStatus]
  )

  if (pendingSuggestions.length === 0 && !isGenerating) return null

  return (
    <div className="border-t">
      <div className="px-4 py-2 text-sm font-medium flex items-center gap-2">
        {isGenerating ? (
          <>
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            {t("generatingSuggestions")}
          </>
        ) : (
          <>
            {t("aiSuggestions")} ({pendingSuggestions.length})
          </>
        )}
      </div>
      <ScrollArea className="max-h-[200px]">
        <div className="space-y-2 px-4 pb-4">
          {pendingSuggestions.map((suggestion) => (
            <SuggestionItem
              key={suggestion.id}
              suggestion={suggestion}
              onApply={handleApply}
              onReject={handleReject}
            />
          ))}
        </div>
      </ScrollArea>
    </div>
  )
}
