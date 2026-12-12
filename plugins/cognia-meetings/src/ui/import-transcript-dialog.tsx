"use client"

import { useMemo, useState, type ChangeEvent, type FormEvent } from "react"
import { FileInput, Upload } from "lucide-react"
import { usePluginTranslations } from "@cognia/plugin-sdk/api/i18n"
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea,
} from "@cognia/plugin-ui"
import { PLUGIN_ID } from "../env"
import { PROVIDER_CAPABILITIES } from "../providers"
import type { MeetingRuntime } from "../runtime"
import { parseImportedTranscript } from "../transcript-import"
import type { MeetingProviderId, MeetingSession } from "../types"

interface ImportTranscriptDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  runtime: MeetingRuntime
  onImported: (session: MeetingSession) => void
}

export function ImportTranscriptDialog({
  open,
  onOpenChange,
  runtime,
  onImported,
}: ImportTranscriptDialogProps) {
  const t = usePluginTranslations(PLUGIN_ID)
  const [title, setTitle] = useState("")
  const [provider, setProvider] = useState<MeetingProviderId>("feishu")
  const [sourceLabel, setSourceLabel] = useState("")
  const [rawText, setRawText] = useState("")
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const preview = useMemo(() => {
    if (!rawText.trim()) return null
    try {
      return { ok: true as const, parsed: parseImportedTranscript(rawText) }
    } catch (err) {
      return { ok: false as const, message: err instanceof Error ? err.message : String(err) }
    }
  }, [rawText])

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    if (!file) return
    if (!title.trim()) {
      setTitle(file.name.replace(/\.(vtt|srt|txt|md)$/i, ""))
    }
    setSourceLabel(file.name)
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === "string") setRawText(reader.result)
    }
    reader.readAsText(file)
  }

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    if (!title.trim() || !rawText.trim()) return
    setSubmitting(true)
    setError(null)
    try {
      const res = await runtime.importTranscriptSession({
        title,
        provider,
        rawText,
        sourceLabel: sourceLabel || undefined,
      })
      setTitle("")
      setSourceLabel("")
      setRawText("")
      onImported(res.session)
      onOpenChange(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg" closeLabel={t("actions.close")}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-1.5 text-sm">
            <FileInput className="size-4" aria-hidden="true" />
            {t("import.title")}
          </DialogTitle>
          <DialogDescription className="text-xs">{t("import.description")}</DialogDescription>
        </DialogHeader>

        <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-3">
          {error && (
            <Alert variant="destructive">
              <AlertDescription className="text-xs">{error}</AlertDescription>
            </Alert>
          )}

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="import-title" className="text-xs">
                {t("import.titleLabel")}
              </Label>
              <Input
                id="import-title"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={t("import.titlePlaceholder")}
                required
                className="text-xs"
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="import-provider" className="text-xs">
                {t("import.providerLabel")}
              </Label>
              <Select value={provider} onValueChange={(v) => setProvider(v as MeetingProviderId)}>
                <SelectTrigger id="import-provider" className="text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {PROVIDER_CAPABILITIES.map((cap) => (
                    <SelectItem key={cap.provider} value={cap.provider} className="text-xs">
                      {t(cap.labelKey)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="flex items-center justify-between gap-2">
            <Label htmlFor="import-raw-text" className="text-xs">
              {t("import.contentLabel")}
            </Label>
            <Label
              htmlFor="import-file-input"
              className="inline-flex cursor-pointer items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium hover:bg-accent"
            >
              <Upload className="size-3" aria-hidden="true" />
              {t("import.uploadFile")}
              <input
                id="import-file-input"
                type="file"
                accept=".vtt,.srt,.txt,.md"
                onChange={handleFileChange}
                className="sr-only"
              />
            </Label>
          </div>

          <Textarea
            id="import-raw-text"
            value={rawText}
            onChange={(e) => setRawText(e.target.value)}
            placeholder={t("import.contentPlaceholder")}
            rows={7}
            required
            className="font-mono text-xs"
          />

          {preview &&
            (preview.ok ? (
              <div className="flex flex-wrap items-center gap-1.5 rounded-md bg-muted/40 px-2.5 py-1.5 text-[11px]">
                <Badge variant="secondary" className="text-[10px]">
                  {preview.parsed.format.toUpperCase()}
                </Badge>
                <span className="tabular-nums text-muted-foreground">
                  {t("import.previewStats", {
                    segments: preview.parsed.items.length,
                    speakers: preview.parsed.speakerCount,
                  })}
                </span>
              </div>
            ) : (
              <p className="text-xs text-destructive">{preview.message}</p>
            ))}

          <p className="text-[11px] text-muted-foreground">{t("import.provenanceNotice")}</p>

          <DialogFooter className="gap-1.5" closeLabel={t("actions.close")}>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onOpenChange(false)}
              disabled={submitting}
            >
              {t("actions.cancel")}
            </Button>
            <Button type="submit" size="sm" disabled={submitting || !title.trim() || !preview?.ok}>
              {submitting ? t("import.importing") : t("import.submit")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
