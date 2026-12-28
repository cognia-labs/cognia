"use client"

/**
 * Inline renderer for the app-session Computer Use tools (ADR-0020).
 *
 * This card used to be registered for a `computer_use` tool that no longer
 * exists, and parsed a payload shape (`{action, coordinate, display_width_px}`)
 * that no tool has produced since the app-session rewrite. It therefore never
 * rendered: every computer-use call in chat fell through to the generic JSON
 * tool block.
 *
 * The screenshot now arrives as a real MCP image block rather than base64
 * inside `output`, so the card reads `part.mcpContent` and is registered as
 * rich-content aware.
 */

import { useMemo } from "react"
import {
  CircleHelpIcon,
  CircleXIcon,
  MousePointerClickIcon,
  ScanSearchIcon,
  ScreenShareIcon,
} from "lucide-react"
import { useTranslations } from "next-intl"
import type { ToolUIPart } from "ai"

import { actionOutcome, actionReason, type ActionOutcome } from "@/lib/automation/action-outcome"
import type { ActionResult } from "@/lib/automation/types"
import { hasMcpContent } from "@/lib/chat/parts-extensions"
import { ImageBlock } from "@/components/chat/renderers/image-block"
import { Badge } from "@/components/ui/badge"
import { blockMediaSrc, useParsedOutput } from "./common"

/** The JSON half of a `get_app_state` / `zoom` result. */
interface RevisionOutput {
  app?: { displayName?: string }
  revision?: number
  screenshot?: { width?: number; height?: number } | null
  screenshotUnchanged?: boolean
  screenshotNote?: string
  region?: { x: number; y: number; width: number; height: number }
  tree?: { nodes?: unknown[] }
}

interface OcrOutput {
  ok?: boolean
  matches?: { text: string }[]
  clicked?: { text: string }
  outcome?: ActionOutcome
}

interface ActionInput {
  request?: {
    action?: { kind?: string }
    strategy?: string
    target?: { kind?: string }
  }
  query?: string
  durationMs?: number
}

/** Whether the desktop took the action. What it did shows in the next observation. */
function isSettled(outcome: ActionOutcome): boolean {
  return outcome === "verified" || outcome === "sent"
}

function OutcomeIcon({ outcome }: { outcome: ActionOutcome }) {
  if (isSettled(outcome)) return <MousePointerClickIcon className="size-3 text-muted-foreground" />
  return outcome === "uncertain" ? (
    <CircleHelpIcon className="size-3 text-amber-600 dark:text-amber-400" />
  ) : (
    <CircleXIcon className="size-3 text-destructive" />
  )
}

/** Short tool name regardless of which rail the call arrived on. */
function bareName(part: ToolUIPart): string {
  const raw = (part as unknown as { type?: string }).type ?? ""
  const name = raw.startsWith("tool-") ? raw.slice(5) : raw
  return name.split("__").pop() ?? name
}

export function ComputerUseCard({ part }: { part: ToolUIPart }) {
  const t = useTranslations("chat.mcp.computerUse")
  const tool = bareName(part)
  const input = (part.input ?? {}) as ActionInput
  const parsed = useParsedOutput<RevisionOutput & Partial<ActionResult> & OcrOutput>(part.output)

  const images = useMemo(() => {
    if (!hasMcpContent(part)) return []
    return part.mcpContent
      .filter((block) => block.type === "image")
      .map((block) => blockMediaSrc(block, "image/png"))
      .filter((src): src is string => src !== null)
  }, [part])

  // Frame-bearing tools: get_app_state and zoom.
  if (images.length > 0) {
    const width = parsed?.screenshot?.width
    const height = parsed?.screenshot?.height
    const region = parsed?.region
    return (
      <div data-testid="computer-use-card-frame" className="my-1 text-xs">
        {(width && height) || region ? (
          <div className="mb-1 flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
            {width && height ? (
              <span>
                {width}×{height}
                {parsed?.revision ? ` · r${parsed.revision}` : ""}
              </span>
            ) : null}
            {region && (
              <Badge variant="secondary" className="text-2xs">
                {t("region", region)}
              </Badge>
            )}
          </div>
        ) : null}
        {images.map((src, index) => (
          <ImageBlock
            key={src.slice(0, 64) + String(index)}
            src={src}
            alt={t("frameAlt", { tool })}
            width={width}
            height={height}
          />
        ))}
      </div>
    )
  }

  // A withheld frame is not an error: the screen did not change since the last
  // revision, and saying so is the point.
  if (parsed?.screenshotUnchanged) {
    return (
      <div data-testid="computer-use-card-unchanged" className="my-1 text-xs">
        <p className="text-muted-foreground text-[11px]">
          {parsed.screenshotNote ?? t("screenUnchanged")}
          {parsed.revision ? ` · r${parsed.revision}` : ""}
        </p>
      </div>
    )
  }

  // perform_action.
  if (parsed?.status) {
    const outcome = actionOutcome(parsed)
    const reason = isSettled(outcome) ? undefined : actionReason(parsed)
    return (
      <div data-testid="computer-use-card-action" className="my-1 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <OutcomeIcon outcome={outcome} />
          <span className="font-medium">{t(`outcome.${outcome}`)}</span>
          {input.request?.target?.kind && (
            <Badge variant="secondary" className="text-2xs">
              {input.request.target.kind}
            </Badge>
          )}
          {parsed.method && (
            <Badge variant="secondary" className="text-2xs">
              {parsed.method}
            </Badge>
          )}
          {typeof parsed.afterRevision === "number" && (
            <Badge variant="secondary" className="text-2xs">
              r{parsed.beforeRevision} → r{parsed.afterRevision}
            </Badge>
          )}
        </div>
        {reason && <p className="mt-0.5 break-words text-muted-foreground">{reason}</p>}
      </div>
    )
  }

  // find_text / click_text.
  if (parsed?.matches || parsed?.clicked) {
    const label = parsed.clicked
      ? parsed.clicked.text
      : t("matches", { count: parsed.matches?.length ?? 0 })
    return (
      <div data-testid="computer-use-card-ocr" className="my-1 text-xs">
        <div className="flex items-center gap-2">
          <ScanSearchIcon className="size-3 text-muted-foreground" />
          <code className="max-w-[40ch] truncate font-mono text-2xs">{label}</code>
          {parsed.outcome && <span>{t(`outcome.${parsed.outcome}`)}</span>}
        </div>
      </div>
    )
  }

  // Everything else: list_apps / query_elements / expand_element / wait.
  const nodeCount = parsed?.tree?.nodes?.length
  return (
    <div data-testid="computer-use-card-generic" className="my-1 text-xs">
      <div className="flex items-center gap-2">
        <ScreenShareIcon className="size-3 text-muted-foreground" />
        {typeof nodeCount === "number" && (
          <span className="text-muted-foreground">{t("nodes", { count: nodeCount })}</span>
        )}
        {typeof input.durationMs === "number" && (
          <Badge variant="secondary" className="text-2xs">
            {input.durationMs}ms
          </Badge>
        )}
      </div>
    </div>
  )
}

export default ComputerUseCard
