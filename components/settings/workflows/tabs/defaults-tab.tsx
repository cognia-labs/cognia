"use client"

import { useTranslations } from "next-intl"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import {
  DEFAULT_WORKFLOW_SETTINGS,
  DEFAULT_RETRY_POLICY,
} from "@cognia/plugin-contract/types/workflow/visual"
import { Badge } from "@/components/ui/badge"

/**
 * Read-only view of the global workflow defaults that new workflows inherit.
 * Per-workflow overrides live in the editor's settings panel; this tab
 * surfaces the baseline so users understand what they're starting from.
 */
export function DefaultsTab() {
  const t = useTranslations("settings.workflow.defaults")
  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t("runPolicyTitle")}</CardTitle>
          <CardDescription>{t("runPolicyDescription")}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <Field label={t("errorPolicy")}>
            <Badge variant="outline" className="font-normal">
              {DEFAULT_WORKFLOW_SETTINGS.errorPolicy}
            </Badge>
          </Field>
          <Field label={t("runTimeout")}>
            {t("seconds", { count: Math.round(DEFAULT_WORKFLOW_SETTINGS.timeoutMs / 1000) })}
          </Field>
          <Field label={t("concurrentRuns")}>{DEFAULT_WORKFLOW_SETTINGS.concurrency}</Field>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t("retryTitle")}</CardTitle>
          <CardDescription>{t("retryDescription")}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <Field label={t("attempts")}>{DEFAULT_RETRY_POLICY.attempts}</Field>
          <Field label={t("backoff")}>
            <Badge variant="outline" className="font-normal">
              {DEFAULT_RETRY_POLICY.backoff}
            </Badge>
          </Field>
          <Field label={t("baseDelay")}>
            {t("milliseconds", { count: DEFAULT_RETRY_POLICY.baseMs })}
          </Field>
          {DEFAULT_RETRY_POLICY.maxMs ? (
            <Field label={t("maxDelay")}>
              {t("milliseconds", { count: DEFAULT_RETRY_POLICY.maxMs })}
            </Field>
          ) : null}
        </CardContent>
      </Card>

      <Card className="md:col-span-2">
        <CardHeader>
          <CardTitle className="text-base">{t("secretsTitle")}</CardTitle>
          <CardDescription>{t("secretsDescription")}</CardDescription>
        </CardHeader>
      </Card>
    </div>
  )
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-sm text-muted-foreground">{label}</span>
      <span className="text-sm font-medium">{children}</span>
    </div>
  )
}
