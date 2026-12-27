import { useComposerIntentStore } from "./composer-intent-store"
import type { ContextRef } from "@/lib/chat/mentions/types"

beforeEach(() => {
  useComposerIntentStore.setState({ pendingBySession: {}, queuedBySession: {} })
})

it("stages and consumes one intent per session", () => {
  const intent = { candidateId: "candidate-1", prompt: "Explain this" }

  useComposerIntentStore.getState().stage("session-1", intent)
  expect(useComposerIntentStore.getState().pendingBySession["session-1"]).toEqual(intent)

  expect(useComposerIntentStore.getState().consume("session-1", "candidate-1")).toEqual(intent)
  expect(useComposerIntentStore.getState().pendingBySession["session-1"]).toBeUndefined()
})

it("carries the auto-send flag through stage and consume", () => {
  // The tray quick panel's delegate action sets it; the selection toolbar
  // never does, and its intents must keep arriving without one.
  const auto = { candidateId: "tray-req-1", prompt: "Fix the build", autoSend: true }
  useComposerIntentStore.getState().stage("session-1", auto)
  expect(useComposerIntentStore.getState().consume("session-1", "tray-req-1")).toEqual(auto)

  useComposerIntentStore.getState().stage("session-2", { candidateId: "c", prompt: "Explain" })
  expect(useComposerIntentStore.getState().consume("session-2", "c")?.autoSend).toBeUndefined()
})

it("keeps the references of an instruction-free intent behind a pending one", () => {
  const store = useComposerIntentStore.getState()
  const first = { kind: "external", candidateId: "a" } as never
  const second = { kind: "external", candidateId: "b" } as never
  store.stage("s", {
    candidateId: "a",
    prompt: "Explain",
    mode: "append",
    contextSelections: [first],
  })
  store.stage("s", { candidateId: "b", prompt: null, mode: "append", contextSelections: [second] })
  expect(store.consume("s", "b")).toMatchObject({
    prompt: "Explain",
    contextSelections: [first, second],
  })
})

it("does not consume a newer intent with a stale candidate id", () => {
  useComposerIntentStore
    .getState()
    .stage("session-1", { candidateId: "candidate-new", prompt: null })

  expect(useComposerIntentStore.getState().consume("session-1", "candidate-old")).toBeNull()
  expect(useComposerIntentStore.getState().pendingBySession["session-1"]).toBeDefined()
})

it("keeps failed handoffs deferred and prevents a merged intent from auto-sending them", () => {
  const store = useComposerIntentStore.getState()
  store.stage("main", {
    candidateId: "failed-handoff",
    prompt: "> recovered quote",
    mode: "append",
    waitForEmpty: true,
  })
  store.stage("main", { candidateId: "later", prompt: "later instruction", autoSend: true })
  expect(store.consume("main", "later")).toMatchObject({
    prompt: "> recovered quote\n\nlater instruction",
    waitForEmpty: true,
    autoSend: false,
  })
})

it("claims one-time UI effects separately by session and effect kind", () => {
  useComposerIntentStore.setState({ claimedEffects: {} })
  const store = useComposerIntentStore.getState()
  expect(store.claimEffect("a:editor", "one")).toBe(true)
  expect(store.claimEffect("a:editor", "one")).toBe(false)
  expect(store.claimEffect("b:editor", "one")).toBe(true)
  for (let i = 0; i < 100; i++) store.claimEffect("a:notification", String(i))
  expect(store.claimEffect("a:editor", "one")).toBe(false)
  expect(useComposerIntentStore.getState().claimedEffects["a:notification"]).toHaveLength(64)
})

