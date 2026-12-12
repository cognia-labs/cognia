"use client"

import { useEffect, useRef, useState, type FormEvent } from "react"
import { Loader2, Send, Sparkles } from "lucide-react"
import { usePluginTranslations } from "@cognia/plugin-sdk/api/i18n"
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  CopyFeedbackIcon,
  Input,
  Separator,
  useCopy,
} from "@cognia/plugin-ui"
import { ASK_MEETING_RECIPES, recipeQuestionText, type AskRecipeId } from "../ask"
import { PLUGIN_ID } from "../env"
import type { MeetingRuntime } from "../runtime"
import type { AskMeetingAnswer, MeetingSession } from "../types"
import { detectPluginLocale } from "./locale"

interface AskPanelProps {
  runtime: MeetingRuntime
  session: MeetingSession
  onJumpToSegment: (segmentId: string) => void
}

function CopyAnswerButton({ text }: { text: string }) {
  const t = usePluginTranslations(PLUGIN_ID)
  const { copied, copy } = useCopy()
  return (
    <Button
      type="button"
      size="sm"
      variant="ghost"
      className="h-6 w-6 p-0 text-muted-foreground hover:text-foreground"
      aria-label={copied ? t("actions.copied") : t("actions.copy")}
      onClick={() => void copy(text)}
    >
      <CopyFeedbackIcon copied={copied} className="size-3" />
    </Button>
  )
}

