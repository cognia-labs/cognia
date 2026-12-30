"use client"

/**
 * One part of an environment's definition as text: what a person compares when
 * an edit collides, and what a Host's owner reads before approving a change.
 */

import { useTranslations } from "next-intl"

import { FOLLOWS_HOST } from "@/lib/project-environment/runtime-selection"
import type {
  EnvironmentContent,
  EnvironmentField,
} from "@/lib/project-environment/environment-differences"

const LABELS: Record<EnvironmentField, string> = {
  name: "name",
  isEnabled: "enabled",
  setupScript: "setup",
  setupReuse: "setupReuse",
  bootstrapAgent: "bootstrap.title",
  variables: "variables",
  keyringReferences: "secrets",
  actions: "actions",
  runtime: "runtime.title",
  policy: "policy",
}

/** The name each part has in the editor. */
export function useEnvironmentFieldLabel(): (field: EnvironmentField) => string {
  const t = useTranslations("projectEnvironment")
  return (field) => t(LABELS[field])
}

type Script = EnvironmentContent["setupScript"]

/** A script as it would be typed; only a script for one system needs its name. */
function scriptText(script: Script): string {
  const perOs = Object.entries(script.byOs ?? {}).filter(([, text]) => text?.trim())
  return [script.default, ...perOs.map(([os, text]) => `[${os}]\n${text}`)]
    .filter((text) => text.trim())
    .join("\n\n")
}

/** Where it runs, one decision per line. The Host's own names are not known here, so ids stand for them. */
function useRuntimeText(): (runtime: EnvironmentContent["runtime"]) => string {
  const t = useTranslations("projectEnvironment.runtime")
  return (runtime = FOLLOWS_HOST) => {
    const { target, source, isolationMinimum, sizeClassId, lifecycle, bundlePin } = runtime
    const lines: [string, string | undefined][] = [
      [
        t("because.place"),
        target.kind === "provider"
          ? `${t("place.provider")} ${target.providerId}`
          : t(`place.${target.kind}`),
      ],
      [t("isolation"), isolationMinimum && t(`tier.${isolationMinimum}`)],
      [
        t("source"),
        source.kind === "catalog"
          ? source.catalogEntryId
          : source.kind === "devcontainer"
            ? source.path
            : undefined,
      ],
      [t("size"), sizeClassId],
      [t("lifecycle"), lifecycle && t(LIFECYCLE[lifecycle])],
      [t("bundle"), bundlePin && t("bundlePinned", { tag: bundlePin.releaseTag })],
      [
        t("egress"),
        runtime.egressPresetIds && (runtime.egressPresetIds.join(", ") || t("egressNone")),
      ],
    ]
    return lines
      .filter(([, value]) => value)
      .map(([label, value]) => `${label}: ${value}`)
      .join("\n")
  }
}

const LIFECYCLE = { persistent: "lifecyclePersistent", ephemeral: "lifecycleEphemeral" } as const

function fieldText(environment: EnvironmentContent, field: EnvironmentField): string {
  switch (field) {
    case "name":
      return environment.name
    case "setupScript":
      return scriptText(environment.setupScript)
    case "variables":
      return Object.entries(environment.variables)
        .map(([name, value]) => `${name}=${value}`)
        .join("\n")
    case "keyringReferences":
      return environment.keyringReferences
        .map(({ variable, keyringRef }) => `${variable} ← ${keyringRef}`)
        .join("\n")
    case "actions":
      return environment.actions
        .map((action) => `# ${action.name}\n${scriptText(action.script)}`)
        .join("\n\n")
    default: {
      const value = environment[field]
      return value === undefined ? "" : JSON.stringify(value, null, 2)
    }
  }
}

export function EnvironmentFieldValue({
  environment,
  field,
}: {
  environment: EnvironmentContent
  field: EnvironmentField
}) {
  const t = useTranslations("projectEnvironment")
  const runtimeText = useRuntimeText()
  const text =
    field === "isEnabled"
      ? t(environment.isEnabled ? "enabled" : "disabledBadge")
      : field === "runtime"
        ? runtimeText(environment.runtime)
        : fieldText(environment, field)
  return text ? (
    <pre className="max-h-40 overflow-auto rounded bg-muted/60 p-2 font-mono text-[11px] break-words whitespace-pre-wrap text-foreground">
      {text}
    </pre>
  ) : (
    <p className="text-[11px] text-muted-foreground">{t("fieldEmpty")}</p>
  )
}
