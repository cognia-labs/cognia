"use client"

import { useState, type FormEvent } from "react"
import {
  ArrowUpRight,
  Calendar,
  CheckSquare,
  Loader2,
  Plus,
  Sparkles,
  Trash2,
  User,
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
  Checkbox,
  Input,
  Progress,
  cn,
} from "@cognia/plugin-ui"
import { PLUGIN_ID } from "../env"
import type { MeetingRuntime } from "../runtime"
import type { MeetingSession } from "../types"
import { detectPluginLocale } from "./locale"

interface ActionItemsPanelProps {
  runtime: MeetingRuntime
  session: MeetingSession
  onJumpToSegment: (segmentId: string) => void
}

export function ActionItemsPanel({ runtime, session, onJumpToSegment }: ActionItemsPanelProps) {
  const t = usePluginTranslations(PLUGIN_ID)
  const items = session.actionItems ?? []
  const doneCount = items.filter((i) => i.done).length
  const progressPercent = items.length > 0 ? Math.round((doneCount / items.length) * 100) : 0

  const [text, setText] = useState("")
  const [owner, setOwner] = useState("")
  const [dueDate, setDueDate] = useState("")
  const [extracting, setExtracting] = useState(false)
  const [adding, setAdding] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const handleExtract = async () => {
    setExtracting(true)
    setError(null)
    setNotice(null)
    try {
      const res = await runtime.extractActionItems(session.id, {
        locale: detectPluginLocale(),
      })
      setNotice(t("actionItems.extractedNotice", { count: res.added.length }))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setExtracting(false)
    }
  }

  const handleAdd = async (e: FormEvent) => {
    e.preventDefault()
    if (!text.trim()) return
    setAdding(true)
    setError(null)
    setNotice(null)
    try {
      await runtime.addActionItem(session.id, {
        text,
        owner: owner || undefined,
        dueDate: dueDate || undefined,
      })
      setText("")
      setOwner("")
      setDueDate("")
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setAdding(false)
    }
  }

  return (
    <div className="flex flex-col gap-2.5">
      {/* Header + AI Extract */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-medium">
          <CheckSquare className="size-3.5 text-primary" aria-hidden="true" />
          <span>{t("actionItems.title")}</span>
          {items.length > 0 && (
            <Badge variant="secondary" className="text-[10px] tabular-nums">
              {t("actionItems.progress", { done: doneCount, total: items.length })}
            </Badge>
          )}
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 gap-1 px-2 text-[11px]"
          disabled={extracting || session.coverage.segmentCount === 0}
          onClick={() => void handleExtract()}
        >
          {extracting ? (
            <Loader2 className="size-3 animate-spin" aria-hidden="true" />
          ) : (
            <Sparkles className="size-3" aria-hidden="true" />
          )}
          <span>{extracting ? t("actionItems.extracting") : t("actionItems.extract")}</span>
        </Button>
      </div>

      {items.length > 0 && <Progress value={progressPercent} className="h-1.5" />}

      {notice && (
        <Alert>
          <AlertDescription className="text-xs">{notice}</AlertDescription>
        </Alert>
      )}
      {error && (
        <Alert variant="destructive">
          <AlertTitle className="text-xs">{t("errors.title")}</AlertTitle>
          <AlertDescription className="text-xs">{error}</AlertDescription>
        </Alert>
      )}

      {/* Inline manual add form */}
      <form
        onSubmit={(e) => void handleAdd(e)}
        className="flex flex-col gap-1.5 rounded-lg border p-2"
      >
        <div className="flex items-center gap-1.5">
          <Input
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={t("actionItems.addPlaceholder")}
            aria-label={t("actionItems.addPlaceholder")}
            className="h-7 flex-1 text-xs"
          />
          <Button
            type="submit"
            size="sm"
            className="h-7 shrink-0 gap-1 px-2 text-xs"
            disabled={adding || !text.trim()}
          >
            <Plus className="size-3" aria-hidden="true" />
            <span>{t("actionItems.add")}</span>
          </Button>
        </div>
        <div className="grid grid-cols-2 gap-1.5">
          <Input
            value={owner}
            onChange={(e) => setOwner(e.target.value)}
            placeholder={t("actionItems.ownerPlaceholder")}
            aria-label={t("actionItems.ownerPlaceholder")}
            className="h-7 text-[11px]"
          />
          <Input
            value={dueDate}
            onChange={(e) => setDueDate(e.target.value)}
            placeholder={t("actionItems.duePlaceholder")}
            aria-label={t("actionItems.duePlaceholder")}
            className="h-7 text-[11px]"
          />
        </div>
      </form>

      {items.length === 0 ? (
        <div className="rounded-lg border border-dashed p-4 text-center text-xs text-muted-foreground">
          {t("actionItems.empty")}
        </div>
      ) : (
        <div className="flex flex-col gap-1.5">
          {items.map((item) => (
            <Card key={item.id} className="shadow-none">
              <CardContent className="flex items-start gap-2 p-2.5 text-xs">
                <Checkbox
                  id={`action-item-${item.id}`}
                  checked={item.done}
                  onCheckedChange={() => void runtime.toggleActionItem(session.id, item.id)}
                  className="mt-0.5"
                />
                <div className="min-w-0 flex-1">
                  <label
                    htmlFor={`action-item-${item.id}`}
                    className={cn(
                      "block cursor-pointer break-words leading-snug",
                      item.done && "text-muted-foreground line-through"
                    )}
                  >
                    {item.text}
                  </label>
                  {(item.owner || item.dueDate || item.sourceSegmentId) && (
                    <div className="mt-1 flex flex-wrap items-center gap-1">
                      {item.owner && (
                        <Badge variant="outline" className="gap-0.5 text-[10px]">
                          <User className="size-2.5" aria-hidden="true" />
                          {item.owner}
                        </Badge>
                      )}
                      {item.dueDate && (
                        <Badge variant="outline" className="gap-0.5 text-[10px]">
                          <Calendar className="size-2.5" aria-hidden="true" />
                          {item.dueDate}
                        </Badge>
                      )}
                      {item.sourceSegmentId && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-5 gap-0.5 px-1.5 text-[10px] text-primary"
                          onClick={() => onJumpToSegment(item.sourceSegmentId!)}
                        >
                          <span>{t("actionItems.source")}</span>
                          <ArrowUpRight className="size-2.5" aria-hidden="true" />
                        </Button>
                      )}
                    </div>
                  )}
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-6 w-6 shrink-0 p-0 text-muted-foreground hover:text-destructive"
                  aria-label={t("actionItems.delete")}
                  onClick={() => void runtime.deleteActionItem(session.id, item.id)}
                >
                  <Trash2 className="size-3" aria-hidden="true" />
                </Button>
              </CardContent>
            </Card>
          ))}
        </div>
      )}
    </div>
  )
}
