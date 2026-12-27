/** @jest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react"
import { useState } from "react"

import type { AttachmentsContext, TextInputContext } from "@/components/ai-elements/prompt-input"
import type { AttachmentCitations } from "@/lib/chat/mentions/attachment-citations"
import type { DraftAttachmentMeta } from "@/lib/db/chat-drafts"

import type { StagedAttachmentsValue } from "../staged-attachment-store"
import {
  useComposerDraftLifecycle,
  type ComposerDraftLifecycleInput,
} from "./use-composer-draft-lifecycle"

const mockToast = { info: jest.fn(), error: jest.fn() }
jest.mock("sonner", () => ({
  toast: {
    info: (...args: unknown[]) => mockToast.info(...args),
    error: (...args: unknown[]) => mockToast.error(...args),
  },
}))
jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))
const mockGetDraft = jest.fn()
const mockSetDraftDebounced = jest.fn()
jest.mock("@/lib/db/chat-drafts", () => ({
  HOME_COMPOSER_DRAFT_KEY: "composer:home",
  getDraft: (...args: unknown[]) => mockGetDraft(...args),
  setDraftDebounced: (...args: unknown[]) => mockSetDraftDebounced(...args),
}))
const mockRefreshFreshness = jest.fn()
jest.mock("@/lib/chat/mentions/selection-freshness", () => ({
  refreshSelectionFreshness: (...args: unknown[]) => mockRefreshFreshness(...args),
}))
jest.mock("@/lib/chat/mentions/selection-guard", () => ({
  isContextSelectionRef: (value: unknown) =>
    typeof value === "object" && value !== null && "id" in value,
}))
const mockStaged: Record<string, Array<{ id: string; stale?: boolean; span?: number }>> = {}
const mockAddSelection = jest.fn((selection: { id: string }, sessionId: string | null) => {
  const list = (mockStaged[sessionId ?? ""] ??= [])
  const at = list.findIndex((entry) => entry.id === selection.id)
  if (at >= 0) list[at] = selection
  else list.push(selection)
})
// The store's object-addressed swap: writes only while `expected` is staged.
const mockReplaceSelection = jest.fn(
  (expected: { id: string }, next: { id: string } | null, sessionId: string | null) => {
    const list = mockStaged[sessionId ?? ""] ?? []
    const at = list.indexOf(expected)
    if (at < 0) return false
    if (next) list[at] = next
    else list.splice(at, 1)
    return true
  }
)
jest.mock("@/stores/chat", () => ({
  useChatStore: {
    getState: () => ({
      addContextSelection: mockAddSelection,
      replaceContextSelection: mockReplaceSelection,
    }),
  },
  useComposerContextSelections: (sessionId: string | null) => mockStaged[sessionId ?? ""] ?? [],
}))
let mockPendingBySession: Record<string, unknown> = {}
const mockConsumeIntent = jest.fn((sessionId: string, candidateId: string) => {
  const item = mockPendingBySession[sessionId] as { candidateId?: string } | undefined
  if (!item || item.candidateId !== candidateId) return null
  delete mockPendingBySession[sessionId]
  return item
})
jest.mock("@/stores/chat/composer-intent-store", () => ({
  useComposerIntentStore: Object.assign(
    (select: (s: unknown) => unknown) =>
      select({ pendingBySession: mockPendingBySession, consume: mockConsumeIntent }),
    { getState: () => ({ stage: jest.fn(), consume: mockConsumeIntent }) }
  ),
}))

function textInputWith(initial: string) {
  let value = initial
  return {
    get value() {
      return value
    },
    setInput: jest.fn((next: string) => {
      value = next
    }),
  } as unknown as TextInputContext
}

type Fixed = Omit<
  ComposerDraftLifecycleInput,
  | "draftHydratedFor"
  | "setDraftHydratedFor"
  | "restoredAttachments"
  | "setRestoredAttachments"
  | "pastedBlocks"
  | "setPastedBlocks"
  | "foldedLinks"
  | "setFoldedLinks"
>

function fixed(extra: Partial<Fixed> = {}): Fixed {
  return {
    attachmentToFiles: jest.fn(async () => []),
    tCommands: ((k: string) => k) as never,
    persistDrafts: true,
    textValue: "",
    textInput: textInputWith(""),
    attachments: { files: [], clear: jest.fn(), add: jest.fn() } as unknown as AttachmentsContext,
    staged: {
      byId: new Map(),
      order: [],
      seedIncoming: jest.fn(),
    } as unknown as StagedAttachmentsValue,
    attachmentCitations: {
      citationOf: () => undefined,
      expect: jest.fn(),
    } as unknown as AttachmentCitations,
    textareaRef: { current: null },
    turnInFlight: false,
    followUpInFlight: false,
    isComposing: false,
    acceptFiles: jest.fn(async () => []),
    sessionId: "s1",
    setTemplateBinding: jest.fn(),
    setPendingLaunchSpec: jest.fn(),
    setActiveParamId: jest.fn(),
    effectiveBinding: undefined,
    pendingAutoSendRef: { current: null },
    submit: jest.fn(async () => true),
    props: {},
    ...extra,
  }
}

/** The hook with the composer's own state around it, as `Composer` holds it. */
function renderLifecycle(initial: Fixed) {
  return renderHook(
    (deps: Fixed) => {
      const [draftHydratedFor, setDraftHydratedFor] = useState<string | null>(null)
      const [restoredAttachments, setRestoredAttachments] = useState<DraftAttachmentMeta[]>([])
      const [pastedBlocks, setPastedBlocks] = useState<Record<string, string>>({})
      const [foldedLinks, setFoldedLinks] = useState<Record<string, string>>({})
      useComposerDraftLifecycle({
        ...deps,
        draftHydratedFor,
        setDraftHydratedFor,
        restoredAttachments,
        setRestoredAttachments,
        pastedBlocks,
        setPastedBlocks,
        foldedLinks,
        setFoldedLinks,
      })
      return { draftHydratedFor, restoredAttachments, pastedBlocks, foldedLinks }
    },
    { initialProps: initial }
  )
}

