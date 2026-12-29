"use client"

/** Which environment this conversation works in, from its next turn on. */

import { useId, useState } from "react"
import { useTranslations } from "next-intl"
import type { ChatSession } from "@cognia/agent-config-types"

import { EnvironmentChoiceSelect } from "@/components/chat/environment-choice-select"
import { Label } from "@/components/ui/label"
import { useProjectEnvironments } from "@/hooks/workspace/use-project-environments"
import { chooseSessionEnvironment } from "@/lib/chat/session-environment-choice"
import type { EnvironmentChoice } from "@cognia/plugin-contract/types/project-environment"

export function SessionEnvironmentChoice({
  session,
  projectId,
  disabled = false,
}: {
  session: Pick<ChatSession, "id" | "executionContext">
  projectId: string
  /** The conversation's Host cannot take a choice now. */
  disabled?: boolean
}) {
  const t = useTranslations("projectEnvironment.sessionChoice")
  const id = useId()
  const { environments, defaultEnvironmentId } = useProjectEnvironments(projectId)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const choose = async (choice: EnvironmentChoice) => {
    setBusy(true)
    setError(null)
    try {
      await chooseSessionEnvironment(session.id, choice)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-1.5" data-testid="session-environment-choice">
      <Label htmlFor={id} className="text-xs">
        {t("label")}
      </Label>
      <EnvironmentChoiceSelect
        id={id}
        environments={environments}
        defaultEnvironmentId={defaultEnvironmentId}
        value={session.executionContext?.environment}
        onChange={(choice) => void choose(choice)}
        disabled={busy || disabled}
        className="w-full"
      />
      <p className="text-[11px] text-muted-foreground">{t("hint")}</p>
      {error ? (
        <p role="alert" className="text-[11px] text-destructive">
          {t(error === "host_state_environment_unavailable" ? "unavailable" : "failed", {
            message: error,
          })}
        </p>
      ) : null}
    </div>
  )
}
