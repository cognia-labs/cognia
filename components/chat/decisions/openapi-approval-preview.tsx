"use client"

/**
 * What a change through an imported API does, for the person approving it. The
 * call only carries ids, so this names the API and says where the request goes.
 */

import { useTranslations } from "next-intl"

import { CodeBlock } from "@/components/ai-elements/code-block"
import { Surface } from "@/components/surface/surface"
import { Skeleton } from "@/components/ui/skeleton"
import { useOpenApiOperation } from "@/hooks/external-services/use-openapi-operation"
import { CHAT_CODE_BLOCK_THEMES } from "@/lib/shiki/chat-code-themes"
import { cn } from "@/lib/utils"

export function isOpenApiApprovalTool(toolName: string | undefined): boolean {
  return toolName === "openapi_write"
}

const text = (value: unknown) => (typeof value === "string" ? value : "")

export function OpenApiApprovalPreview({ input }: { input: Record<string, unknown> }) {
  const t = useTranslations("chat.openApiTool")
  const service = text(input.service)
  const operationId = text(input.operation)
  const operation = useOpenApiOperation(service, operationId)
  const destructive = operation?.destructive === true

  return (
    <Surface
      className={cn(
        "space-y-2.5 rounded-lg border p-3 text-sm",
        destructive ? "border-destructive/40 bg-destructive/5" : "border-transparent bg-muted/20"
      )}
      data-testid="openapi-approval-preview"
    >
      <p
        className={cn(
          "text-xs font-medium",
          destructive ? "text-destructive" : "text-muted-foreground"
        )}
      >
        {t(destructive ? "destructive" : "change")}
      </p>
      {operation === undefined ? (
        <Skeleton className="h-9 rounded-md bg-muted/60" aria-hidden="true" />
      ) : operation === null ? (
        <p className="text-xs break-all text-warning-ink">
          {t("unknown", { service, operation: operationId })}
        </p>
      ) : (
        <div className="space-y-0.5">
          <p className="font-medium break-words">{operation.api}</p>
          {operation.summary ? (
            <p className="text-xs break-words text-muted-foreground">{operation.summary}</p>
          ) : null}
          <p className="font-mono text-xs break-all">
            {operation.method} {operation.address}
          </p>
        </div>
      )}
      <div className="space-y-1">
        <p className="text-xs text-muted-foreground">{t("arguments")}</p>
        <div className="max-h-56 overflow-auto">
          <CodeBlock
            code={JSON.stringify(input.arguments ?? {}, null, 2)}
            language="json"
            themes={CHAT_CODE_BLOCK_THEMES}
          />
        </div>
      </div>
    </Surface>
  )
}