function savesFor(key: string) {
  return mockSetDraftDebounced.mock.calls.filter((call) => call[0] === key)
}

beforeEach(() => {
  jest.clearAllMocks()
  mockPendingBySession = {}
  for (const key of Object.keys(mockStaged)) delete mockStaged[key]
  mockGetDraft.mockResolvedValue(null)
  mockRefreshFreshness.mockResolvedValue({ selections: [] })
})

it("clears the box for a new conversation and brings its saved draft back", async () => {
  mockGetDraft.mockResolvedValue({ text: "half a thought", foldedLinks: { a: "b" } })
  const deps = fixed()
  const { result } = renderLifecycle(deps)

  expect(deps.attachments.clear).toHaveBeenCalled()
  expect(deps.setTemplateBinding).toHaveBeenCalledWith(undefined)
  await waitFor(() => expect(result.current.draftHydratedFor).toBe("s1"))
  expect(mockGetDraft).toHaveBeenCalledWith("s1")
  expect(deps.textInput.value).toBe("half a thought")
  expect(result.current.foldedLinks).toEqual({ a: "b" })
})

it("names the attachments it could not bring back", async () => {
  const lost = { name: "big.pdf", size: 1, mediaType: "application/pdf" }
  mockGetDraft.mockResolvedValue({ text: "", attachments: [lost] })
  const { result } = renderLifecycle(fixed())

  await waitFor(() => expect(result.current.restoredAttachments).toEqual([lost]))
  expect(mockToast.info).toHaveBeenCalledWith("toast")
})

it("keeps what was typed while the draft was loading", async () => {
  let release: (row: unknown) => void = () => {}
  mockGetDraft.mockImplementation(() => new Promise((r) => (release = r)))
  const deps = fixed()
  const { result } = renderLifecycle(deps)

  deps.textInput.setInput("typed")
  await act(async () => release({ text: "saved" }))
  await waitFor(() => expect(result.current.draftHydratedFor).toBe("s1"))
  expect(deps.textInput.value).toBe("typed")
})

it("saves only once the draft is restored, and never when drafts are off", async () => {
  const deps = fixed({ textValue: "next words" })
  const { result } = renderLifecycle(deps)
  // Not before the stored copy is in the box: the empty box would overwrite it.
  expect(mockSetDraftDebounced).not.toHaveBeenCalled()
  await waitFor(() => expect(result.current.draftHydratedFor).toBe("s1"))
  expect(mockSetDraftDebounced).toHaveBeenLastCalledWith(
    "s1",
    "next words",
    [],
    undefined,
    expect.objectContaining({
      templateBinding: null,
      foldedLinks: {},
      contextSelections: [],
      pastedBlocks: {},
      onError: expect.any(Function),
    })
  )

  jest.clearAllMocks()
  const off = renderLifecycle(fixed({ persistDrafts: false, textValue: "x" }))
  await waitFor(() => expect(off.result.current.draftHydratedFor).toBe("s1"))
  expect(mockGetDraft).not.toHaveBeenCalled()
  expect(mockSetDraftDebounced).not.toHaveBeenCalled()
})

