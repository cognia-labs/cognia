/** @jest-environment jsdom */
import { renderHook } from "@testing-library/react"

import type { NeedsYouReason } from "@/lib/chat/conversation-attention"
import { useAskUserStore } from "@/stores/agent/ask-user-store"
import { useExternalElicitationStore } from "@/stores/agent/external-elicitation-store"
import { useChatStore } from "@/stores/chat"
import { useNeedsYouLines } from "./use-needs-you-lines"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${Object.values(values).join(",")}` : key,
}))

const lines = (reasons: Record<string, NeedsYouReason[]>) => {
  const needsYou = new Map(Object.entries(reasons))
  return Object.fromEntries(renderHook(() => useNeedsYouLines(needsYou)).result.current)
}

beforeEach(() => {
  useChatStore.setState({ sessions: {} })
  useAskUserStore.setState({ active: null, queue: [] })
  useExternalElicitationStore.setState({ bySession: {} })
})

it("says what an approval is for, and falls back to the plain reason", () => {
  useChatStore.setState({
    sessions: {
      a: { pendingApprovals: [{ toolName: "Bash", input: { command: "pnpm test" } }] },
      b: { pendingApprovals: [] },
    } as never,
  })
  expect(lines({ a: ["approval"], b: ["approval"] })).toEqual({
    a: "approval:Bash: pnpm test",
    b: "approvalPlain",
  })
})

it("shows the first question a conversation asked, on one line", () => {
  const ask = (sessionId: string, question: string) => ({ sessionId, request: { question } })
  useAskUserStore.setState({
    active: ask("a", "Which\n  recipient?"),
    queue: [ask("a", "A later one"), ask("b", "Ship it?")],
  } as never)
  expect(lines({ a: ["question"], b: ["question"], c: ["question"] })).toEqual({
    a: "Which recipient?",
    b: "Ship it?",
    c: "question",
  })
})

it("shows an external agent's request, and how a run failed", () => {
  useExternalElicitationStore.setState({
    bySession: { a: [{ request: { message: "Pick a region" } }] },
  } as never)
  useChatStore.setState({
    sessions: {
      b: { status: "error", errorMessage: "Out of quota" },
      c: { status: "error", errorMessage: null },
    } as never,
  })
  expect(lines({ a: ["elicitation"], b: ["error"], c: ["error"] })).toEqual({
    a: "Pick a region",
    b: "error:Out of quota",
    c: "errorPlain",
  })
})

it("speaks for the first reason when a conversation has several", () => {
  useChatStore.setState({
    sessions: { a: { status: "error", errorMessage: "Boom", pendingApprovals: [] } } as never,
  })
  expect(lines({ a: ["approval", "error"] })).toEqual({ a: "approvalPlain" })
})
