"use client"

/**
 * The body of a tool-permission decision, without any container.
 *
 * Extracted from `chat/tool-approval-dialog.tsx` because three surfaces need
 * exactly this and only one of them is a modal: the desktop dialog, the
 * external-agent dialog, and the remote session queue (where several decisions
 * can be open at once inside a Drawer). The remote surface had grown its own
 * version — a `<pre>{JSON.stringify(input)}</pre>` — which is how a phone ended
 * up showing the raw arguments of a tool the desktop rendered as a diff, with
 * no truncation and no subagent attribution.
 *
 * Deliberately renders no chrome and owns no state: the caller supplies the
 * card, the dialog, or the drawer row, and the actions. What lives here is the
 * part that must not drift between them — how a tool call is *shown*.
 */

import { useState } from "react"
import { useTranslations } from "next-intl"

import { CodeBlock } from "@/components/ai-elements/code-block"
import { CHAT_CODE_BLOCK_THEMES } from "@/lib/shiki/chat-code-themes"
import { DiffPreview } from "@/components/chat/message-parts/mcp-renderers/diff-preview"
import {
  PatchFilesPreview,
  applyPatchFiles,
} from "@/components/chat/message-parts/mcp-renderers/apply-patch-card"
import {
  AgentTaskApprovalPreview,
  isAgentTaskApprovalTool,
} from "@/components/chat/decisions/agent-task-approval-preview"
import {
  isOpenApiApprovalTool,
  OpenApiApprovalPreview,
} from "@/components/chat/decisions/openapi-approval-preview"
import {
  isScheduleApprovalTool,
  ScheduledTaskApprovalPreview,
} from "@/components/chat/decisions/scheduled-task-approval-preview"
import {
  DecisionCallout,
  DecisionKeyValueList,
  DecisionKeyValueRow,
  DecisionPill,
  DecisionSurfaceBox,
} from "@/components/shared/decision-dialog-shell"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { shellCommandOf } from "@/lib/chat/shell-command"
import type { PendingApproval } from "@cognia/agent-config-types"

/** How much of a `write` payload is worth previewing before it is just noise. */
const WRITE_PREVIEW_LIMIT = 4000

/**
 * Cap on the generic JSON dump.
 *
 * The tool-aware branches below all bound what they show; the fallback did not,
 * so an approval carrying a large payload rendered the whole thing. On a phone
 * that is a scroll trap in front of a decision the run is blocked on.
 */
const JSON_PREVIEW_LIMIT = 8000

/** Cap on any single scalar value in the structured parameter table. */
const KV_VALUE_LIMIT = 2000

/** Bare tool name with the cognia-tools MCP prefix stripped. */
export function bareToolName(toolName: string | undefined): string {
  const name = toolName ?? ""
  const CORE_PREFIX = "mcp__cognia-tools__"
  return name.startsWith(CORE_PREFIX) ? name.slice(CORE_PREFIX.length) : name
}

export interface ParsedToolDisplayMeta {
  /** Human-readable headline (never a raw `mcp__...` slug). */
  title: string
  /** Origin category used for the compact source pill. */
  sourceKind: "plugin-tools" | "mcp" | "builtin"
  /** Humanized MCP server name when `sourceKind === "mcp"`. */
  serverLabel?: string
  /** Original raw tool identifier, preserved verbatim for auditability. */
  rawName: string
  /** True when `rawName` differs from `title` and should be shown as a mono pill. */
  showRawName: boolean
}

function humanizeToolSlug(slug: string): string {
  const cleaned = slug.replace(/^:+/, "").trim()
  if (!cleaned) return ""
  return cleaned
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[_\-./:]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ")
}

/**
 * Turns raw tool names like `mcp__cognia-plugin-tools__desktop_window_read`
 * into a scannable title (`Desktop Window Read`) plus a structured source tag
 * (`Plugin Tools · MCP`) while keeping the verbatim identifier available as
 * secondary metadata.
 */
