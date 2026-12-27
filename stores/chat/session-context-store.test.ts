/** @jest-environment jsdom */

import "fake-indexeddb/auto"
import { act, renderHook, waitFor } from "@testing-library/react"
import type { SdkContextUsage } from "@cognia/agent-config-types"

import { getDb } from "@/lib/db/schema"
import { setSessionContextSnapshot, markSessionReadOnHost } from "@/lib/db/session-state"
import { upsertSessionUsage } from "@/lib/db/session-usage"
import {
  useSessionContextSnapshot,
  useSessionContextStore,
} from "@/stores/chat/session-context-store"

const SNAP: SdkContextUsage = {
  totalTokens: 42_000,
  maxTokens: 200_000,
  percentage: 21,
  categories: [{ name: "Messages", tokens: 30_000 }],
}

async function seedSession(id: string) {
  const db = getDb()
  await db.sessions.put({
    id,
    title: id,
    createdAt: 1,
    updatedAt: 1,
  } as never)
}

beforeEach(async () => {
  useSessionContextStore.getState().reset()
  const db = getDb()
  await db.sessions.clear()
  await db.sessionState.clear()
  await db.sessionUsage.clear()
})

describe("session-context-store", () => {
  it("persists snapshots to Dexie sessionState and survives read/unread writes", async () => {
    await seedSession("s1")
    useSessionContextStore.getState().recordSnapshot("s1", {
      sdkUsage: SNAP,
      windowUsage: { contextTokens: 42_000, contextWindow: 200_000 },
      updatedAt: 1_000,
    })

    await waitFor(async () => {
      const row = await getDb().sessionState.get("s1")
      expect(row?.contextSnapshot?.sdkUsage?.totalTokens).toBe(42_000)
    })

    // Marking the session read must NOT clobber the persisted context snapshot.
    await markSessionReadOnHost("s1")
    const afterRead = await getDb().sessionState.get("s1")
    expect(afterRead?.contextSnapshot?.sdkUsage?.totalTokens).toBe(42_000)
    expect(afterRead?.contextSnapshot?.windowUsage?.contextTokens).toBe(42_000)
  })

  it("hydrates persisted SdkContextUsage across session switches without wiping", async () => {
    await seedSession("s1")
    await seedSession("s2")
    await setSessionContextSnapshot("s1", { sdkUsage: SNAP, updatedAt: 2_000 })

    const { result, rerender } = renderHook(({ id }) => useSessionContextSnapshot(id), {
      initialProps: { id: "s1" as string | null },
    })

    await waitFor(() => {
      expect(result.current?.sdkUsage?.totalTokens).toBe(42_000)
    })

    // Switch to s2, then back to s1 — s1 stays cached immediately on revisit.
    rerender({ id: "s2" })
    expect(result.current).toBeNull()
    rerender({ id: "s1" })
    expect(result.current?.sdkUsage?.totalTokens).toBe(42_000)
  })

  it("falls back to the newest Dexie sessionUsage row for windowUsage when sessionState has no snapshot", async () => {
    await seedSession("s-companion")
    await upsertSessionUsage({
      messageId: "m-1",
      sessionId: "s-companion",
      at: 3_000,
      model: "claude-sonnet-4-6",
      providerId: "anthropic",
      inputTokens: 1_000,
      outputTokens: 500,
      cacheReadTokens: 40_000,
      cacheCreationTokens: 0,
      contextTokens: 41_500,
      contextWindow: 1_000_000,
      autoCompactThreshold: 0.85,
      costUsd: 0.05,
      durationMs: 1200,
      surface: "chat",
    })

    const { result } = renderHook(() => useSessionContextSnapshot("s-companion"))
    await waitFor(() => {
      expect(result.current?.windowUsage?.contextTokens).toBe(41_500)
    })
    expect(result.current?.windowUsage?.contextWindow).toBe(1_000_000)
    expect(result.current?.windowUsage?.autoCompactThreshold).toBe(0.85)
  })

  it("merges partial updates without dropping previously stored sdkUsage or windowUsage", () => {
    act(() => {
      useSessionContextStore
        .getState()
        .recordSnapshot("s-merge", { sdkUsage: SNAP, updatedAt: 10 }, { persist: false })
      useSessionContextStore
        .getState()
        .recordSnapshot(
          "s-merge",
          { windowUsage: { contextTokens: 50_000 }, updatedAt: 20 },
          { persist: false }
        )
    })
    const snap = useSessionContextStore.getState().snapshots["s-merge"]
    expect(snap?.sdkUsage?.totalTokens).toBe(42_000)
    expect(snap?.windowUsage?.contextTokens).toBe(50_000)
  })
})
