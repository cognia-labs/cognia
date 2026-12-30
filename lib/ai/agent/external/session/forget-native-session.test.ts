/** @jest-environment jsdom */
import "fake-indexeddb/auto"

import type { ChatSession } from "@cognia/agent-config-types"
import { getDb } from "@/lib/db/schema"
import { getSession } from "@/lib/db/sessions"
import { useAgentRuntimeStore } from "@/stores/agent/agent-runtime-store"

import { forgetNativeSession } from "./forget-native-session"

const row = (id: string, extra: Partial<ChatSession>): ChatSession =>
  ({ id, title: id, createdAt: 1, updatedAt: 1, ...extra }) as ChatSession

const on = (agentId: string, nativeId: string): Partial<ChatSession> => ({
  engineSession: { engine: "external", agentId, nativeId, generation: "g1" },
})

describe("forgetNativeSession (EA44)", () => {
  beforeEach(async () => {
    await getDb().sessions.clear()
    useAgentRuntimeStore.setState({
      runtimeRef: { kind: "external", agentId: "codex" },
      sessionRuntimeRefs: {},
      sessionExternalLinks: {
        live: { agentId: "codex", sessionId: "gone" },
        other: { agentId: "codex", sessionId: "kept" },
      },
    })
    await getDb().sessions.bulkAdd([
      row("stored", on("codex", "gone")),
      row("sibling", on("codex-work", "gone")),
      row("same-id-elsewhere", on("pi", "gone")),
      row("other", on("codex", "kept")),
      row("import:codex:1", {
        importOwnership: "native-bound",
        importRuntimeBinding: { presetId: "codex", nativeSessionId: "gone" },
        composition: { verifiedNativeResume: true, verifiedNativeResumeAgentId: "codex" },
      } as Partial<ChatSession>),
    ])
    await forgetNativeSession(["codex", "codex-work"], "gone")
  })

  it("drops the pointer everywhere that history is read, and only there", async () => {
    expect(Object.keys(useAgentRuntimeStore.getState().sessionExternalLinks)).toEqual(["other"])
    // The transcript fence is not the agent's: it stays.
    expect((await getSession("stored"))?.engineSession).toEqual({ generation: "g1" })
    expect((await getSession("sibling"))?.engineSession).toEqual({ generation: "g1" })
    expect((await getSession("same-id-elsewhere"))?.engineSession?.nativeId).toBe("gone")
    expect((await getSession("other"))?.engineSession?.nativeId).toBe("kept")
  })

  it("leaves an import whose source was deleted to Cognia", async () => {
    expect(await getSession("import:codex:1")).toMatchObject({
      importOwnership: "cognia-owned",
      importFrozen: true,
    })
  })
})