export function parseToolDisplayMeta(approval: PendingApproval): ParsedToolDisplayMeta {
  const rawName = approval.toolName ?? ""
  const pluginPrefix = "mcp__cognia-plugin-tools__"
  const corePrefix = "mcp__cognia-tools__"

  let sourceKind: ParsedToolDisplayMeta["sourceKind"] = "builtin"
  let serverLabel: string | undefined
  let toolSlug = rawName

  if (rawName.startsWith(pluginPrefix)) {
    sourceKind = "plugin-tools"
    toolSlug = rawName.slice(pluginPrefix.length)
  } else if (rawName.startsWith(corePrefix)) {
    sourceKind = "builtin"
    toolSlug = rawName.slice(corePrefix.length)
  } else if (rawName.startsWith("mcp__")) {
    const rest = rawName.slice("mcp__".length)
    const sepIdx = rest.indexOf("__")
    if (sepIdx > 0) {
      sourceKind = "mcp"
      serverLabel = humanizeToolSlug(rest.slice(0, sepIdx))
      toolSlug = rest.slice(sepIdx + 2)
    } else {
      sourceKind = "mcp"
      toolSlug = rest
    }
  }

  const annotatedTitle = approval.toolAnnotations?.title?.trim()
  const displayName = approval.displayName?.trim()
  const explicitTitle = approval.title?.trim()
  const usableExplicitTitle =
    explicitTitle && explicitTitle !== rawName && !explicitTitle.includes("mcp__")
      ? explicitTitle
      : undefined
  const usableDisplayName =
    displayName && !displayName.startsWith("mcp__") ? displayName : undefined

  const title =
    annotatedTitle ||
    usableDisplayName ||
    usableExplicitTitle ||
    humanizeToolSlug(toolSlug) ||
    rawName

  return {
    title,
    sourceKind,
    serverLabel,
    rawName,
    showRawName: Boolean(rawName && rawName !== title),
  }
}

function isFlatPreviewObject(input: Record<string, unknown>): boolean {
  const entries = Object.entries(input)
  if (entries.length === 0 || entries.length > 12) return false
  return entries.every(([, value]) => {
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      return true
    }
    if (Array.isArray(value) && value.length <= 6) {
      return value.every(
        (item) =>
          item === null ||
          typeof item === "string" ||
          typeof item === "number" ||
          typeof item === "boolean"
      )
    }
    return false
  })
}

function formatScalarPreviewValue(value: unknown): string {
  if (value === null) return "null"
  if (typeof value === "string") {
    const bounded = value.length > KV_VALUE_LIMIT ? `${value.slice(0, KV_VALUE_LIMIT)}…` : value
    return bounded
  }
  if (Array.isArray(value)) {
    const joined = value.map((item) => String(item)).join(", ")
    return joined.length > KV_VALUE_LIMIT ? `${joined.slice(0, KV_VALUE_LIMIT)}…` : joined
  }
  return String(value)
}

/** Keys the shell block itself shows; anything else is listed beneath it. */
const SHELL_SHOWN_KEYS = new Set(["command", "cmd", "description"])

/** Keys an edit carries in the Edit/MultiEdit shape (and ACP diffs mapped to it). */
const EDIT_ARG_KEYS = new Set(["file_path", "path", "old_string", "new_string", "replace_all"])

function isEditShaped(input: Record<string, unknown>): boolean {
  return (
    typeof input.old_string === "string" &&
    typeof input.new_string === "string" &&
    Object.keys(input).every((key) => EDIT_ARG_KEYS.has(key))
  )
}

function isMultiEditShaped(input: Record<string, unknown>): boolean {
  return (
    Array.isArray(input.edits) &&
    input.edits.length > 0 &&
    Object.keys(input).every((key) => key === "file_path" || key === "edits")
  )
}

function filePathOf(input: Record<string, unknown>): string | undefined {
  if (typeof input.file_path === "string") return input.file_path
  if (typeof input.path === "string") return input.path
  return undefined
}

function boundedJson(value: unknown): string {
  const json = JSON.stringify(value, null, 2) ?? ""
  return json.length > JSON_PREVIEW_LIMIT ? `${json.slice(0, JSON_PREVIEW_LIMIT)}\n…` : json
}

/**
 * Tool-aware preview of the approval payload: shell commands render as a
 * bash block, edit/write payloads as a diff/content preview. Anything else
 * keeps the generic JSON dump — and an empty payload names the call instead
 * of showing a bare `{}`, which tells the user nothing about what they allow.
 */
