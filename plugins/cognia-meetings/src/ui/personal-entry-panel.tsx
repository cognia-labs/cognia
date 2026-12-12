"use client"

import { useMemo, useState, type FormEvent } from "react"
import { ExternalLink, ShieldAlert, UserCheck } from "lucide-react"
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
  Input,
  Label,
  Switch,
  useCopy,
} from "@cognia/plugin-ui"
import { PLUGIN_ID } from "../env"
import { parseMeetingInputOrInvitation } from "../invite-parser"
import type { MeetingRuntime } from "../runtime"
import type { MeetingSession } from "../types"

interface PersonalEntryPanelProps {
  runtime: MeetingRuntime
  onOpened: (session: MeetingSession) => void
}

export function PersonalEntryPanel({ runtime, onOpened }: PersonalEntryPanelProps) {
  const t = usePluginTranslations(PLUGIN_ID)
  const [target, setTarget] = useState("")
  const [topic, setTopic] = useState("")
  const [preferDeepLink, setPreferDeepLink] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [lastResult, setLastResult] = useState<{
    session: MeetingSession
    dispatched: boolean
    launchedUrl: string
    hasEmbeddedPasswordHint: boolean
  } | null>(null)
  const { copied, copy } = useCopy()

  const preview = useMemo(() => {
    const trimmed = target.trim()
    if (!trimmed) return null
    try {
      const invite = parseMeetingInputOrInvitation(trimmed)
      return { ok: true as const, parsed: invite.link, topic: invite.topic }
    } catch (err) {
      return { ok: false as const, message: err instanceof Error ? err.message : String(err) }
    }
  }, [target])

  const handleOpen = async (event: FormEvent) => {
    event.preventDefault()
    if (!target.trim()) return
    setSubmitting(true)
    setError(null)
    try {
      const result = await runtime.openPersonalEntry({
        target,
        topic: topic || undefined,
        preferDeepLink,
      })
      setLastResult(result)
      onOpened(result.session)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-1.5 text-sm">
          <UserCheck className="size-4" aria-hidden="true" />
          {t("personal.title")}
        </CardTitle>
        <CardDescription className="text-xs">{t("personal.description")}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {error && (
          <Alert variant="destructive">
            <AlertTitle>{t("errors.title")}</AlertTitle>
            <AlertDescription className="text-xs">{error}</AlertDescription>
          </Alert>
        )}

        <form onSubmit={(e) => void handleOpen(e)} className="flex flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="personal-meeting-target" className="text-xs">
              {t("personal.targetLabel")}
            </Label>
            <Input
              id="personal-meeting-target"
              value={target}
              onChange={(e) => setTarget(e.target.value)}
              placeholder={t("personal.targetPlaceholder")}
              required
              className="text-xs"
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="personal-meeting-topic" className="text-xs">
              {t("personal.topicLabel")}
            </Label>
            <Input
              id="personal-meeting-topic"
              value={topic}
              onChange={(e) => setTopic(e.target.value)}
              placeholder={t("personal.topicPlaceholder")}
              className="text-xs"
            />
          </div>

          <div className="flex items-center justify-between gap-2 rounded-md border p-2">
            <Label htmlFor="personal-deeplink-switch" className="text-xs font-normal">
              {t("personal.preferDeepLink")}
            </Label>
            <Switch
              id="personal-deeplink-switch"
              checked={preferDeepLink}
              onCheckedChange={setPreferDeepLink}
            />
          </div>

          {preview &&
            (preview.ok ? (
              <div className="flex flex-col gap-1 rounded-md border bg-muted/40 p-2.5 text-xs">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="default" className="text-[10px]">
                    {t(`provider.${preview.parsed.provider}`)}
                  </Badge>
                  {preview.parsed.meetingNumber && (
                    <Badge variant="outline" className="text-[10px]">
                      #{preview.parsed.meetingNumber}
                    </Badge>
                  )}
                  <span className="text-[11px] text-muted-foreground">{preview.parsed.host}</span>
                </div>
                {preview.parsed.hasEmbeddedPasswordHint && (
                  <p className="text-[11px] text-amber-600 dark:text-amber-400">
                    {t("personal.passwordStrippedNotice")}
                  </p>
                )}
              </div>
            ) : (
              <Alert variant="destructive">
                <ShieldAlert className="size-3.5" aria-hidden="true" />
                <AlertDescription className="text-xs">{preview.message}</AlertDescription>
              </Alert>
            ))}

          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" size="sm" disabled={submitting || !preview?.ok}>
              <ExternalLink className="size-3.5" aria-hidden="true" />
              {submitting ? t("personal.opening") : t("personal.openButton")}
            </Button>
            {preview?.ok && (preview.parsed.meetingNumber || preview.parsed.officialUrl) && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() =>
                  void copy(preview.parsed.meetingNumber ?? preview.parsed.officialUrl)
                }
              >
                <CopyFeedbackIcon copied={copied} className="size-3.5" />
                {copied ? t("actions.copied") : t("personal.copyTarget")}
              </Button>
            )}
          </div>
        </form>

        <p className="rounded-md bg-muted/50 p-2 text-[11px] text-muted-foreground">
          {t("personal.checklistNotice")}
        </p>

        {lastResult && (
          <Alert>
            <AlertTitle className="text-xs">
              {lastResult.dispatched
                ? t("personal.openedTitle")
                : t("personal.guidedFallbackTitle")}
            </AlertTitle>
            <AlertDescription className="text-xs">
              {lastResult.dispatched ? t("personal.openedBody") : t("personal.guidedFallbackBody")}
            </AlertDescription>
          </Alert>
        )}
      </CardContent>
    </Card>
  )
}
