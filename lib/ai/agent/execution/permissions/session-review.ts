/**
 * The automatic command review (ADR-0041) as a conversation has it: its rules,
 * the plugins' rules, the folder it works in and the model judge the person
 * chose. A chat page answers its turns with it, and so does work a live call
 * handed over, as long as the call goes on (ADR-0290 §6).
 */

import type { AppSettings, PermissionRequestEvent } from "@cognia/agent-config-types"
import { getPluginCommandRulesets } from "@/lib/plugin/registries/command-safety-registry"
import { resolveEffectiveCwdForSession } from "@/lib/chat/session-effective-cwd"
import { getSession } from "@/lib/db/sessions"
import { evaluateAutoDecision, type AutoDecision } from "./auto-mode"
import { runAutoModeForTool } from "./auto-mode-runner"

/**
 * The model judge has no timeout of its own, so a call that hangs would keep
 * the request from ever reaching a person. After this it is undecided.
 */
const SESSION_REVIEW_TIMEOUT_MS = 12_000

async function judgeClient(settings: AppSettings | null | undefined) {
  const { buildUtilityLlmClient } = await import("@/lib/ai/generation/utility-client")
  return buildUtilityLlmClient({
    session: null,
    appSettings: settings,
    override: settings?.agentPermissions?.autoApprove?.judgeModel,
    featureId: "command-safety",
  })
}

async function inTime<T>(review: Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      review,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), SESSION_REVIEW_TIMEOUT_MS)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** Null when the review does not apply or did not decide in time. Rejects when it broke. */
export async function reviewSessionTool(
  request: Pick<PermissionRequestEvent, "sessionId" | "toolName"> & { input: unknown },
  settings: AppSettings | null | undefined
): Promise<AutoDecision | null> {
  const { sessionId, toolName, input } = request
  return inTime(
    runAutoModeForTool({
      toolName,
      input,
      settings,
      client: await judgeClient(settings),
      locale: settings?.language,
      pluginRules: getPluginCommandRulesets(),
      // Where the command starts: the session's effective working directory,
      // the same chain the send path resolves. Read only when the request is a
      // shell command under the review.
      resolveCwd: async () => {
        const session = await getSession(sessionId)
        return session ? resolveEffectiveCwdForSession(session) : undefined
      },
      // The judge's cache is scoped to this session's instruction epoch: a
      // mid-turn steer bumps it, so a verdict reached under the instruction the
      // person just redirected away from is never reused.
      contextKey: sessionId,
      promptContext: { sessionId },
    })
  )
}

/**
 * Whether the same check finds a command harmless, also where the person has not
 * switched the review on. False when it is unsure or takes too long.
 */
export async function isLowRiskCommand(
  command: string,
  { sessionId, cwd }: { sessionId: string; cwd?: string },
  settings: AppSettings | null | undefined
): Promise<boolean> {
  const rated = await inTime(
    evaluateAutoDecision({
      command,
      config: { enabled: true, mode: "rules+model", denyOnHighRisk: false },
      client: await judgeClient(settings),
      cwd,
      locale: settings?.language,
      contextKey: sessionId,
      promptContext: { sessionId },
    })
  ).catch(() => null)
  return rated?.decision === "allow"
}