export function ToolInputPreview({ approval }: { approval: PendingApproval }) {
  const t = useTranslations("chat.toolApproval")
  const [rawJsonRequestId, setRawJsonRequestId] = useState<string | null>(null)
  const showRawJson = rawJsonRequestId === approval.requestId
  const name = bareToolName(approval.toolName)
  const input = (approval.input ?? {}) as Record<string, unknown>

  // A schedule write (built-in `schedule.*` skill): name the task and say the
  // schedule in words instead of dumping `{ "taskId": "…" }`.
  // The SDK's own permission prompt names it through the plugin-tools bridge.
  const skillName = name.replace(/^mcp__cognia-plugin-tools__/, "")
  if (isScheduleApprovalTool(skillName)) {
    return <ScheduledTaskApprovalPreview toolName={skillName} input={input} />
  }
  if (isAgentTaskApprovalTool(skillName)) {
    return <AgentTaskApprovalPreview toolName={skillName} input={input} />
  }
  if (isOpenApiApprovalTool(skillName)) {
    return <OpenApiApprovalPreview input={input} />
  }

  if (Object.keys(input).length === 0) {
    const label = approval.title || approval.displayName || approval.toolName
    return (
      <div data-testid="approval-input-fallback" className="space-y-1">
        <p className="break-all rounded-lg bg-muted/70 px-3 py-2 font-mono text-xs">{label}</p>
        <p className="text-xs text-muted-foreground">{t("noInputDetails")}</p>
      </div>
    )
  }

  const command = shellCommandOf(name, input)
  if (command !== undefined) {
    // Nothing the agent sent is hidden: arguments the block does not show
    // (timeout, cwd, …) are listed beneath it, because they change what runs.
    const rest = Object.fromEntries(
      Object.entries(input).filter(([key]) => !SHELL_SHOWN_KEYS.has(key))
    )
    return (
      <div data-testid="approval-bash-preview" className="space-y-1.5">
        <pre
          data-testid="approval-bash-command"
          className="max-h-56 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-(--terminal-surface) px-3 py-2.5 font-mono text-xs leading-relaxed text-(--terminal-foreground)"
        >
          <code>{command}</code>
        </pre>
        {typeof input.description === "string" && input.description && (
          <p className="text-xs text-muted-foreground">{input.description}</p>
        )}
        {Object.keys(rest).length > 0 && (
          <div data-testid="approval-bash-extra">
            <CodeBlock code={boundedJson(rest)} language="json" themes={CHAT_CODE_BLOCK_THEMES} />
          </div>
        )}
      </div>
    )
  }

  if (
    ((name === "edit" || name === "Edit") &&
      typeof input.old_string === "string" &&
      typeof input.new_string === "string") ||
    isEditShaped(input)
  ) {
    const filePath = filePathOf(input)
    return (
      <div data-testid="approval-edit-preview" className="space-y-1.5">
        {filePath && (
          <p className="break-all font-mono text-xs text-muted-foreground">{filePath}</p>
        )}
        <DiffPreview oldText={input.old_string as string} newText={input.new_string as string} />
      </div>
    )
  }

  if (
    ((name === "multi_edit" || name === "MultiEdit") && Array.isArray(input.edits)) ||
    isMultiEditShaped(input)
  ) {
    return (
      <div data-testid="approval-multi-edit-preview" className="space-y-1.5">
        {typeof input.file_path === "string" && (
          <p className="break-all font-mono text-xs text-muted-foreground">{input.file_path}</p>
        )}
        {(input.edits as Array<Record<string, unknown>>).map((e, i) => (
          <div key={i} className="space-y-1">
            {typeof input.file_path !== "string" && typeof e.file_path === "string" && (
              <p className="break-all font-mono text-xs text-muted-foreground">{e.file_path}</p>
            )}
            <DiffPreview
              oldText={typeof e.old_string === "string" ? e.old_string : ""}
              newText={typeof e.new_string === "string" ? e.new_string : ""}
            />
          </div>
        ))}
      </div>
    )
  }

  if (name === "apply_patch" && typeof input.patch === "string") {
    const files = applyPatchFiles(input)
    if (files.length > 0) {
      return (
        <div data-testid="approval-apply-patch-preview">
          <PatchFilesPreview files={files} />
        </div>
      )
    }
  }

  if ((name === "write" || name === "Write") && typeof input.content === "string") {
    return (
      <div data-testid="approval-write-preview" className="space-y-1.5">
        {typeof input.file_path === "string" && (
          <p className="break-all font-mono text-xs text-muted-foreground">{input.file_path}</p>
        )}
        <DiffPreview oldText="" newText={input.content.slice(0, WRITE_PREVIEW_LIMIT)} />
      </div>
    )
  }

  if (isFlatPreviewObject(input)) {
    const toggleButton = (
      <Button
        type="button"
        variant="ghost"
        size="xs"
        data-testid="approval-toggle-json"
        onClick={() => setRawJsonRequestId(showRawJson ? null : approval.requestId)}
      >
        {showRawJson ? t("showParameters") : t("showJson")}
      </Button>
    )

    if (showRawJson) {
      return (
        <DecisionSurfaceBox label={t("inputLabel")} action={toggleButton}>
          <div className="p-2">
            <CodeBlock
              code={boundedJson(approval.input)}
              language="json"
              themes={CHAT_CODE_BLOCK_THEMES}
            />
          </div>
        </DecisionSurfaceBox>
      )
    }

    return (
      <DecisionSurfaceBox
        label={t("parametersLabel")}
        action={toggleButton}
        data-testid="approval-kv-preview"
      >
        <DecisionKeyValueList>
          {Object.entries(input).map(([key, value]) => (
            <DecisionKeyValueRow key={key} label={key} value={formatScalarPreviewValue(value)} />
          ))}
        </DecisionKeyValueList>
      </DecisionSurfaceBox>
    )
  }

  return (
    <CodeBlock code={boundedJson(approval.input)} language="json" themes={CHAT_CODE_BLOCK_THEMES} />
  )
}

