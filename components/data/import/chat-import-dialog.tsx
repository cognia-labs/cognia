"use client"

// Pick a third-party export file (ChatGPT / Claude / Gemini), preview the
// detected conversations, then commit them to the session list.
//
// Pick only — no drag-and-drop. (This said "Drag-or-pick" for a capability that
// was never built: no importer in the app has a drop target.)

import { useState } from "react"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Label } from "@/components/ui/label"
import { Progress } from "@/components/ui/progress"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { useChatImport } from "@/hooks/data/use-chat-import"
import { useProjectStore } from "@/stores/project/project-store"
import { toast } from "sonner"
import {
  getImporterLabel,
  type ChatImportConflictStrategy,
  type ChatImportFormat,
  type ChatImportRejection,
  type ChatImportWarning,
} from "@/lib/data/import-registry"

interface Props {
  trigger: React.ReactNode
  /** Pre-select a platform tile (just affects the dialog copy). */
  defaultPlatform?: "chatgpt" | "claude" | "gemini"
  open?: boolean
  onOpenChange?: (open: boolean) => void
}

const DEFAULT_WORKSPACE_SENTINEL = "__default__"

export function ChatImportDialog({ trigger, defaultPlatform, open, onOpenChange }: Props) {
  const t = useTranslations("import")
  const flow = useChatImport()
  const projects = useProjectStore((s) => s.projects)
  const activeProjectId = useProjectStore((s) => s.activeProjectId)
  const [targetProjectId, setTargetProjectId] = useState<string>(
    activeProjectId ?? DEFAULT_WORKSPACE_SENTINEL
  )
  const [conflictStrategy, setConflictStrategy] = useState<ChatImportConflictStrategy>("skip")

  const onApply = async () => {
    const projectId =
      targetProjectId && targetProjectId !== DEFAULT_WORKSPACE_SENTINEL
        ? targetProjectId
        : undefined
    const counts = await flow.applyAll({ projectId, conflictStrategy })
    if (counts) {
      toast.success(
        counts.skipped > 0
          ? t("summary.successWithSkipped", {
              sessions: counts.sessions,
              messages: counts.messages,
              skipped: counts.skipped,
            })
          : t("summary.success", { sessions: counts.sessions, messages: counts.messages })
      )
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DialogContent className="max-h-[85vh] overflow-y-auto [overflow-wrap:anywhere] sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t("dialog.title")}</DialogTitle>
          <DialogDescription>{t("dialog.description")}</DialogDescription>
        </DialogHeader>

        <div className="min-w-0 space-y-3 py-2">
          {flow.state.status === "idle" && (
            <Card className="space-y-2 p-4 text-center">
              <p className="text-sm text-muted-foreground">{t("dialog.pickPrompt")}</p>
              {defaultPlatform && (
                <p className="text-[11px] text-muted-foreground">
                  {t(`platform.${defaultPlatform}.hint` as never)}
                </p>
              )}
              <Button onClick={() => void flow.pickFile()}>{t("dialog.pickButton")}</Button>
            </Card>
          )}

          {flow.state.status === "loading" && (
            <p className="text-sm italic text-muted-foreground">{t("dialog.loading")}</p>
          )}

          {flow.state.status === "preview" && (
            <Card className="space-y-3 p-3">
              <Label className="text-xs">
                {t("preview.detected", { format: formatLabel(flow.state.format) })}
              </Label>
              <p className="text-sm">
                {t("preview.summary", {
                  sessions: flow.state.conversations.length,
                  messages: flow.state.conversations.reduce((s, c) => s + c.messages.length, 0),
                })}
              </p>
              {(flow.state.warnings ?? []).length > 0 && (
                <ul
                  className="space-y-1 rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-xs text-amber-800 dark:text-amber-200"
                  role="status"
                >
                  {(flow.state.warnings ?? []).map((warning) => (
                    <li key={warning.code}>{warningMessage(warning, t)}</li>
                  ))}
                </ul>
              )}
              <div className="grid gap-2 sm:grid-cols-2">
                {projects.length > 0 && (
                  <div className="space-y-1">
                    <Label className="text-xs">{t("options.targetWorkspace")}</Label>
                    <Select value={targetProjectId} onValueChange={setTargetProjectId}>
                      <SelectTrigger className="h-8 text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={DEFAULT_WORKSPACE_SENTINEL}>
                          {t("options.defaultWorkspace")}
                        </SelectItem>
                        {projects.map((p) => (
                          <SelectItem key={p.id} value={p.id}>
                            {p.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                )}
                <div className="space-y-1">
                  <Label className="text-xs">{t("options.conflictLabel")}</Label>
                  <Select
                    value={conflictStrategy}
                    onValueChange={(v) => setConflictStrategy(v as ChatImportConflictStrategy)}
                  >
                    <SelectTrigger className="h-8 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="skip">{t("options.conflictSkip")}</SelectItem>
                      <SelectItem value="duplicate">{t("options.conflictDuplicate")}</SelectItem>
                      <SelectItem value="overwrite">{t("options.conflictOverwrite")}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <ScrollArea className="h-44 rounded border bg-muted/20 [&_[data-slot=scroll-area-viewport]>div]:!block">
                <ul className="divide-y">
                  {flow.state.conversations.map((c) => (
                    <li key={c.session.id} className="px-3 py-2 text-xs">
                      <p className="truncate font-medium">{c.session.title}</p>
                      <p className="text-muted-foreground">
                        {t("preview.row", { count: c.messages.length })}
                      </p>
                    </li>
                  ))}
                </ul>
              </ScrollArea>
            </Card>
          )}

          {flow.state.status === "applying" && (
            <div className="space-y-2">
              <p className="text-sm italic text-muted-foreground">
                {t("dialog.applyingProgress", {
                  processed: flow.state.progress.processed,
                  total: flow.state.progress.total,
                })}
              </p>
              <Progress
                value={
                  flow.state.progress.total > 0
                    ? Math.round((flow.state.progress.processed / flow.state.progress.total) * 100)
                    : 0
                }
              />
            </div>
          )}

          {flow.state.status === "done" && (
            <Card className="space-y-1 p-3">
              <Label className="text-sm font-medium">{t("summary.title")}</Label>
              <p className="text-xs text-muted-foreground">
                {(flow.state.sessionsSkipped ?? 0) > 0
                  ? t("summary.bodyWithSkipped", {
                      sessions: flow.state.sessionsAdded,
                      messages: flow.state.messagesAdded,
                      skipped: flow.state.sessionsSkipped ?? 0,
                      format: formatLabel(flow.state.format),
                    })
                  : t("summary.body", {
                      sessions: flow.state.sessionsAdded,
                      messages: flow.state.messagesAdded,
                      format: formatLabel(flow.state.format),
                    })}
              </p>
            </Card>
          )}

          {flow.state.status === "error" && (
            <p className="rounded-md border border-destructive/40 bg-destructive/5 p-2 text-xs text-destructive">
              {rejectionMessage(flow.state.rejection, t) ?? flow.state.message}
            </p>
          )}
        </div>

        <DialogFooter>
          {flow.state.status === "preview" && (
            <>
              <Button variant="ghost" onClick={flow.reset}>
                {t("dialog.cancel")}
              </Button>
              <Button onClick={() => void onApply()}>{t("dialog.applyButton")}</Button>
            </>
          )}
          {(flow.state.status === "loading" || flow.state.status === "applying") && (
            <Button variant="ghost" onClick={flow.cancel}>
              {t("dialog.cancel")}
            </Button>
          )}
          {flow.state.status === "done" && (
            <Button variant="outline" onClick={flow.reset}>
              {t("dialog.done")}
            </Button>
          )}
          {flow.state.status === "error" && (
            <Button variant="outline" onClick={flow.reset}>
              {t("dialog.tryAgain")}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** Copy for a typed rejection, or `null` to fall back to the raw error text. */
function rejectionMessage(
  rejection: ChatImportRejection | undefined,
  t: ReturnType<typeof useTranslations<"import">>
): string | null {
  switch (rejection) {
    case "cognia-backup":
      return t("errors.cogniaBackup")
    case "encrypted":
      return t("errors.encrypted")
    case "empty":
      return t("errors.empty")
    case "unrecognized":
      return t("errors.unrecognized")
    default:
      return null
  }
}

function warningMessage(
  warning: ChatImportWarning,
  t: ReturnType<typeof useTranslations<"import">>
): string {
  const count = warning.count ?? 1
  switch (warning.code) {
    case "branches-omitted":
      return t("warnings.branchesOmitted", { count })
    case "non-text-omitted":
      return t("warnings.nonTextOmitted", { count })
    case "inferred-sessions":
      return t("warnings.inferredSessions", { count })
    case "heuristic-roles":
      return t("warnings.heuristicRoles", { count })
    case "missing-media":
      return t("warnings.missingMedia", { count })
    case "empty-conversations-skipped":
      return t("warnings.emptyConversationsSkipped", { count })
    case "invalid-lines-skipped":
      return t("warnings.invalidLinesSkipped", { count })
    case "unsupported-zip-entries":
      return t("warnings.unsupportedZipEntries", { count })
  }
}

function formatLabel(format: ChatImportFormat): string {
  switch (format) {
    case "chatgpt":
      return "ChatGPT"
    case "claude":
      return "Claude"
    case "gemini":
      return "Gemini"
    case "cognia-json":
      return "Cognia (JSON)"
    case "cognia-jsonl":
      return "Cognia (JSONL)"
    case "cognia-zip":
      return "Cognia (ZIP)"
    case "cognia-v3":
      return "Cognia (v3)"
    case "cognia-v1":
      return "Cognia (v1)"
    default:
      return getImporterLabel(format) ?? (format === "unknown" ? "Unknown" : format)
  }
}
