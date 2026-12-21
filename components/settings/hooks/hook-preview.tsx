"use client"

import { useDeferredValue, useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { ChevronDownIcon } from "lucide-react"
import { HOOK_MATCH_FIELDS, hookMatchTarget } from "@cognia/hooks-kernel/events"
import {
  ifConditionMatches,
  resolveAgentIdentity,
  usesSdkModelMatcher,
} from "@cognia/hooks-kernel/matcher"
import { groupExclusion } from "@cognia/hooks-kernel/run-groups"
import { withToolKind } from "@cognia/hooks-kernel/tool-kind"
import type { HookInput } from "@cognia/hooks-kernel/types"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { Textarea } from "@/components/ui/textarea"
import {
  readHookPreview,
  subscribeClaudeSettings,
  type HookPreview,
} from "@/lib/ai/agent/execution/claude-settings"
import type { HookEvent } from "@/lib/ai/agent/execution/hooks/types"

type Target = { event: HookEvent; cwd?: string }

function parseSample(text: string): HookInput | null {
  try {
    const sample = JSON.parse(text)
    return sample && typeof sample === "object" && !Array.isArray(sample) ? sample : null
  } catch {
    return null
  }
}

function Simulation({ event, preview }: { event: HookEvent; preview: HookPreview }) {
  const t = useTranslations("settings.hooks.preview")
  const [text, setText] = useState(() => {
    const field = HOOK_MATCH_FIELDS[event]
    return JSON.stringify(
      {
        ...(field === "tool_name"
          ? { tool_name: "Bash", tool_input: { command: "" } }
          : field
            ? { [field]: "" }
            : {}),
        agent_kind: "chat",
      },
      null,
      2
    )
  })
  const sample = parseSample(useDeferredValue(text))
  const input = sample && withToolKind(event, sample)
  const target = input && hookMatchTarget(event, input)
  const identity = input
    ? resolveAgentIdentity(input, {
        agentKind: typeof input.agent_kind === "string" ? input.agent_kind : undefined,
        agentRef: typeof input.agent_ref === "string" ? input.agent_ref : undefined,
      })
    : undefined
  if (!preview.entries.length) return <p>{t("empty")}</p>
  return (
    <>
      <label className="block space-y-1">
        <span className="font-medium">{t("sample")}</span>
        <Textarea
          className="min-h-24 font-mono text-xs"
          spellCheck={false}
          value={text}
          onChange={(e) => setText(e.target.value)}
          aria-invalid={!sample}
        />
      </label>
      {!input ? (
        <p role="alert" className="text-destructive">
          {t("invalid")}
        </p>
      ) : (
        <ul className="max-h-72 divide-y overflow-y-auto" aria-live="polite">
          {preview.entries.map((entry) => {
            const toolName = typeof input.tool_name === "string" ? input.tool_name : undefined
            const excluded =
              groupExclusion(
                {
                  matcher: entry.matcher ?? undefined,
                  agents: entry.agents ?? undefined,
                  toolKinds: entry.toolKinds ?? undefined,
                },
                event,
                target,
                identity,
                input.tool_kind
              ) ??
              (entry.if && !ifConditionMatches(entry.if, toolName, input.tool_input) ? "if" : null)
            const state =
              excluded ??
              (entry.handlerType === "builtin-unavailable"
                ? "unavailable"
                : entry.handlerType === "managed-failure"
                  ? "managedFailure"
                  : usesSdkModelMatcher(event) && entry.matcher
                    ? "sdkModelMatcher"
                    : "match")
            return (
              <li key={entry.entryId} className="space-y-1 py-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={state === "match" ? "secondary" : "outline"}>{t(state)}</Badge>
                  {state === "sdkModelMatcher" && (
                    <code className="break-all">{entry.matcher}</code>
                  )}
                  {entry.if ? (
                    // i18n-exempt: `if:` is the hook config field name, identical in every language
                    <code className="break-all">if: {entry.if}</code>
                  ) : null}
                  <code>{entry.handlerType}</code>
                  {entry.detached ? (
                    <span>{t("detached")}</span>
                  ) : entry.failClosed ? (
                    <span>{t("failClosed")}</span>
                  ) : null}
                </div>
                <p className="break-all">
                  {entry.source} · {entry.origin}
                </p>
                <code className="select-all text-muted-foreground">{entry.entryId}</code>
              </li>
            )
          })}
        </ul>
      )}
    </>
  )
}

function SavedRules({ event, cwd }: Target) {
  const t = useTranslations("settings.hooks.preview")
  const [preview, setPreview] = useState<HookPreview | "failed" | null>(null)
  const [revision, setRevision] = useState(0)
  const refresh = () => setRevision((n) => n + 1)
  useEffect(() => {
    // Desktop publishes changes. Other hosts can still refresh explicitly.
    const subscription = subscribeClaudeSettings(refresh).catch(() => undefined)
    return () => {
      void subscription.then((off) => off?.())
    }
  }, [])
  useEffect(() => {
    let current = true
    void readHookPreview(event, cwd).then(
      (result) => {
        if (current) setPreview(result)
      },
      () => {
        if (current) setPreview("failed")
      }
    )
    return () => {
      current = false
    }
  }, [event, cwd, revision])
  return (
    <div className="space-y-2 pt-2 text-xs">
      <div className="flex items-start justify-between gap-2">
        <p className="text-muted-foreground">{t("hint")}</p>
        <Button variant="outline" size="sm" type="button" onClick={refresh}>
          {t("refresh")}
        </Button>
      </div>
      {preview === null ? (
        <p role="status">{t("loading")}</p>
      ) : preview === "failed" ? (
        <p role="alert">{t("failed")}</p>
      ) : (
        <>
          {cwd && !preview.projectTrusted && <p>{t("folderExcluded")}</p>}
          {preview.diagnostics.map((d, index) => (
            <p className="break-all text-muted-foreground" key={index}>
              {d.code === "duplicate" ? t("duplicate") : d.code} · {d.origin}
            </p>
          ))}
          <Simulation event={event} preview={preview} />
        </>
      )}
    </div>
  )
}

export function HookPreviewPanel({ event, cwd }: Target) {
  const t = useTranslations("settings.hooks.preview")
  return (
    <Card className="p-3">
      <Collapsible>
        <CollapsibleTrigger className="flex w-full items-center justify-between text-xs font-medium">
          {t("title")}
          <ChevronDownIcon
            aria-hidden
            className="size-3.5 transition-transform [[data-state=open]>&]:rotate-180"
          />
        </CollapsibleTrigger>
        <CollapsibleContent>
          <SavedRules key={JSON.stringify([event, cwd])} event={event} cwd={cwd} />
        </CollapsibleContent>
      </Collapsible>
    </Card>
  )
}