export interface ToolDecisionContentProps {
  approval: PendingApproval
  /**
   * `observe` shows that a decision exists and what tool it names, but not the
   * arguments. A watcher without control cannot answer it, and the arguments
   * are the part that carries file contents, commands and credentials.
   */
  mode?: "control" | "observe"
  /**
   * Omit the inline `TOOL` header when the enclosing modal or composer dock
   * already displays the parsed tool title, source pill, and raw identifier.
   */
  hideToolHeader?: boolean
  className?: string
}

/**
 * Tool name, arguments, origin, and any terminal notice — the whole readable
 * part of a permission decision.
 */
export function ToolDecisionContent({
  approval,
  mode = "control",
  hideToolHeader = false,
  className,
}: ToolDecisionContentProps) {
  const t = useTranslations("chat.toolApproval")
  const isSubagent = approval.origin === "subagent"
  const interrupted = approval.status === "interrupted"
  const meta = parseToolDisplayMeta(approval)

  return (
    // `min-w-0` lets this shrink below its content's intrinsic width so the
    // code/JSON previews scroll inside their own `overflow-x-auto` box instead
    // of stretching the container past its max width.
    <div
      className={cn("min-w-0 space-y-2.5 text-sm", className)}
      data-testid="tool-decision-content"
    >
      {isSubagent && (
        <p className="text-xs text-muted-foreground" data-testid="approval-subagent-origin">
          {t("askedBySubagent", {
            subagent: approval.subagentId ?? "",
            runId: (approval.subagentRunId ?? "").slice(0, 8),
          })}
        </p>
      )}
      {approval.description && (
        <p className="text-xs leading-relaxed text-muted-foreground">{approval.description}</p>
      )}
      {!hideToolHeader && (
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="break-all text-sm font-medium">{meta.title}</span>
            {approval.toolAnnotations?.destructiveHint === true && (
              <Badge
                variant="destructive"
                className="h-4 px-1.5 text-[10px]"
                data-testid="approval-destructive-badge"
              >
                {t("destructiveHint")}
              </Badge>
            )}
          </div>
          {meta.showRawName && (
            <div className="flex flex-wrap items-center gap-1.5">
              {meta.sourceKind === "plugin-tools" && (
                <DecisionPill>{t("sourcePluginTools")}</DecisionPill>
              )}
              {meta.sourceKind === "mcp" && meta.serverLabel && (
                <DecisionPill>{t("sourceMcp", { server: meta.serverLabel })}</DecisionPill>
              )}
              <DecisionPill mono>{meta.rawName}</DecisionPill>
            </div>
          )}
        </div>
      )}
      {mode === "control" ? (
        <div className="min-w-0">
          <ToolInputPreview approval={approval} />
        </div>
      ) : (
        <p className="text-xs text-muted-foreground" data-testid="approval-observe-redacted">
          {t("observeRedacted")}
        </p>
      )}
      {approval.decisionReason && (
        <p className="text-xs text-muted-foreground">{approval.decisionReason}</p>
      )}
      {interrupted && (
        // Honest terminal: the waiter is gone and the tool was already denied
        // — there is nothing left to answer, so Approve/Deny would be a lie.
        // "superseded" names the specific cause (a new instruction made the
        // ask stale) rather than the generic interruption wording.
        <DecisionCallout tone="warning" data-testid="approval-interrupted-notice">
          {approval.interruptReason === "superseded"
            ? t("supersededNotice")
            : t("interruptedNotice")}
        </DecisionCallout>
      )}
    </div>
  )
}