export function AskPanel({ runtime, session, onJumpToSegment }: AskPanelProps) {
  const t = usePluginTranslations(PLUGIN_ID)
  const [question, setQuestion] = useState("")
  const [asking, setAsking] = useState(false)
  const [streamingQuestion, setStreamingQuestion] = useState<string | null>(null)
  const [streamingText, setStreamingText] = useState("")
  const [history, setHistory] = useState<AskMeetingAnswer[]>([])
  const [error, setError] = useState<string | null>(null)
  const abortRef = useRef<AbortController | null>(null)

  // Answers belong to one meeting: switching sessions starts with an empty
  // history (adjusted while rendering, so the old answers never paint).
  const [answeredSessionId, setAnsweredSessionId] = useState(session.id)
  if (answeredSessionId !== session.id) {
    setAnsweredSessionId(session.id)
    setHistory([])
    setStreamingText("")
    setStreamingQuestion(null)
    setError(null)
  }

  // A question still streaming for the previous session (or on unmount) is aborted.
  useEffect(() => {
    return () => {
      abortRef.current?.abort()
    }
  }, [session.id])

  const hasContent = session.coverage.segmentCount > 0 || Boolean(session.notes?.trim())

  const submitQuestion = async (promptText: string, recentWindowMs?: number) => {
    const trimmed = promptText.trim()
    if (!trimmed || asking) return
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller

    setAsking(true)
    setError(null)
    setStreamingQuestion(trimmed)
    setStreamingText("")
    try {
      const locale = detectPluginLocale()
      const result = await runtime.askMeeting(session.id, trimmed, {
        locale,
        recentWindowMs,
        signal: controller.signal,
        onDelta: (soFar) => setStreamingText(soFar),
      })
      setHistory((prev) => [result, ...prev])
      setStreamingQuestion(null)
      setStreamingText("")
    } catch (err) {
      if (!controller.signal.aborted) {
        setError(err instanceof Error ? err.message : String(err))
      }
      setStreamingQuestion(null)
      setStreamingText("")
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null
      }
      setAsking(false)
    }
  }

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const current = question
    setQuestion("")
    await submitQuestion(current)
  }

  const handleRecipe = (id: AskRecipeId, recentWindowMs?: number) => {
    const locale = detectPluginLocale()
    void submitQuestion(recipeQuestionText(id, locale), recentWindowMs)
  }

  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex flex-col gap-1">
        <div className="flex items-center gap-1.5 text-xs font-medium">
          <Sparkles className="size-3.5 text-primary" aria-hidden="true" />
          <span>{t("ask.title")}</span>
        </div>
        <p className="text-[11px] text-muted-foreground">{t("ask.description")}</p>
      </div>

      {/* Quick recipe chips (Catch-Me-Up 5m, Decisions, Open Questions, 3-Bullet Recap) */}
      <div className="flex flex-wrap gap-1.5">
        {ASK_MEETING_RECIPES.map((recipe) => (
          <Button
            key={recipe.id}
            type="button"
            size="sm"
            variant={recipe.id === "catch-up" ? "secondary" : "outline"}
            className="h-7 px-2 text-[11px]"
            disabled={asking || !hasContent}
            onClick={() =>
              handleRecipe(
                recipe.id,
                "recentWindowMs" in recipe ? recipe.recentWindowMs : undefined
              )
            }
          >
            {t(recipe.labelKey)}
          </Button>
        ))}
      </div>

      {/* Freeform question composer */}
      <form onSubmit={(e) => void handleSubmit(e)} className="flex items-center gap-1.5">
        <Input
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          placeholder={t("ask.placeholder")}
          aria-label={t("ask.placeholder")}
          disabled={asking || !hasContent}
          className="h-8 flex-1 text-xs"
        />
        <Button
          type="submit"
          size="sm"
          className="h-8 shrink-0 gap-1 px-2.5 text-xs"
          disabled={asking || !hasContent || !question.trim()}
        >
          {asking ? (
            <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <Send className="size-3.5" aria-hidden="true" />
          )}
          <span>{t("ask.send")}</span>
        </Button>
      </form>

      {error && (
        <Alert variant="destructive">
          <AlertTitle className="text-xs">{t("errors.title")}</AlertTitle>
          <AlertDescription className="text-xs">{error}</AlertDescription>
        </Alert>
      )}

      {!hasContent && (
        <div className="rounded-lg border border-dashed p-4 text-center text-xs text-muted-foreground">
          {t("ask.noContent")}
        </div>
      )}

      {/* Active streaming reply */}
      {streamingQuestion && (
        <Card className="border-primary/40 shadow-none">
          <CardContent className="flex flex-col gap-2 p-2.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-foreground">{streamingQuestion}</span>
              <Badge variant="secondary" className="shrink-0 text-[10px]">
                {t("ask.thinking")}
              </Badge>
            </div>
            <div className="whitespace-pre-wrap break-words leading-relaxed text-foreground/90">
              {streamingText || "…"}
            </div>
          </CardContent>
        </Card>
      )}

      {/* Answered Q&A cards */}
      {history.length === 0 && !streamingQuestion && hasContent && (
        <div className="rounded-lg border border-dashed p-4 text-center text-xs text-muted-foreground">
          {t("ask.empty")}
        </div>
      )}

      {history.map((item, idx) => (
        <Card key={`${item.answeredAt}-${idx}`} className="shadow-none">
          <CardContent className="flex flex-col gap-2 p-2.5 text-xs">
            <div className="flex items-start justify-between gap-1.5">
              <span className="font-medium text-foreground">{item.question}</span>
              <CopyAnswerButton text={item.answer} />
            </div>
            <div className="whitespace-pre-wrap break-words leading-relaxed text-foreground/90">
              {item.answer}
            </div>
            {item.citations.length > 0 && (
              <>
                <Separator />
                <div className="flex flex-col gap-1">
                  <span className="text-[10px] font-medium text-muted-foreground">
                    {t("ask.citations", { count: item.citations.length })}
                  </span>
                  <div className="flex flex-wrap gap-1">
                    {item.citations.map((cit) => (
                      <Button
                        key={cit.segmentId}
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-6 px-2 text-[10px]"
                        onClick={() => onJumpToSegment(cit.segmentId)}
                      >
                        {cit.speaker}
                        {cit.timeLabel ? ` @ ${cit.timeLabel}` : ""}
                      </Button>
                    ))}
                  </div>
                </div>
              </>
            )}
          </CardContent>
        </Card>
      ))}
    </div>
  )
}
