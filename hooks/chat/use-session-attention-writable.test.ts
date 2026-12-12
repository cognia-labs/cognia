/** @jest-environment jsdom */

import { renderHook } from "@testing-library/react"

let mockSnapshot: Record<string, unknown> = { target: null }
jest.mock("@/hooks/use-runtime-snapshot", () => ({
  useRuntimeSnapshot: () => mockSnapshot,
}))

import { SESSION_ATTENTION_OPERATION } from "@/lib/db/session-state"

import { useSessionAttentionWritable } from "./use-session-attention-writable"

describe("useSessionAttentionWritable", () => {
  it("is writable on a device that keeps its own conversations", () => {
    mockSnapshot = { target: { kind: "standalone" } }
    expect(renderHook(() => useSessionAttentionWritable()).result.current).toBe(true)
  })

  it("on a paired client, follows whether the Host advertises the command", () => {
    mockSnapshot = { target: { kind: "companion" }, host: { compatible: true, operations: [] } }
    expect(renderHook(() => useSessionAttentionWritable()).result.current).toBe(false)
    mockSnapshot = {
      target: { kind: "companion" },
      host: { compatible: true, operations: [SESSION_ATTENTION_OPERATION] },
    }
    expect(renderHook(() => useSessionAttentionWritable()).result.current).toBe(true)
    mockSnapshot = {
      target: { kind: "companion" },
      host: { compatible: false, operations: [SESSION_ATTENTION_OPERATION] },
    }
    expect(renderHook(() => useSessionAttentionWritable()).result.current).toBe(false)
  })
})
