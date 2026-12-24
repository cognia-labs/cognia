"use client"

/**
 * What a request between two Bots or Squads asks for (ADR-0278), under its
 * approval: the sender's own words, and the names of what it hands over. The
 * approval's title already says who asks whom.
 */

import { useTranslations } from "next-intl"

import { formatBytes } from "@/lib/storage/usage"

export function peerRequestMaterials(
  detail: Record<string, unknown> | undefined
): { name: string; bytes: number }[] {
  return Array.isArray(detail?.materials)
    ? detail.materials.filter(
        (item): item is { name: string; bytes: number } =>
          typeof item?.name === "string" && typeof item?.bytes === "number"
      )
    : []
}

export function PeerRequestDetail({
  message,
  detail,
}: {
  message?: string
  detail?: Record<string, unknown>
}) {
  const t = useTranslations("agentRuns")
  const materials = peerRequestMaterials(detail)
  return (
    <div className="space-y-1.5 text-xs" data-testid="peer-request-detail">
      {message ? (
        <p className="max-h-60 overflow-y-auto break-words whitespace-pre-wrap">{message}</p>
      ) : null}
      {materials.length > 0 ? (
        <p className="break-words text-muted-foreground">
          {t("peerRequest.materials", {
            names: materials.map(({ name, bytes }) => `${name} (${formatBytes(bytes)})`).join(", "),
          })}
        </p>
      ) : null}
    </div>
  )
}
