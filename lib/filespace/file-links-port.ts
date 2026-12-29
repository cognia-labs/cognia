// The filespace module's implementation of the `conversation-file-links` port
// (`types/modules/ports/conversation-file-links.ts`, ADR-0250 §14).

import type { ConversationFileLinksPort } from "@/types/modules/ports/conversation-file-links"
import { copyConversationFileLink } from "./copy-link"
import { openFileSpacePath } from "./open"
import { listFileSpaceDexieEntries } from "./sources"

export const port: ConversationFileLinksPort = {
  copyLink: (input) => copyConversationFileLink(input),
  async showUpload({ sessionId, assetId }) {
    const { uploads } = await listFileSpaceDexieEntries(sessionId)
    const upload = uploads.find((entry) => entry.sourceId === assetId)
    return !!upload && (await openFileSpacePath({ sessionId, path: upload.path })) === "opened"
  },
}