it("brings folded pastes back with their placeholders and saves the ones still in the text (F01)", async () => {
  mockGetDraft.mockResolvedValue({
    text: "see [Pasted 6 lines #1]",
    pastedBlocks: { "[Pasted 6 lines #1]": "body one", "[Pasted 2 lines #2]": "body two" },
  })
  const deps = fixed()
  const { result, rerender } = renderLifecycle(deps)
  await waitFor(() => expect(result.current.draftHydratedFor).toBe("s1"))
  expect(result.current.pastedBlocks).toEqual({
    "[Pasted 6 lines #1]": "body one",
    "[Pasted 2 lines #2]": "body two",
  })

  rerender({ ...deps, textValue: "see [Pasted 6 lines #1]" })
  expect(mockSetDraftDebounced.mock.calls.at(-1)?.[4]).toMatchObject({
    pastedBlocks: { "[Pasted 6 lines #1]": "body one" },
  })
})

it("empties the box on a switch even with drafts off (F14)", async () => {
  const deps = fixed({ persistDrafts: false })
  const { result, rerender } = renderLifecycle(deps)
  await waitFor(() => expect(result.current.draftHydratedFor).toBe("s1"))
  deps.textInput.setInput("written in s1")
  const clears = (deps.attachments.clear as jest.Mock).mock.calls.length

  rerender({ ...deps, sessionId: "s2" })
  await waitFor(() => expect(result.current.draftHydratedFor).toBe("s2"))
  expect(deps.textInput.value).toBe("")
  expect((deps.attachments.clear as jest.Mock).mock.calls.length).toBeGreaterThan(clears)
  expect(mockSetDraftDebounced).not.toHaveBeenCalled()
})

it("restores A after an A → B → A bounce that beat B's read, and never saves B's empty box as A (F16)", async () => {
  const reads: Record<string, Array<(row: unknown) => void>> = {}
  mockGetDraft.mockImplementation(
    (key: string) => new Promise((resolve) => (reads[key] ??= []).push(resolve))
  )
  const deps = fixed()
  const { result, rerender } = renderLifecycle(deps)
  await act(async () => reads.s1[0]({ text: "draft of A" }))
  await waitFor(() => expect(result.current.draftHydratedFor).toBe("s1"))
  expect(deps.textInput.value).toBe("draft of A")
  mockSetDraftDebounced.mockClear()

  // To B; back to A before B's read lands.
  rerender({ ...deps, sessionId: "s2" })
  await waitFor(() => expect(reads.s2).toHaveLength(1))
  rerender({ ...deps, sessionId: "s1" })
  await waitFor(() => expect(reads.s1).toHaveLength(2))
  expect(savesFor("s1")).toEqual([])

  await act(async () => reads.s2[0]({ text: "draft of B" }))
  await act(async () => reads.s1[1]({ text: "draft of A" }))
  await waitFor(() => expect(result.current.draftHydratedFor).toBe("s1"))
  expect(deps.textInput.value).toBe("draft of A")
  // Nothing was saved as A before A's own copy was back in the box.
  expect(savesFor("s1").every((call) => call[1] === "")).toBe(true)
  expect(savesFor("s2")).toEqual([])
})

it("stages stored chips before the draft counts as restored, however slow the freshness check (F17)", async () => {
  const chip = { id: "chip-1" }
  mockGetDraft.mockResolvedValue({ text: "", contextSelections: [chip] })
  let refresh: (value: unknown) => void = () => {}
  mockRefreshFreshness.mockImplementation(() => new Promise((resolve) => (refresh = resolve)))
  const { result } = renderLifecycle(fixed())

  await waitFor(() => expect(result.current.draftHydratedFor).toBe("s1"))
  expect(mockAddSelection).toHaveBeenCalledWith(chip, "s1")
  expect(mockStaged.s1).toEqual([chip])

  // The refresh lands after hydration and still updates the staged chip.
  await act(async () => refresh({ selections: [{ id: "chip-1", stale: true }] }))
  expect(mockStaged.s1).toEqual([{ id: "chip-1", stale: true }])
})

// C02: the re-check of a restored chip lands on that chip only. A version the
// user made while it ran — a widened span, a re-read body — is theirs to keep.
it("leaves a chip changed or removed during the restore's freshness check as the user left it", async () => {
  const widened = { id: "chip-1" }
  const removed = { id: "chip-2" }
  const untouched = { id: "chip-3" }
  mockGetDraft.mockResolvedValue({ text: "", contextSelections: [widened, removed, untouched] })
  let refresh: (value: unknown) => void = () => {}
  mockRefreshFreshness.mockImplementation(() => new Promise((resolve) => (refresh = resolve)))
  const { result } = renderLifecycle(fixed())
  await waitFor(() => expect(result.current.draftHydratedFor).toBe("s1"))

  const newer = { id: "chip-1", span: 3 }
  mockStaged.s1 = [newer, untouched]
  await act(async () =>
    refresh({
      selections: [
        { id: "chip-1", stale: true },
        { id: "chip-2", stale: true },
        { id: "chip-3", stale: true },
      ],
    })
  )
  expect(mockStaged.s1).toEqual([newer, { id: "chip-3", stale: true }])
})

