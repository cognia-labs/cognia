"use client"

/**
 * Which environment a conversation works in: the workspace's default, none, or
 * one of its environments. Shared by the welcome composer and the conversation
 * settings, so both offer the same choices in the same words.
 */

import type { ReactNode } from "react"
import { useTranslations } from "next-intl"

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  environmentChoiceKey,
  environmentChoiceOf,
} from "@/lib/project-environment/environment-choice"
import type {
  EnvironmentChoice,
  ProjectEnvironment,
} from "@cognia/plugin-contract/types/project-environment"

export interface EnvironmentChoiceSelectProps {
  /** All environments of the workspace, disabled ones included. */
  environments: readonly ProjectEnvironment[]
  defaultEnvironmentId: string | null
  /** Absent: the workspace's default. */
  value: EnvironmentChoice | undefined
  onChange(choice: EnvironmentChoice): void
  id?: string
  disabled?: boolean
  className?: string
  icon?: ReactNode
  testId?: string
}

export function EnvironmentChoiceSelect({
  environments,
  defaultEnvironmentId,
  value,
  onChange,
  id,
  disabled,
  className,
  icon,
  testId,
}: EnvironmentChoiceSelectProps) {
  const t = useTranslations("chat.empty.contextBar")
  const enabled = environments.filter((environment) => environment.isEnabled)
  const defaultName = environments.find((row) => row.id === defaultEnvironmentId)?.name
  const chosenId = value?.kind === "environment" ? value.environmentId : null
  const unavailable = chosenId !== null && !enabled.some((row) => row.id === chosenId)
  const disabledName = environments.find((row) => row.id === chosenId)?.name
  return (
    <Select
      value={environmentChoiceKey(value)}
      onValueChange={(key) => onChange(environmentChoiceOf(key))}
      disabled={disabled}
    >
      <SelectTrigger
        id={id}
        size="sm"
        className={className}
        aria-label={t("envLabel")}
        data-testid={testId}
      >
        {icon}
        <SelectValue />
      </SelectTrigger>
      <SelectContent align="start">
        <SelectItem value="default">
          {defaultName ? t("envDefaultNamed", { name: defaultName }) : t("envDefault")}
        </SelectItem>
        <SelectItem value="none">{t("envNone")}</SelectItem>
        {enabled.map((environment) => (
          <SelectItem
            key={environment.id}
            value={environmentChoiceKey({ kind: "environment", environmentId: environment.id })}
          >
            {environment.name}
          </SelectItem>
        ))}
        {/* The choice stays what the person made of it, so it is still shown
            when nothing can run in it any more. */}
        {unavailable ? (
          <SelectItem value={environmentChoiceKey(value)} disabled>
            {disabledName ? t("envDisabledNamed", { name: disabledName }) : t("envMissing")}
          </SelectItem>
        ) : null}
      </SelectContent>
    </Select>
  )
}
