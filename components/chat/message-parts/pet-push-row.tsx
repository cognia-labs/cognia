"use client"

// The start of a turn the pet began itself (ADR-0273 §9): a grey line saying
// what it is, in place of the prompt behind it. The line opens the settings
// that govern these messages. When the pet offers to watch a topic, the answer
// is given here.

import { useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { useMessageRenderContext } from "@/components/chat/message-render-context"
import { Button } from "@/components/ui/button"
import { loadPort } from "@/lib/modules/ports"
import type { PetCompanionPort } from "@/types/modules/ports/pet-companion"
import type { PetPushMarker, PetTopicStanding } from "@/types/pet/push"

/** The pet's answers to its rows: the surface's own, or the pet module's port. */
export function usePetCompanion(): () => Promise<PetCompanionPort | null> {
  const { petCompanion } = useMessageRenderContext()
  return async () => petCompanion ?? (await loadPort("pet-companion"))
}

export function PetPushRow({ push }: { push: PetPushMarker }) {
  const t = useTranslations("chat.petPush")
  const companion = usePetCompanion()
  const label = push.topic
    ? t(`kind.${push.kind}Topic`, { topic: push.topic })
    : t(`kind.${push.kind}`)

  return (
    <div
      className="flex flex-wrap items-center justify-center gap-x-2 gap-y-1 py-1.5 text-center text-xs text-muted-foreground"
      data-testid="pet-push-row"
      data-kind={push.kind}
    >
      <button
        type="button"
        className="rounded px-1 text-pretty hover:text-foreground hover:underline"
        title={t("openSettings")}
        onClick={() => void companion().then((pet) => pet?.openSettings("pushes"))}
      >
        {label}
      </button>
      {push.kind === "offer" && push.topic ? <TopicAnswer topic={push.topic} /> : null}
    </div>
  )
}

function TopicAnswer({ topic }: { topic: string }) {
  const t = useTranslations("chat.petPush.offer")
  const companion = usePetCompanion()
  const [standing, setStanding] = useState<PetTopicStanding | null>(null)
  const [answering, setAnswering] = useState(false)

  // The list can change elsewhere (Settings, the pet card's other window), so
  // it is read again whenever the person comes back to this window.
  useEffect(() => {
    let current = true
    const read = () =>
      void companion()
        .then((pet) => pet?.topicStanding(topic))
        .then((next) => {
          if (current && next) setStanding(next)
        })
        .catch((error: unknown) => console.warn("the pet's watch list could not be read", error))
    read()
    window.addEventListener("focus", read)
    return () => {
      current = false
      window.removeEventListener("focus", read)
    }
    // `companion` is a fresh closure per render over the same source.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [topic])

  const answer = async (watch: boolean) => {
    setAnswering(true)
    try {
      const pet = await companion()
      if (pet) setStanding(await pet.answerTopic(topic, watch))
    } catch {
      toast.error(t("failed"))
    } finally {
      setAnswering(false)
    }
  }

  if (standing === null) return null
  if (standing === "watching" || standing === "declined") {
    return <span role="status">{t(standing)}</span>
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      {standing === "full" ? (
        <>
          <span role="status">{t("full")}</span>
          <Button
            size="sm"
            variant="outline"
            className="h-6 px-2 text-xs"
            onClick={() => void companion().then((pet) => pet?.openSettings("pushes"))}
          >
            {t("manage")}
          </Button>
        </>
      ) : (
        <Button
          size="sm"
          variant="outline"
          className="h-6 px-2 text-xs"
          disabled={answering}
          onClick={() => void answer(true)}
        >
          {t("watch")}
        </Button>
      )}
      <Button
        size="sm"
        variant="ghost"
        className="h-6 px-2 text-xs"
        disabled={answering}
        onClick={() => void answer(false)}
      >
        {t("decline")}
      </Button>
    </span>
  )
}
