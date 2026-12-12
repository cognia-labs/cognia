"use client"

import { useState, type FormEvent } from "react"
import { Bot, ChevronDown } from "lucide-react"
import { usePluginTranslations } from "@cognia/plugin-sdk/api/i18n"
import {
  Alert,
  AlertDescription,
  Button,
  Checkbox,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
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
  cn,
} from "@cognia/plugin-ui"
import { PLUGIN_ID } from "../env"
import type { BotConnectionSummary } from "../feishu-connection"
import { parseMeetingInputOrInvitation } from "../invite-parser"
import type { MeetingRuntime } from "../runtime"
import type { MeetingSession } from "../types"

interface CreateSessionDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  runtime: MeetingRuntime
  connections: readonly BotConnectionSummary[]
  initialTarget?: string
  initialTopic?: string
  initialPassword?: string
  onCreated: (session: MeetingSession) => void
}

export function CreateSessionDialog({
  open,
  onOpenChange,
  runtime,
  connections,
  initialTarget,
  initialTopic,
  initialPassword,
  onCreated,
}: CreateSessionDialogProps) {
  const t = usePluginTranslations(PLUGIN_ID)
  const connectedBots = connections.filter((c) => c.status === "connected")
  const [connectionRef, setConnectionRef] = useState<string>(connectedBots[0]?.ref ?? "")
  const [target, setTarget] = useState(initialTarget ?? "")
  const [topic, setTopic] = useState(initialTopic ?? "")
  const [password, setPassword] = useState(initialPassword ?? "")
  const [readbackUserOpenId, setReadbackUserOpenId] = useState("")
  const [deadlineMinutes, setDeadlineMinutes] = useState("120")
  const [advancedOpen, setAdvancedOpen] = useState(Boolean(initialPassword))
  const [joinImmediately, setJoinImmediately] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Opening the dialog, or new prefill values while it is open (a pasted
  // invitation), fills the form from them; adjusted while rendering.
  const [prefill, setPrefill] = useState({ open, initialTarget, initialTopic, initialPassword })
  if (
    prefill.open !== open ||
    prefill.initialTarget !== initialTarget ||
    prefill.initialTopic !== initialTopic ||
    prefill.initialPassword !== initialPassword
  ) {
    setPrefill({ open, initialTarget, initialTopic, initialPassword })
    if (open) {
      if (initialTarget !== undefined) setTarget(initialTarget)
      if (initialTopic !== undefined) setTopic(initialTopic)
      if (initialPassword !== undefined) {
        setPassword(initialPassword)
        if (initialPassword) setAdvancedOpen(true)
      }
    }
  }

  const effectiveRef = connectionRef || connectedBots[0]?.ref || ""

  const handleTargetChange = (value: string) => {
    setTarget(value)
    if (value.includes("\n")) {
      try {
        const invite = parseMeetingInputOrInvitation(value)
        if (!topic.trim() && invite.topic) setTopic(invite.topic)
        if (!password.trim() && invite.transientPassword) {
          setPassword(invite.transientPassword)
          setAdvancedOpen(true)
        }
      } catch {
        // Ignore partial paste
      }
    }
  }

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    if (!effectiveRef) {
      setError(t("create.error.noBotConnection"))
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      const created = await runtime.createBotSession({
        target,
        connectionRef: effectiveRef,
        topic: topic || undefined,
        password: password || undefined,
        readbackUserOpenId: readbackUserOpenId || undefined,
        deadlineMinutes: Number(deadlineMinutes) || undefined,
      })
      const finalSession = joinImmediately
        ? (
            await runtime.joinSession(created.id, {
              expectedControlRevision: created.controlRevision,
            })
          ).session
        : created
      setTarget("")
      setTopic("")
      setPassword("")
      onCreated(finalSession)
      onOpenChange(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md" closeLabel={t("actions.close")}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-1.5 text-sm">
            <Bot className="size-4" aria-hidden="true" />
            {t("create.title")}
          </DialogTitle>
          <DialogDescription className="text-xs">{t("create.description")}</DialogDescription>
        </DialogHeader>

        <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-3">
          {error && (
            <Alert variant="destructive">
              <AlertDescription className="text-xs">{error}</AlertDescription>
            </Alert>
          )}

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="meeting-bot-select" className="text-xs">
              {t("create.botLabel")}
            </Label>
            {connectedBots.length === 0 ? (
              <p className="rounded-md border border-dashed p-2 text-xs text-muted-foreground">
                {t("create.error.noBotConnection")}
              </p>
            ) : (
              <Select value={effectiveRef} onValueChange={setConnectionRef}>
                <SelectTrigger id="meeting-bot-select" className="text-xs">
                  <SelectValue placeholder={t("create.botPlaceholder")} />
                </SelectTrigger>
                <SelectContent>
                  {connectedBots.map((conn) => (
                    <SelectItem key={conn.ref} value={conn.ref} className="text-xs">
                      {conn.botDisplayName ?? conn.accountLabel} (
                      {conn.issuer.replace("https://", "")})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="meeting-target-input" className="text-xs">
              {t("create.targetLabel")}
            </Label>
            <Input
              id="meeting-target-input"
              value={target}
              onChange={(e) => handleTargetChange(e.target.value)}
              placeholder={t("create.targetPlaceholder")}
              required
              className="text-xs"
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="meeting-topic-input" className="text-xs">
              {t("create.topicLabel")}
            </Label>
            <Input
              id="meeting-topic-input"
              value={topic}
              onChange={(e) => setTopic(e.target.value)}
              placeholder={t("create.topicPlaceholder")}
              className="text-xs"
            />
          </div>

          <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen}>
            <CollapsibleTrigger asChild>
              <button
                type="button"
                className="flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
              >
                <ChevronDown
                  className={cn("size-3.5 transition-transform", advancedOpen && "rotate-180")}
                  aria-hidden="true"
                />
                {t("create.advancedOptions")}
              </button>
            </CollapsibleTrigger>
            <CollapsibleContent className="mt-2 flex flex-col gap-2 rounded-lg border bg-muted/30 p-2.5">
              <div className="grid grid-cols-2 gap-2">
                <div className="flex flex-col gap-1">
                  <Label htmlFor="meeting-pin-input" className="text-xs">
                    {t("create.pinLabel")}
                  </Label>
                  <Input
                    id="meeting-pin-input"
                    type="password"
                    autoComplete="off"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder={t("create.pinPlaceholder")}
                    maxLength={12}
                    className="h-8 text-xs"
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <Label htmlFor="meeting-deadline-input" className="text-xs">
                    {t("create.deadlineLabel")}
                  </Label>
                  <Input
                    id="meeting-deadline-input"
                    type="number"
                    min={5}
                    max={480}
                    value={deadlineMinutes}
                    onChange={(e) => setDeadlineMinutes(e.target.value)}
                    className="h-8 text-xs"
                  />
                </div>
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="meeting-readback-user" className="text-xs">
                  {t("create.readbackUserLabel")}
                </Label>
                <Input
                  id="meeting-readback-user"
                  value={readbackUserOpenId}
                  onChange={(e) => setReadbackUserOpenId(e.target.value)}
                  placeholder="ou_..."
                  className="h-8 text-xs"
                />
              </div>
            </CollapsibleContent>
          </Collapsible>

          <p className="rounded-md bg-muted/50 p-2 text-[11px] leading-relaxed text-muted-foreground">
            {t("create.disclosureNotice")}
          </p>

          <DialogFooter className="gap-1.5 sm:justify-between" closeLabel={t("actions.close")}>
            <div className="flex items-center gap-1.5">
              <Checkbox
                id="meeting-join-immediately"
                checked={joinImmediately}
                onCheckedChange={(checked) => setJoinImmediately(checked === true)}
              />
              <Label
                htmlFor="meeting-join-immediately"
                className="text-xs font-normal text-muted-foreground"
              >
                {t("create.joinImmediately")}
              </Label>
            </div>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => onOpenChange(false)}
                disabled={submitting}
              >
                {t("actions.cancel")}
              </Button>
              <Button
                type="submit"
                size="sm"
                disabled={submitting || !effectiveRef || !target.trim()}
              >
                {submitting
                  ? t("create.submitting")
                  : joinImmediately
                    ? t("create.prepareAndJoin")
                    : t("create.prepareOnly")}
              </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
