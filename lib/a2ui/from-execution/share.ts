/**
 * Public-share builder for execution-derived A2UI interactive pages (#4, #5).
 *
 * Unlike local preview / Save-to-Mini-Apps (which remain on this device),
 * creating a public link from a conversation or workflow run crosses the
 * anonymous public egress boundary:
 *
 * - Conversation-derived pages go through `prepareAnonymousChatShare` (shared
 *   session `session.export` authorization, `withholdForReaders` personal
 *   visibility projection + sink receipts, title redaction, and minimal public
 *   scope stripping reasoning/tools/identities) BEFORE `buildConversationPage`,
 *   and bind a `bindPersonalShareSnapshot` proof.
 * - Workflow-run-derived pages go through `assertWorkflowRunPublicShareAllowed`
 *   (execution Host check, active-account run/invocation ownership check,
 *   placed-Host disclosure verdict or local `assertPersonalSink`) and bind a
 *   `bindPersonalShareSnapshot` proof.
 */

import { a2uiPayload } from "@/lib/share/payload"
import { bindPersonalShareSnapshot } from "@/lib/share/personal-snapshot"
import type { ShareBuild } from "@/lib/share/client"
import {
  assertChatShareAccess,
  DEFAULT_PUBLIC_CHAT_SHARE_SCOPE,
  prepareAnonymousChatShare,
} from "@/lib/share/chat-export"
import { assertWorkflowRunPublicShareAllowed } from "@/lib/workflow/apps/result-sharing-service"

import { buildConversationPage } from "./conversation"
import { buildWorkflowRunPage } from "./workflow-run"
import { applyEnhancement, type ExecutionPageEnhancement } from "./index"
import type { ExecutionPageLabels, ExecutionPageSource } from "./types"

export interface BuildExecutionPageShareArgs {
  source: ExecutionPageSource
  labels: ExecutionPageLabels
  /** User-edited page name. Ignored if it echoes a withheld conversation title. */
  customTitle?: string
  /** Optional AI summary enhancement; only applied when no personal content was withheld. */
  enhancement?: ExecutionPageEnhancement | null
}

function serializeA2UIApp(
  finalName: string,
  components: unknown[],
  dataModel: Record<string, unknown>
): string {
  return JSON.stringify({
    app: {
      title: finalName,
      name: finalName,
      components,
      dataModel,
      surfaceType: "inline",
    },
  })
}

export async function buildExecutionPageShare(
  args: BuildExecutionPageShareArgs
): Promise<ShareBuild> {
  const { source, labels, customTitle, enhancement } = args

  if (source.kind === "conversation") {
    const prepared = await prepareAnonymousChatShare(
      source.session,
      source.messages,
      DEFAULT_PUBLIC_CHAT_SHARE_SCOPE
    )
    let publicApp = buildConversationPage(
      { kind: "conversation", session: prepared.session, messages: prepared.messages },
      labels
    )
    const { hasPersonalRedaction } = prepared
    if (enhancement && !hasPersonalRedaction) {
      publicApp = applyEnhancement(publicApp, enhancement, labels)
    }

    // When any personal content or title was withheld, ignore customTitle
    // (which may contain an LLM-enhanced title or a minor edit of the tainted
    // original title) so protected title text can never bypass redaction (#4).
    const trimmedCustom = customTitle?.trim()
    const finalName = hasPersonalRedaction ? publicApp.name : trimmedCustom || publicApp.name

    const payload = prepared.bindProof(
      a2uiPayload(serializeA2UIApp(finalName, publicApp.components, publicApp.dataModel), finalName)
    )
    return {
      payload,
      attachments: [],
      revalidate: () => assertChatShareAccess([source.session]),
    }
  }

  let publicApp = buildWorkflowRunPage(source, labels)
  if (enhancement) {
    publicApp = applyEnhancement(publicApp, enhancement, labels)
  }
  const finalName = customTitle?.trim() || publicApp.name
  const json = serializeA2UIApp(finalName, publicApp.components, publicApp.dataModel)
  const payload = a2uiPayload(json, finalName)

  const checkDisclosure = () =>
    assertWorkflowRunPublicShareAllowed(
      source.run,
      payload.data,
      "public workflow interactive page"
    )
  await checkDisclosure()
  bindPersonalShareSnapshot(payload, checkDisclosure)

  return {
    payload,
    attachments: [],
  }
}
