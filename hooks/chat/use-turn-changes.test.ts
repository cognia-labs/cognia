/**
 * @jest-environment jsdom
 */

import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { act, renderHook, waitFor } from "@testing-library/react"

import { persistCodeAdoptionTurn } from "@/lib/code-adoption/persist"
import type { CodeAdoptionTurnRow } from "@/lib/code-adoption/types"

import { useTurnChanges } from "./use-turn-changes"
import { MessageRenderProvider } from "@/components/chat/message-render-context"
import { createElement, type ComponentProps } from "react"

const SETTLE = { timeout: 5000 }

function row(over: Partial<CodeAdoptionTurnRow> = {}): CodeAdoptionTurnRow {
  return {
    id: "s1:1:e",
    runId: 1,
    sessionId: "s1",
    workspaceRoot: "/repo",
    agentKind: "in-app",
    model: null,
    ts: 1,
    totalFiles: 1,
    totalAdded: 2,
    totalRemoved: 0,
    files: [{ path: "a.ts", added: 2, removed: 0, isNew: false, hunks: [] }],
    truncated: false,
    assistantMessageId: "m1",
    ...over,
  }
}

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(restoreDb)

describe("useTurnChanges", () => {
  it("returns the record stamped with the message and follows later writes", async () => {
    await persistCodeAdoptionTurn(row())
    const { result } = renderHook(() => useTurnChanges("s1", "m1", true))
    await waitFor(() => expect(result.current?.id).toBe("s1:1:e"), SETTLE)

    await persistCodeAdoptionTurn(row({ adoptionState: "reverted" }))
    await waitFor(() => expect(result.current?.adoptionState).toBe("reverted"), SETTLE)
  })

  it("reads nothing while disabled or without a session", async () => {
    await persistCodeAdoptionTurn(row())
    const disabled = renderHook(() => useTurnChanges("s1", "m1", false))
    const sessionless = renderHook(() => useTurnChanges(null, "m1", true))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(disabled.result.current).toBeNull()
    expect(sessionless.result.current).toBeNull()
  })

  it("returns null for a message no turn record names", async () => {
    await persistCodeAdoptionTurn(row())
    const { result } = renderHook(() => useTurnChanges("s1", "other", true))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(result.current).toBeNull()
  })
})

const storelessWrapper = ({ children }: { children: React.ReactNode }) =>
  createElement(
    MessageRenderProvider,
    { value: { storeless: true } } as ComponentProps<typeof MessageRenderProvider>,
    children
  )

describe("useTurnChanges in a store-less window", () => {
  it("reads no turn record", async () => {
    await persistCodeAdoptionTurn(row())
    const { result } = renderHook(() => useTurnChanges("s1", "m1", true), {
      wrapper: storelessWrapper,
    })
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)))
    expect(result.current).toBeNull()
  })
})
