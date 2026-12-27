"use client"

import { useTranslations } from "next-intl"

import { Alert, AlertDescription } from "@/components/ui/alert"
import type { GatewaySnapshotProblem } from "@/types/gateway"

/**
 * The provider and routing settings the gateway could not put into service.
 * Everything not listed is in use.
 */
export function SnapshotProblems({ problems }: { problems?: readonly GatewaySnapshotProblem[] }) {
  const t = useTranslations("settings.gateway.snapshotProblems")
  if (!problems?.length) return null
  return (
    <Alert variant="destructive" data-testid="gateway-snapshot-problems">
      <AlertDescription>
        <p>{t("title", { count: problems.length })}</p>
        <ul className="list-disc space-y-0.5 pl-4 text-xs">
          {problems.map(({ code, subject, detail = "" }) => (
            <li key={JSON.stringify([code, subject, detail])} className="break-words">
              {t(code, { subject, detail })}
            </li>
          ))}
        </ul>
      </AlertDescription>
    </Alert>
  )
}