it("does not lose restored queue input when an extension replaces the editor in the same tick", () => {
  useComposerIntentStore.setState({ pendingBySession: {} })
  const store = useComposerIntentStore.getState()
  const externalSession = { agentId: "a", sessionId: "native" }
  store.stage("local", {
    candidateId: "queue",
    prompt: "queued",
    mode: "append",
    externalSession,
    images: [{ data: "YQ==", mimeType: "image/png" }],
  })
  store.stage("local", {
    candidateId: "editor",
    prompt: "new draft",
    mode: "replace",
    externalSession,
  })
  expect(useComposerIntentStore.getState().pendingBySession.local).toMatchObject({
    prompt: "new draft\n\nqueued",
    mode: "replace",
    images: [{ data: "YQ==", mimeType: "image/png" }],
  })
})

it("preserves multiple returned quotes and a pending draft when focus is requested", () => {
  const store = useComposerIntentStore.getState()
  store.stage("main", { candidateId: "one", prompt: "> first", mode: "append" })
  store.stage("main", { candidateId: "two", prompt: "> second", mode: "append" })
  store.stage("main", { candidateId: "focus", prompt: null })
  expect(store.consume("main", "two")).toMatchObject({
    prompt: "> first\n\n> second",
    mode: "append",
  })
})

it("merges and deduplicates source citations with returned quotes", () => {
  const citation: ContextRef = {
    kind: "entity",
    id: "message:aside#answer",
    label: "Research",
  }
  const store = useComposerIntentStore.getState()
  store.stage("main", {
    candidateId: "one",
    prompt: "> conclusion",
    mode: "append",
    citations: [citation],
    waitForEmpty: true,
  })
  store.stage("main", {
    candidateId: "two",
    prompt: "> second conclusion",
    mode: "append",
    citations: [citation],
  })
  store.stage("main", { candidateId: "focus", prompt: null })
  expect(store.consume("main", "two")).toMatchObject({
    prompt: "> conclusion\n\n> second conclusion",
    citations: [citation],
    waitForEmpty: true,
    autoSend: false,
  })
})

it("merges consecutive selection prompts before consumption even without explicit append mode (#10)", () => {
  const store = useComposerIntentStore.getState()
  store.stage("main", { candidateId: "sel-1", prompt: "Please explain this." })
  store.stage("main", { candidateId: "sel-2", prompt: "Please translate into Japanese." })
  expect(store.consume("main", "sel-2")).toMatchObject({
    prompt: "Please explain this.\n\nPlease translate into Japanese.",
    mode: "append",
  })
})

it("queues auto-send intents separately from pending draft intents instead of merging them (#03)", () => {
  const store = useComposerIntentStore.getState()
  store.stage("main", { candidateId: "sel-1", prompt: "Please explain this.", mode: "append" })
  store.stage("main", { candidateId: "tray-1", prompt: "Check CI", autoSend: true })

  expect(store.consume("main", "sel-1")).toEqual({
    candidateId: "sel-1",
    prompt: "Please explain this.",
    mode: "append",
  })
  expect(useComposerIntentStore.getState().pendingBySession.main).toEqual({
    candidateId: "tray-1",
    prompt: "Check CI",
    autoSend: true,
  })
  expect(store.consume("main", "tray-1")).toEqual({
    candidateId: "tray-1",
    prompt: "Check CI",
    autoSend: true,
  })
  expect(useComposerIntentStore.getState().pendingBySession.main).toBeUndefined()
})

it("merges consecutive draft intents queued behind an auto-send intent (#03)", () => {
  const store = useComposerIntentStore.getState()
  store.stage("main", { candidateId: "tray-1", prompt: "Immediate", autoSend: true })
  store.stage("main", { candidateId: "draft-1", prompt: "First excerpt", mode: "append" })
  store.stage("main", { candidateId: "draft-2", prompt: "Replacement", mode: "replace" })

  expect(store.consume("main", "tray-1")).toMatchObject({ prompt: "Immediate", autoSend: true })
  expect(store.consume("main", "draft-2")).toMatchObject({
    prompt: "Replacement\n\nFirst excerpt",
    mode: "replace",
  })
  expect(useComposerIntentStore.getState().pendingBySession.main).toBeUndefined()
})
