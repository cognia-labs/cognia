"use client"

/**
 * useAiCommitMessage — generate a commit message from the staged diff and write
 * it into the commit draft. Owns its own loading/error state (AI generation is
 * not a git mutation, so it stays out of `useGitActions`).
 *
 * WHO writes it follows the agent the composer has selected for the active
 * conversation (`useRuntimeRefForSession`), unless
 * `gitSettings.commitMessageAI.source` is `"model"`:
 *
 *  - a local external agent (Codex, Claude Code, …) runs read-only in the
 *    repository and may read files for context (`lib/git/ai-commit-agent.ts`);
 *  - a paired host's configuration runs on the host;
 *  - the built-in lane, and `source: "model"`, use `buildUtilityLlmClient`
 *    (the same background helper path as conversation-title), which honors the
 *    commit-message provider/model override.
 *
 * Either way the text streams into `preview` while it is written, and
 * `cancel()` stops the run. Whatever the user had already typed rides along as
 * a hint, so "fix login race" becomes a full message rather than being thrown
 * away.
 *
 * Privacy: the staged diff, the draft, the staged paths and the custom
 * instructions pass `gateTextForModel`: on a hit they are redacted with
 * placeholders before being sent, with a non-blocking toast so the user knows,
 * and anything that still leaks after redaction withholds the request. The
 * feature is gated behind `gitSettings.commitMessageAI.enabled`.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import {
  buildUtilityLlmClient,
  utilityCallRefusal,
  type BuildUtilityClientArgs,
} from "@/lib/ai/generation/utility-client"
import { gateTextForModel, type GatedText } from "@cognia/redact"
import { gitDiffFile, gitDiffStagedAll } from "@/lib/git/commands"
import {
  DEFAULT_DIFF_CHAR_BUDGET,
  STAGED_DIFF_READ_BYTES,
  buildCommitAgentPrompt,
  buildCommitAgentSystemPrompt,
  extractCommitMessage,
  generateCommitMessage,
  resolveCommitPromptTexts,
} from "@/lib/git/ai-commit"
import { findWorkspaceIdForPath } from "@/lib/db/projects"
import type { PromptResolutionContext } from "@/lib/prompts/types"
import {
  CommitAgentAbortedError,
  commitMessageTarget,
  runCommitMessageAgent,
  type CommitAgentDeps,
  type CommitMessageTarget,
} from "@/lib/git/ai-commit-agent"
import { parseGitTarget } from "@/lib/git/target"
import { useGitStore } from "@/stores/git/git-store"
import { useSettingsStore } from "@/stores/settings/settings-store"
import { useChatStore } from "@/stores/chat"
import { useRuntimeRefForSession } from "@/stores/agent/agent-runtime-store"
import { useExternalAgentStore } from "@/stores/agent/external-agent-store"
import { DEFAULT_GIT_SETTINGS, type GitFileChange } from "@cognia/plugin-contract/types/git/index"

export interface UseAiCommitMessageResult {
  generating: boolean
  /** The message as it streams in. Empty when not generating. */
  preview: string
  error: string | null
  /**
   * The agent that will write the message, by name. `null` on the model lane
   * (the built-in agent, or `source: "model"`), which has no name of its own.
   */
  agentName: string | null
  /** Generate + populate the draft. Returns the message, or null if skipped. */
  generate: () => Promise<string | null>
  /** Stop a generation in flight. The draft is left as it was. */
  cancel: () => void
}

/** A commit that takes some files as they are on disk, not what is staged. */
export interface CommitMessageScope {
  /** Where the draft lives (`commitDraftKey`). */
  draftKey: string
  /** The unstaged changes it takes. */
  changes: readonly GitFileChange[]
}

/** The patches of these files one after the other, until `maxBytes` are read. */
async function readListedDiff(
  rootDir: string,
  changes: readonly GitFileChange[],
  maxBytes: number
): Promise<string> {
  let text = ""
  for (const change of changes) {
    if (text.length >= maxBytes) break
    const diff = await gitDiffFile(rootDir, change.path, false, { origPath: change.origPath })
    // One that has no text to show is still named in the list of files.
    text += diff.hunks.map((hunk) => hunk.patch).join("")
  }
  return text.slice(0, maxBytes)
}

/** The heavy executors, loaded the first time an agent lane is used. */
async function loadAgentDeps(): Promise<CommitAgentDeps> {
  const [manager, remote] = await Promise.all([
    import("@/lib/ai/agent/external/manager"),
    import("@/lib/ai/agent/external/runtimes/remote/remote-execute"),
  ])
  return {
    executeExternal: (prompt, options) => manager.executeOnExternalAgent(prompt, options),
    executeHost: (prompt, options) => remote.executeOnRemoteHostAgent(prompt, options),
    newId: () => crypto.randomUUID(),
  }
}

/** PII-gate one piece of outbound text; an empty field has nothing to gate. */
function gate(text: string): GatedText {
  return text ? gateTextForModel(text) : { ok: true, text, redacted: false }
}

