"use client"

import dynamic from "next/dynamic"
import { useTranslations } from "next-intl"
import { useState } from "react"
import { usePromptInputAttachments } from "@/components/ai-elements/prompt-input"
import { Spinner } from "@/components/ui/spinner"
import { useComposerContextSelections } from "@/stores/chat"
import { useComposerSessionId } from "./composer-session-context"
import type { AttachmentPreviewProps } from "./attachment-preview"
import type { ArtifactSelectionChipsProps } from "./artifact-selection-chips"

// Give each import its own boundary so a new chip cannot hide the focused
// composer or an already interactive sibling while its chunk compiles.
function LoadingChip() {
  const t = useTranslations("common")
  return <Spinner label={t("loading")} />
}

const Preview = dynamic(() => import("./attachment-preview").then((m) => m.AttachmentPreview), {
  loading: LoadingChip,
})
const Selections = dynamic(
  () => import("./artifact-selection-chips").then((m) => m.ArtifactSelectionChips),
  { loading: LoadingChip }
)

// Leave a visited surface mounted so clearing the last chip can still run
// its exit animation, close a preview and restore focus.
function useActivated(active: boolean) {
  const [visited, setVisited] = useState(false)
  if (active && !visited) setVisited(true)
  return active || visited
}

export function AttachmentPreview(props: AttachmentPreviewProps) {
  const { files } = usePromptInputAttachments()
  return useActivated(files.length > 0) ? <Preview {...props} /> : null
}

export function ArtifactSelectionChips(props: ArtifactSelectionChipsProps) {
  const selections = useComposerContextSelections(useComposerSessionId())
  return useActivated(selections.length > 0) ? <Selections {...props} /> : null
}