it("keeps the not-restored reminders and the chip order in every save (F30, F31)", async () => {
  const lost = { name: "gone.pdf", size: 1, mediaType: "application/pdf" }
  mockGetDraft.mockResolvedValue({ text: "", attachments: [lost] })
  const files = [
    { id: "a", filename: "a.txt", mediaType: "text/plain", url: "blob:a" },
    { id: "b", filename: "b.txt", mediaType: "text/plain", url: "blob:b" },
  ]
  const deps = fixed({
    attachments: { files, clear: jest.fn(), add: jest.fn() } as unknown as AttachmentsContext,
    staged: {
      byId: new Map([
        ["a", { sizeBytes: 1 }],
        ["b", { sizeBytes: 2 }],
      ]),
      order: ["b", "a"],
      seedIncoming: jest.fn(),
    } as unknown as StagedAttachmentsValue,
  })
  const { result, rerender } = renderLifecycle(deps)
  await waitFor(() => expect(result.current.restoredAttachments).toEqual([lost]))

  rerender({ ...deps, textValue: "typed after restore" })
  const saved = mockSetDraftDebounced.mock.calls.at(-1)?.[2] as DraftAttachmentMeta[]
  expect(saved.map((file) => file.name)).toEqual(["b.txt", "a.txt", "gone.pdf"])
})

it("keeps the welcome composer's first question under a key of its own, and says when a save fails (F11)", async () => {
  mockGetDraft.mockResolvedValue({ text: "first question" })
  const deps = fixed({ sessionId: null })
  const { result, rerender } = renderLifecycle(deps)
  await waitFor(() => expect(result.current.draftHydratedFor).toBe("composer:home"))
  expect(mockGetDraft).toHaveBeenCalledWith("composer:home")
  expect(deps.textInput.value).toBe("first question")

  rerender({ ...deps, textValue: "first question, edited" })
  const call = savesFor("composer:home").at(-1)
  expect(call?.[1]).toBe("first question, edited")
  const options = call?.[4] as { onError: (error: unknown) => void }
  options.onError(new Error("QuotaExceededError"))
  expect(mockToast.error).toHaveBeenCalledWith("saveFailed", { id: "composer-draft-save-failed" })
})

it("dispatches auto-send intents through isolated submit without altering the existing draft (#03)", async () => {
  mockGetDraft.mockResolvedValue({ text: "existing selection draft" })
  mockPendingBySession = {
    s1: { candidateId: "tray-req-1", prompt: "Run CI check", autoSend: true },
  }
  const submit = jest.fn(async () => true)
  const deps = fixed({ submit })
  const { result } = renderLifecycle(deps)

  await waitFor(() => expect(result.current.draftHydratedFor).toBe("s1"))
  await waitFor(() =>
    expect(submit).toHaveBeenCalledWith({
      isolatedPrompt: "Run CI check",
      isolatedCitations: undefined,
    })
  )
  expect(deps.textInput.value).toBe("existing selection draft")
  expect(deps.pendingAutoSendRef.current).toBeNull()
})

it("puts a staged intent and its references into the welcome composer", async () => {
  mockPendingBySession = {
    "composer:home": {
      candidateId: "selection-1",
      prompt: "Explain this",
      mode: "append",
      contextSelections: [{ id: "quote" }],
    },
  }
  mockGetDraft.mockResolvedValue({ text: "Half a question" })
  const deps = fixed({ sessionId: null as never })
  renderLifecycle(deps)
  await waitFor(() =>
    expect(mockConsumeIntent).toHaveBeenCalledWith("composer:home", "selection-1")
  )
  expect(deps.textInput.value).toBe("Half a question\n\nExplain this")
  expect(mockAddSelection).toHaveBeenCalledWith({ id: "quote" }, null)
})

it("holds a queued auto-send intent while another turn dispatch is in flight (#03)", async () => {
  mockPendingBySession = {
    s1: { candidateId: "tray-req-2", prompt: "Second check", autoSend: true },
  }
  const submit = jest.fn(async () => true)
  const deps = fixed({ submit, turnInFlight: true })
  const { result, rerender } = renderLifecycle(deps)

  await waitFor(() => expect(result.current.draftHydratedFor).toBe("s1"))
  expect(submit).not.toHaveBeenCalled()
  expect(mockPendingBySession.s1).toBeDefined()

  rerender({ ...deps, turnInFlight: false })
  await waitFor(() =>
    expect(submit).toHaveBeenCalledWith({
      isolatedPrompt: "Second check",
      isolatedCitations: undefined,
    })
  )
})