export function useAiCommitMessage(
  rootDir: string,
  scope?: CommitMessageScope
): UseAiCommitMessageResult {
  const t = useTranslations("sourceControl")
  const [generating, setGenerating] = useState(false)
  const [preview, setPreview] = useState("")
  const [error, setError] = useState<string | null>(null)
  const controllerRef = useRef<AbortController | null>(null)

  const settings = useSettingsStore((s) => s.settings)
  const config = settings?.gitSettings?.commitMessageAI ?? DEFAULT_GIT_SETTINGS.commitMessageAI
  const setCommitDraft = useGitStore((s) => s.setCommitDraft)
  const activeSessionId = useChatStore((s) => s.activeSessionId) ?? undefined
  const runtimeRef = useRuntimeRefForSession(activeSessionId)
  const externalAgent = useExternalAgentStore((s) =>
    runtimeRef.kind === "external" ? s.agents[runtimeRef.agentId] : undefined
  )

  // A ref naming a local agent that has since been removed has nothing to run;
  // the model lane answers instead of a failure on every click.
  const hasExternalAgent = externalAgent !== undefined
  const target = useMemo<CommitMessageTarget>(() => {
    const resolved = commitMessageTarget(config.source, runtimeRef)
    return resolved.kind === "external" && !hasExternalAgent ? { kind: "model" } : resolved
  }, [config.source, runtimeRef, hasExternalAgent])
  const agentName =
    target.kind === "external"
      ? (externalAgent?.name ?? null)
      : target.kind === "host" && runtimeRef.kind === "host"
        ? (runtimeRef.name ?? t("commit.ai.hostAgent"))
        : null

  // A generation outliving the box that started it must not keep running.
  useEffect(() => () => controllerRef.current?.abort(), [])

  const cancel = useCallback(() => {
    controllerRef.current?.abort()
  }, [])

  const generate = useCallback(async (): Promise<string | null> => {
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    setError(null)
    setPreview("")
    setGenerating(true)
    try {
      const draftKey = scope?.draftKey ?? rootDir
      const changes = scope?.changes ?? useGitStore.getState().status?.staged ?? []
      const diffText = await (scope
        ? readListedDiff(rootDir, changes, STAGED_DIFF_READ_BYTES)
        : gitDiffStagedAll(rootDir, STAGED_DIFF_READ_BYTES))
      if (controller.signal.aborted) return null
      if (!diffText.trim()) {
        toast.info(t(scope ? "commit.ai.noText" : "commit.ai.noStaged"))
        return null
      }

      if (diffText.length > DEFAULT_DIFF_CHAR_BUDGET) toast.info(t("commit.ai.truncated"))

      // PII gate: redact-and-send across diff, draft, staged file paths, and
      // custom instructions so nothing unredacted reaches the outbound prompt.
      const diff = gate(diffText)
      const draft = gate(useGitStore.getState().commitDraft[draftKey] ?? "")
      const customInstructions =
        config.customInstructions !== undefined ? gate(config.customInstructions) : undefined
      const staged = changes.map((f) => ({
        gate: gate(f.path),
        status: f.status,
      }))
      const gates = [diff, draft, ...(customInstructions ? [customInstructions] : [])].concat(
        staged.map((f) => f.gate)
      )
      if (!diff.ok || !draft.ok || gates.some((g) => !g.ok)) {
        toast.error(t("commit.ai.withheld"))
        return null
      }
      if (gates.some((g) => g.ok && g.redacted)) toast.warning(t("commit.ai.redacted"))
      const textOf = (g: GatedText) => (g.ok ? g.text : "")
      const files = staged.map((f) => ({ path: textOf(f.gate), status: f.status }))

      const gatedConfig =
        customInstructions !== undefined
          ? { ...config, customInstructions: textOf(customInstructions) }
          : config
      const input = {
        diffText: diff.text,
        files,
        config: gatedConfig,
        draftHint: draft.text,
      }

      // The instructions resolve in the workspace that mounts this repository
      // (ADR-0236), so a workspace's commit conventions reach only its repos.
      // A repository on a paired host is not mounted by a local workspace.
      const local = parseGitTarget(rootDir)
      const workspaceId =
        local.kind === "local" ? await findWorkspaceIdForPath(local.repoPath) : null
      const promptContext: PromptResolutionContext = workspaceId ? { workspaceId } : {}

      let message: string
      if (target.kind === "model") {
        // Resolve the model via the shared utility-client path (honors the
        // provider/model override, falls back to the chat default).
        const clientArgs: BuildUtilityClientArgs = {
          session: null,
          appSettings: settings,
          override: { providerOverride: config.providerOverride, model: config.model },
          featureId: "git.commitMessage",
        }
        const client = buildUtilityLlmClient(clientArgs)
        if (!client) {
          const barred = utilityCallRefusal(clientArgs) === "data-policy"
          toast.error(t(barred ? "aiDataPolicy" : "commit.ai.failed"))
          return null
        }
        message = await generateCommitMessage(input, client, {
          onText: setPreview,
          abortSignal: controller.signal,
          promptContext,
        })
      } else {
        const texts = await resolveCommitPromptTexts(gatedConfig, promptContext)
        if (controller.signal.aborted) return null
        const raw = await runCommitMessageAgent(
          target,
          {
            prompt: buildCommitAgentPrompt(input, texts),
            systemPrompt: buildCommitAgentSystemPrompt(gatedConfig, texts),
            // A repository on a paired host is not a directory this machine's
            // agent can open; the diff in the prompt is all it gets.
            ...(local.kind === "local" ? { workingDirectory: local.repoPath } : {}),
            signal: controller.signal,
            onText: (text) => setPreview(extractCommitMessage(text)),
          },
          await loadAgentDeps()
        )
        message = extractCommitMessage(raw)
      }

      if (controller.signal.aborted) return null
      if (!message) {
        toast.error(t("commit.ai.failed"))
        return null
      }
      setCommitDraft(draftKey, message)
      return message
    } catch (err) {
      if (
        err instanceof CommitAgentAbortedError ||
        (target.kind === "model" && controller.signal.aborted)
      )
        return null
      const message = err instanceof Error ? err.message : String(err)
      setError(message)
      toast.error(t("commit.ai.failed"), { description: message })
      return null
    } finally {
      if (controllerRef.current === controller) {
        controllerRef.current = null
        setGenerating(false)
        setPreview("")
      }
    }
  }, [rootDir, scope, settings, config, target, setCommitDraft, t])

  return { generating, preview, error, agentName, generate, cancel }
}
