"use client"

import { useState } from "react"
import {
  CheckSquare,
  Download,
  FileText,
  FolderOutput,
  Gavel,
  Loader2,
  Mail,
  Sparkles,
} from "lucide-react"
import { usePluginTranslations } from "@cognia/plugin-sdk/api/i18n"
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  CopyFeedbackIcon,
  Separator,
  useCopy,
} from "@cognia/plugin-ui"
import { PLUGIN_ID } from "../env"
import { detectPluginLocale } from "./locale"
import type { MeetingRuntime } from "../runtime"
import type { ArtifactKind, MeetingArtifact, MeetingSession } from "../types"

interface ArtifactPanelProps {
  runtime: MeetingRuntime
  session: MeetingSession
  artifacts: readonly MeetingArtifact[] | undefined
  onJumpToSegment: (segmentId: string) => void
  onSaveWorkspaceArtifact?: () => Promise<void>
  onDownloadMarkdown?: () => Promise<void>
}

const LENS_BUTTONS: ReadonlyArray<{
  kind: ArtifactKind
  labelKey: string
  icon: typeof Sparkles
  primary?: boolean
}> = [
  { kind: "summary", labelKey: "artifact.generateSummary", icon: Sparkles, primary: true },
  { kind: "action-items", labelKey: "artifact.generateActionItems", icon: CheckSquare },
  { kind: "decisions", labelKey: "artifact.generateDecisions", icon: Gavel },
  { kind: "follow-up-draft", labelKey: "artifact.generateFollowUp", icon: Mail },
]

function ArtifactCard({
  artifact,
  onJumpToSegment,
}: {
  artifact: MeetingArtifact
  onJumpToSegment: (segmentId: string) => void
}) {
  const t = usePluginTranslations(PLUGIN_ID)
  const { copied, copy } = useCopy()

  return (
    <Card className="shadow-none">
      <CardHeader className="pb-2">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <CardTitle className="text-xs font-semibold">{artifact.title}</CardTitle>
            <CardDescription className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px]">
              <Badge variant="outline" className="text-[10px]">
                {t("artifact.privateBadge")}
              </Badge>
              <Badge variant="secondary" className="text-[10px]">
                {t(`artifact.kind.${artifact.kind}`)}
              </Badge>
              <span className="tabular-nums">
                {t("artifact.coverageMeta", {
                  segments: artifact.coverageSummary.segmentCount,
                  gaps: artifact.coverageSummary.gapCount,
                })}
              </span>
              {artifact.model && <span>· {artifact.model}</span>}
            </CardDescription>
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 px-2 text-xs"
            onClick={() => void copy(artifact.markdown)}
          >
            <CopyFeedbackIcon copied={copied} className="size-3.5" />
            {copied ? t("actions.copied") : t("actions.copy")}
          </Button>
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-2.5">
        {artifact.coverageSummary.partialReasons.length > 0 && (
          <Alert>
            <AlertTitle className="text-xs">{t("artifact.partialTitle")}</AlertTitle>
            <AlertDescription className="text-[11px]">
              {artifact.coverageSummary.partialReasons.join(", ")}
            </AlertDescription>
          </Alert>
        )}

        <div className="whitespace-pre-wrap break-words rounded-lg bg-muted/40 p-3 text-xs leading-relaxed">
          {artifact.markdown}
        </div>

        {artifact.citations.length > 0 && (
          <>
            <Separator />
            <div className="flex flex-col gap-1.5">
              <span className="text-[11px] font-medium text-muted-foreground">
                {t("artifact.citationsTitle", { count: artifact.citations.length })}
              </span>
              <div className="flex flex-wrap gap-1">
                {artifact.citations.map((citation) => (
                  <Button
                    key={citation.segmentId}
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-6 px-2 text-[10px]"
                    onClick={() => onJumpToSegment(citation.segmentId)}
                  >
                    {citation.speaker}
                    {citation.timeLabel ? ` @ ${citation.timeLabel}` : ""}
                  </Button>
                ))}
              </div>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  )
}

export function ArtifactPanel({
  runtime,
  session,
  artifacts,
  onJumpToSegment,
  onSaveWorkspaceArtifact,
  onDownloadMarkdown,
}: ArtifactPanelProps) {
  const t = usePluginTranslations(PLUGIN_ID)
  const [generatingKind, setGeneratingKind] = useState<ArtifactKind | null>(null)
  const [exporting, setExporting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const handleGenerate = async (kind: ArtifactKind) => {
    setGeneratingKind(kind)
    setError(null)
    try {
      await runtime.generateSummary(session.id, { kind, locale: detectPluginLocale(), force: true })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setGeneratingKind(null)
    }
  }

  const handleExport = async (fn?: () => Promise<void>) => {
    if (!fn) return
    setExporting(true)
    setError(null)
    try {
      await fn()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setExporting(false)
    }
  }

  return (
    <div className="flex flex-col gap-3">
      {/* 4 AI Lenses */}
      <div className="grid grid-cols-2 gap-1.5">
        {LENS_BUTTONS.map(({ kind, labelKey, icon: Icon, primary }) => (
          <Button
            key={kind}
            type="button"
            size="sm"
            variant={primary ? "default" : "outline"}
            className="h-8 justify-start gap-1.5 text-xs"
            disabled={generatingKind !== null || session.coverage.segmentCount === 0}
            onClick={() => void handleGenerate(kind)}
          >
            {generatingKind === kind ? (
              <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Icon className="size-3.5 shrink-0" aria-hidden="true" />
            )}
            <span className="truncate">{t(labelKey)}</span>
          </Button>
        ))}
      </div>

      {/* Export Bar */}
      {(onSaveWorkspaceArtifact || onDownloadMarkdown) && (
        <div className="flex flex-wrap items-center gap-1.5">
          {onSaveWorkspaceArtifact && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="h-7 gap-1 px-2.5 text-[11px]"
              disabled={exporting}
              onClick={() => void handleExport(onSaveWorkspaceArtifact)}
            >
              <FolderOutput className="size-3" aria-hidden="true" />
              {t("export.saveArtifact")}
            </Button>
          )}
          {onDownloadMarkdown && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 gap-1 px-2.5 text-[11px]"
              disabled={exporting}
              onClick={() => void handleExport(onDownloadMarkdown)}
            >
              <Download className="size-3" aria-hidden="true" />
              {t("export.downloadMarkdown")}
            </Button>
          )}
        </div>
      )}

      {error && (
        <Alert variant="destructive">
          <AlertTitle className="text-xs">{t("errors.title")}</AlertTitle>
          <AlertDescription className="text-xs">{error}</AlertDescription>
        </Alert>
      )}

      {artifacts === undefined ? (
        <p className="text-xs text-muted-foreground">{t("ui.loading")}</p>
      ) : artifacts.length === 0 ? (
        <div className="flex flex-col items-center gap-1.5 rounded-lg border border-dashed p-5 text-center text-xs text-muted-foreground">
          <FileText className="size-4" aria-hidden="true" />
          <span>{t("artifact.empty")}</span>
        </div>
      ) : (
        <div className="flex flex-col gap-2.5">
          {artifacts.map((artifact) => (
            <ArtifactCard key={artifact.id} artifact={artifact} onJumpToSegment={onJumpToSegment} />
          ))}
        </div>
      )}
    </div>
  )
}
