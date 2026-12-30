/** @jest-environment jsdom */
import { BUILTIN_SLASH_COMMANDS, type SlashCommand } from "@/lib/slash-commands/builtin"
import { act, renderHook, waitFor } from "@testing-library/react"
import { usePluginSlashCommandExecution } from "@/hooks/chat/use-plugin-slash-commands"
import { runComposerSlashCommand } from "./composer-turn-handlers"
import {
  __resetBootCapabilitiesForTesting,
  getBootDiagnosticsSnapshot,
  markBootCapabilityReady,
  markBootCapabilityFailed,
} from "@/lib/boot/capabilities"
import {
  __resetSlashCommandsForTesting,
  bindLazySlashCommands,
  registerSlashCommand,
} from "@/lib/slash-commands/registry"
import {
  activatePluginRuntimeAccount,
  clearPluginRuntimeAccount,
} from "@/lib/plugin/security/account-runtime-gate"
import {
  setActiveRuntimeTargetContext,
  clearActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
import { parseSegments } from "@/lib/slash-commands/parse-segments"
import {
  selectComposerCitedRefs,
  selectComposerContextSelections,
  selectComposerPendingCommandOverrides,
  selectComposerReplyTo,
  useChatStore,
} from "@/stores/chat"
import { settleComposerSubmission } from "./composer-submission"
import { useComposerCommandStore } from "@/stores/chat/composer-command-store"
import { useComposerIntentStore } from "@/stores/chat/composer-intent-store"
import type { MessageReplyTo } from "@cognia/agent-config-types"

import { runComposerSubmit } from "./composer-submit"

const mockActivate = jest.fn()
jest.mock("@/lib/plugin/core/manager", () => ({
  getPluginManager: () => ({ handleActivationEvent: mockActivate }),
}))
jest.mock("@/lib/telemetry/events/track-event", () => ({ trackEvent: jest.fn() }))

const toast = { error: jest.fn(), info: jest.fn() }
jest.mock("sonner", () => ({
  toast: {
    error: (m: string) => toast.error(m),
    info: (...args: unknown[]) => toast.info(...args),
  },
}))

type Ctx = Parameters<typeof runComposerSubmit>[0]

function context(text: string, extra: Partial<Ctx> = {}, props: Partial<Ctx["props"]> = {}) {
  let value = text
  const textInput = {
    get value() {
      return value
    },
    setInput: jest.fn((next: string) => {
      value = next
    }),
    clear: jest.fn(() => {
      value = ""
    }),
  }
  const ctx = {
    props: {
      status: "ready",
      onSubmit: jest.fn(async () => true),
      onCommand: jest.fn(async () => true),
      onSubmitMemory: jest.fn(async () => true),
      onSubmitShell: jest.fn(async () => true),
      ...props,
    },
    tCommands: ((k: string) => k) as never,
    tMemory: ((k: string) => k) as never,
    tTemplateParams: ((k: string) => k) as never,
    tSendRecovery: ((k: string) => k) as never,
    nativeMobile: false,
    softKeyboard: false,
    outboundBlocked: false,
    clearAfterSendEnabled: true,
    textInput,
    attachments: { files: [] },
    staged: {
      byId: new Map(),
      order: [],
      precomputed: new Map(),
      whenSettled: async () => new Map(),
    },
    textareaRef: { current: document.createElement("textarea") },
    setTurnInFlight: jest.fn(),
    setFollowUpInFlight: jest.fn(),
    turnInFlightRef: { current: false },
    followUpInFlightRef: { current: false },
    setCaret: jest.fn(),
    setRestoredAttachments: jest.fn(),
    attachmentPrepareCountRef: { current: 0 },
    setPastedBlocks: jest.fn(),
    pastedBlocks: {},
    setCommandErrors: jest.fn(),
    sessionId: "s1",
    currentDraftRef: { current: { sessionId: "s1", text, files: [] } },
    memoryFilesAccess: "available",
    commandMap: new Map([["btw", { name: "btw" } as SlashCommand]]),
    foldedLinks: {},
    setFoldedLinks: jest.fn(),
    segments: [],
    setActiveParamId: jest.fn(),
    paramIds: [],
    effectiveBinding: undefined,
    paramDeclarations: [],
    paramTokens: [],
    noteCommandUsed: jest.fn(),
    history: { record: jest.fn() },
    routeOf: () => null,
    localActionInFlightRef: { current: false },
    acceptedPredictionRef: { current: null },
    pendingAutoSendRef: { current: null },
    ...extra,
  } as unknown as Ctx
  return { ctx, value: () => value }
}

beforeEach(() => {
  jest.clearAllMocks()
  useChatStore.getState().clear()
  useComposerIntentStore.setState({ pendingBySession: {} })
})

it("sends nothing while the box is disabled, outbound is blocked, or attachments are still preparing", async () => {
  for (const [extra, props] of [
    [{}, { disabled: true }],
    [{ outboundBlocked: true }, {}],
    [{ attachmentPrepareCountRef: { current: 1 } }, {}],
  ] as [Partial<Ctx>, Partial<Ctx["props"]>][]) {
    const { ctx } = context("hello", extra, props)
    await expect(runComposerSubmit(ctx)).resolves.toBe(false)
    expect(ctx.props.onSubmit).not.toHaveBeenCalled()
  }
})

it("rejects a second dispatch while a turn or a follow-up is still dispatching", async () => {
  const busy = context("again", { turnInFlightRef: { current: true } })
  await expect(runComposerSubmit(busy.ctx)).resolves.toBe(false)

  const followUp = context(
    "again",
    { followUpInFlightRef: { current: true } },
    { status: "streaming" }
  )
  await expect(runComposerSubmit(followUp.ctx)).resolves.toBe(false)
})

it("resumes the turn on an empty submit when the conversation can continue", async () => {
  const onResume = jest.fn(async () => undefined)
  const { ctx } = context("  ", {}, { canResume: true, onResume })

  await expect(runComposerSubmit(ctx)).resolves.toBe(true)
  expect(onResume).toHaveBeenCalled()
  expect(ctx.setTurnInFlight).toHaveBeenLastCalledWith(false)
})

it("returns false for an empty box with nothing to resume", async () => {
  const { ctx } = context("   ")
  await expect(runComposerSubmit(ctx)).resolves.toBe(false)
})

it("runs `/btw` as a local action and clears the box it came from", async () => {
  const { ctx, value } = context("/btw what is this?")

  await expect(runComposerSubmit(ctx)).resolves.toBe(true)
  expect(ctx.props.onCommand).toHaveBeenCalledWith({ name: "btw" }, "what is this?")
  expect(value()).toBe("")
  expect(ctx.localActionInFlightRef.current).toBe(false)
})

it("stops on an unfilled required parameter and lands on its chip", async () => {
  const param = { kind: "param", paramId: "module", raw: "{{module}}", start: 7, end: 17 }
  const { ctx } = context("Review {{module}}", {
    paramIds: ["module"],
    paramTokens: [param] as never,
  })

  await expect(runComposerSubmit(ctx)).resolves.toBe(false)
  expect(toast.error).toHaveBeenCalledWith("unfilled")
  expect(ctx.setCaret).toHaveBeenCalledWith(7)
  expect(ctx.setActiveParamId).toHaveBeenCalledWith("module")
  expect(ctx.props.onSubmit).not.toHaveBeenCalled()
})

it("refuses a pasted placeholder whose body is not held here, and sends one that is (F01)", async () => {
  const orphan = context("see [Pasted 6 lines #1]")
  await expect(runComposerSubmit(orphan.ctx)).resolves.toBe(false)
  expect(toast.error).toHaveBeenCalledWith("pasteMissing")
  expect(orphan.ctx.props.onSubmit).not.toHaveBeenCalled()
  expect(orphan.value()).toBe("see [Pasted 6 lines #1]")

  const held = context("see [Pasted 6 lines #1]", {
    pastedBlocks: { "[Pasted 6 lines #1]": "the whole body" },
  })
  await expect(runComposerSubmit(held.ctx)).resolves.toBe(true)
  expect(held.ctx.props.onSubmit).toHaveBeenCalledWith(
    "see the whole body",
    [],
    expect.any(Map),
    null,
    expect.any(Object),
    null
  )
})

it("records the full pasted body for ↑ recall, not the placeholder (F28)", async () => {
  const { ctx } = context("see [Pasted 6 lines #1]", {
    pastedBlocks: { "[Pasted 6 lines #1]": "the whole body" },
  })
  await runComposerSubmit(ctx)
  expect(ctx.history.record).toHaveBeenCalledWith("see the whole body")
})

it("keeps a refused message when new typing is already in the box, instead of dropping it (F02)", async () => {
  let typed: () => void = () => {}
  const onSubmit = jest.fn(async () => {
    typed()
    return false
  })
  const { ctx, value } = context("the older message", {}, { onSubmit })
  typed = () => ctx.textInput.setInput("a newer draft")

  await expect(runComposerSubmit(ctx)).resolves.toBe(false)
  // The newer draft stays where it is; the refused one waits for an empty box.
  expect(value()).toBe("a newer draft")
  expect(useComposerIntentStore.getState().pendingBySession.s1).toMatchObject({
    prompt: "the older message",
    mode: "append",
    waitForEmpty: true,
  })
  expect(toast.info).toHaveBeenCalledWith("deferred", expect.any(Object))
})

it("holds a refused message for its own conversation when the composer moved on (F02)", async () => {
  const draft = { current: { sessionId: "s1" as string | null, text: "", files: [] } }
  const onSubmit = jest.fn(async () => {
    draft.current = { sessionId: "s2", text: "", files: [] }
    return false
  })
  const { ctx, value } = context("for s1", { currentDraftRef: draft as never }, { onSubmit })

  await expect(runComposerSubmit(ctx)).resolves.toBe(false)
  expect(value()).toBe("")
  expect(useComposerIntentStore.getState().pendingBySession.s1?.prompt).toBe("for s1")
  expect(useComposerIntentStore.getState().pendingBySession.s2).toBeUndefined()
})

it("sends the reply target staged when the submit started, not one picked while it prepared (F23)", async () => {
  const replyA = { messageId: "m-a" } as unknown as MessageReplyTo
  const replyB = { messageId: "m-b" } as unknown as MessageReplyTo
  useChatStore.getState().setReplyTo(replyA, "s1")
  const { ctx } = context("answer to A", {
    staged: {
      byId: new Map(),
      order: [],
      precomputed: new Map(),
      whenSettled: async () => {
        // Picked for the next message while this one waited on extraction.
        useChatStore.getState().setReplyTo(replyB, "s1")
        return new Map()
      },
    } as never,
  })

  await expect(runComposerSubmit(ctx)).resolves.toBe(true)
  const submission = (ctx.props.onSubmit as jest.Mock).mock.calls[0][4]
  expect(submission.replyTo).toBe(replyA)
  // The next message's pick survives this send's success.
  expect(selectComposerReplyTo(useChatStore.getState(), "s1")).toBe(replyB)
})

it("sends with the extractions that settled during the wait, not the cache from the click (F33)", async () => {
  const settled = new Map([["video-1", { kind: "video" }]])
  const { ctx } = context("look at this", {
    staged: {
      byId: new Map(),
      order: [],
      precomputed: new Map(),
      whenSettled: async () => settled,
    } as never,
  })
  await runComposerSubmit(ctx)
  expect((ctx.props.onSubmit as jest.Mock).mock.calls[0][2]).toBe(settled)
})

it("gives a template command's overrides to this composer's conversation, not the focused one (F25)", async () => {
  useChatStore.getState().setActiveSession("focused")
  const text = "/audit-template details"
  const command = {
    name: "audit-template",
    template: "Review $ARGUMENTS",
    model: "audit-selected-model",
  } as SlashCommand
  const commandMap = new Map([[command.name, command]])
  const { ctx } = context(text, {
    commandMap,
    segments: parseSegments(text, (name) => commandMap.has(name)),
  })

  await expect(runComposerSubmit(ctx)).resolves.toBe(true)
  expect(selectComposerPendingCommandOverrides(useChatStore.getState(), "s1")).toEqual({
    model: "audit-selected-model",
  })
  expect(selectComposerPendingCommandOverrides(useChatStore.getState(), "focused")).toBeNull()
})

it("stops and gives the input back when a `!` or `#` first line did not run (F26)", async () => {
  useComposerCommandStore.setState({ lastMemoryTargetKey: "store:global" })
  const onSubmitShell = jest.fn(async () => false)
  const onSubmitMemory = jest.fn(async () => false)
  for (const text of ["!ls -la", "#remember this\nand then ask"]) {
    const { ctx, value } = context(text, {}, { onSubmitShell, onSubmitMemory })
    await expect(runComposerSubmit(ctx)).resolves.toBe(false)
    expect(ctx.props.onSubmit).not.toHaveBeenCalled()
    expect(value()).toBe(text)
  }
})

it("gives back only what is still unsent after a command ran, so a retry does not run it again (F27)", async () => {
  const text = "/audit-marker\nreview the note"
  const command = { name: "audit-marker", handler: jest.fn() } as unknown as SlashCommand
  const commandMap = new Map([[command.name, command]])
  const onCommand = jest.fn(async () => true)
  const onSubmit = jest.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  const { ctx, value } = context(
    text,
    { commandMap, segments: parseSegments(text, (name) => commandMap.has(name)) },
    { onCommand, onSubmit }
  )

  await expect(runComposerSubmit(ctx)).resolves.toBe(false)
  expect(value()).toBe("review the note")
  expect(onCommand).toHaveBeenCalledTimes(1)

  const retry = context(value(), {}, { onCommand, onSubmit })
  await expect(runComposerSubmit(retry.ctx)).resolves.toBe(true)
  expect(onCommand).toHaveBeenCalledTimes(1)
  expect(onSubmit).toHaveBeenLastCalledWith(
    "review the note",
    [],
    expect.any(Map),
    null,
    expect.any(Object),
    null
  )
})

it("sends an isolated prompt without sweeping staged selection chips, attachments, or draft text (#03)", async () => {
  useChatStore.getState().addContextSelection(
    {
      kind: "external",
      candidateId: "sel-1",
      title: "Safari",
      snapshot: "confidential selection draft",
      comment: "",
      sourceApp: "Safari",
      capturedAt: 1,
      origin: "accessibility",
      truncated: false,
    },
    "s1"
  )
  const stagedFile = {
    id: "f1",
    filename: "secret.pdf",
    mediaType: "application/pdf",
    url: "blob:x",
  }
  const remove = jest.fn()
  const { ctx, value } = context("unsent draft text", {
    attachments: { files: [stagedFile], remove } as never,
    attachmentPrepareCountRef: { current: 1 },
  })

  await expect(runComposerSubmit(ctx, { isolatedPrompt: "Check build status" })).resolves.toBe(true)
  expect(ctx.props.onSubmit).toHaveBeenCalledWith(
    "Check build status",
    [],
    expect.any(Map),
    undefined,
    expect.objectContaining({
      replyTo: null,
      contextSelections: [],
      citedRefs: [],
      carriedPreambles: [],
      teamFileInputs: [],
      referencedPaths: [],
      webSearchOn: false,
    }),
    null
  )
  expect(value()).toBe("unsent draft text")
  expect(remove).not.toHaveBeenCalled()
  expect(selectComposerContextSelections(useChatStore.getState(), "s1")).toHaveLength(1)
  expect(ctx.history.record).not.toHaveBeenCalled()
  // Confirm `settleComposerSubmission` leaves live draft citations untouched on isolated sends.
  const citation = { kind: "entity" as const, id: "cit-1", label: "Doc" }
  useChatStore.getState().addCitedRef(citation, "s1")
  const submitted = (ctx.props.onSubmit as jest.Mock).mock.calls[0]![4]
  expect(submitted.isolated).toBe(true)
  settleComposerSubmission("s1", { ...submitted, citedRefs: [citation] })
  expect(selectComposerCitedRefs(useChatStore.getState(), "s1")).toEqual([citation])
})

it("defers an isolated prompt and its images instead of dropping them when submit rejects early (#03)", async () => {
  const { ctx } = context("draft", {}, { disabled: true })
  const images = [{ data: "YQ==", mimeType: "image/png" }]
  await expect(
    runComposerSubmit(ctx, { isolatedPrompt: "Urgent check", isolatedImages: images })
  ).resolves.toBe(false)
  expect(useComposerIntentStore.getState().pendingBySession.s1).toMatchObject({
    prompt: "Urgent check",
    images,
    waitForEmpty: true,
  })
})

describe.each(["main", "eager"] as const)("cold plugin submit in %s", (profile) => {
  beforeEach(() => {
    __resetBootCapabilitiesForTesting(profile)
    activatePluginRuntimeAccount("acct_composer")
    setActiveRuntimeTargetContext("acct_composer", "host-a")
  })

  afterEach(() => {
    __resetSlashCommandsForTesting()
    clearActiveRuntimeTargetContext()
    clearPluginRuntimeAccount()
    __resetBootCapabilitiesForTesting("eager")
  })

  function registerResearch() {
    const handler = jest.fn(() => ({ message: "done" }))
    registerSlashCommand({
      id: "cognia-deep-research.research",
      name: "/research",
      source: "plugin",
      pluginId: "cognia-deep-research",
      handler,
    })
    return handler
  }

  function submit(text: string, extra: Partial<Ctx> = {}) {
    const pushSystemMessage = jest.fn()
    const { ctx, value } = context(text, { segments: parseSegments(text, () => false), ...extra })
    const { result } = renderHook(() => usePluginSlashCommandExecution("s1"))
    ctx.props.onCommand = jest.fn((command: SlashCommand, args: string) =>
      runComposerSlashCommand(
        {
          session: null,
          status: "idle",
          onStartNewSession: jest.fn(),
          onOpenSettings: jest.fn(),
          tCommands: ctx.tCommands,
          isMobileShell: false,
          setPermissionMode: jest.fn(),
          pushSystemMessage,
          runPluginCommand: (plugin, context) => act(() => result.current.run(plugin, context)),
        },
        command,
        args
      )
    )
    const done = runComposerSubmit(ctx)
    return { ctx, value, done, pushSystemMessage }
  }

  it.each(["research", "cognia-deep-research.research"])(
    "waits for the first /%s before routing chat",
    async (token) => {
      const { ctx, done, pushSystemMessage } = submit(`/${token} topic`)
      await waitFor(() => expect(getBootDiagnosticsSnapshot().pending).toContain("plugin-runtime"))
      expect(ctx.props.onSubmit).not.toHaveBeenCalled()
      const handler = registerResearch()
      markBootCapabilityReady("plugin-runtime")
      await expect(done).resolves.toBe(true)
      expect(handler).toHaveBeenCalledWith("topic", expect.anything())
      expect(handler).toHaveBeenCalledTimes(1)
      expect(pushSystemMessage).toHaveBeenCalledWith("done")
      expect(ctx.commandMap.has(token)).toBe(false)
      expect(ctx.props.onSubmit).not.toHaveBeenCalled()
    }
  )

  it("keeps folded URLs as context beside a late plugin command", async () => {
    const { ctx, done } = submit("docs /research", {
      foldedLinks: { docs: "https://docs.example/guide" },
    })
    const handler = registerResearch()
    markBootCapabilityReady("plugin-runtime")
    await expect(done).resolves.toBe(true)
    expect(handler).toHaveBeenCalledWith("", expect.anything())
    expect(jest.mocked(ctx.props.onSubmit).mock.calls[0][0]).toBe("https://docs.example/guide")
  })

  it.each(["missing", "rejected"])(
    "restores an unhandled draft when activation is %s and skips the rest of the batch",
    async (failure) => {
      const text = "/skill topic\n/research next\nremaining"
      const { ctx, value, done } = submit(text)
      const research = registerResearch()
      bindLazySlashCommands(() => [
        { id: "p.skill", pluginId: "p", name: "/skill", source: "plugin", activationId: "skill" },
      ])
      if (failure === "rejected") mockActivate.mockRejectedValueOnce(new Error("unavailable"))
      markBootCapabilityReady("plugin-runtime")
      await expect(done).resolves.toBe(false)
      expect(mockActivate).toHaveBeenCalledWith("onCommand:skill", { targetPluginId: "p" })
      expect(ctx.props.onSubmit).not.toHaveBeenCalled()
      expect(research).not.toHaveBeenCalled()
      expect(value()).toBe(text)
    }
  )

  it("counts a silent response as handled", async () => {
    const { ctx, value, done } = submit("/quiet")
    registerSlashCommand({
      id: "p.quiet",
      pluginId: "p",
      name: "/quiet",
      source: "plugin",
      handler: () => ({}),
    })
    markBootCapabilityReady("plugin-runtime")
    await expect(done).resolves.toBe(true)
    expect(ctx.props.onSubmit).not.toHaveBeenCalled()
    expect(value()).toBe("")
  })

  it("restores the draft when the cold registration fails", async () => {
    const { ctx, done, value } = submit("/research topic")
    await waitFor(() => expect(getBootDiagnosticsSnapshot().pending).toContain("plugin-runtime"))
    markBootCapabilityFailed("plugin-runtime", new Error("boot failed"))
    await expect(done).resolves.toBe(false)
    expect(ctx.props.onSubmit).not.toHaveBeenCalled()
    expect(ctx.props.onCommand).not.toHaveBeenCalled()
    expect(value()).toBe("/research topic")
  })

  it("does not reroute a pending submit into a replacement host", async () => {
    const { ctx, done } = submit("/research topic")
    setActiveRuntimeTargetContext("acct_composer", "host-b")
    setActiveRuntimeTargetContext("acct_composer", "host-a")
    const handler = registerResearch()
    markBootCapabilityReady("plugin-runtime")
    await expect(done).resolves.toBe(false)
    expect(ctx.props.onSubmit).not.toHaveBeenCalled()
    expect(ctx.props.onCommand).not.toHaveBeenCalled()
    expect(handler).not.toHaveBeenCalled()
  })

  it("stops a mixed batch before its shell step if the Host changes while staging", async () => {
    const { ctx, done, value } = submit("!echo example\n/research topic")
    setActiveRuntimeTargetContext("acct_composer", "host-b")
    setActiveRuntimeTargetContext("acct_composer", "host-a")
    markBootCapabilityReady("plugin-runtime")
    await expect(done).resolves.toBe(false)
    expect(ctx.props.onSubmitShell).not.toHaveBeenCalled()
    expect(ctx.props.onCommand).not.toHaveBeenCalled()
    expect(ctx.props.onSubmit).not.toHaveBeenCalled()
    expect(value()).toBe("!echo example\n/research topic")
  })

  it("does not execute the rest of a registered batch on a changed Host", async () => {
    const text = "/first\n/research topic\nremaining text"
    const commandMap = new Map<string, SlashCommand>([
      ["first", { name: "first", description: "First", scope: "builtin", handler: jest.fn() }],
      [
        "research",
        { name: "research", description: "Research", scope: "plugin", handler: jest.fn() },
      ],
    ])
    const onCommand = jest.fn(async () => {
      setActiveRuntimeTargetContext("acct_composer", "host-b")
      setActiveRuntimeTargetContext("acct_composer", "host-a")
      return true
    })
    const { ctx, value } = context(
      text,
      { commandMap, segments: parseSegments(text, (name) => commandMap.has(name)) },
      { onCommand }
    )
    await expect(runComposerSubmit(ctx)).resolves.toBe(false)
    expect(onCommand).toHaveBeenCalledTimes(1)
    expect(ctx.props.onSubmit).not.toHaveBeenCalled()
    expect(value()).toBe("/research topic\nremaining text")
  })

  it("preserves unknown slash text after successful registration", async () => {
    const { ctx, done } = submit("/unrecognized example")
    registerResearch()
    markBootCapabilityReady("plugin-runtime")
    await expect(done).resolves.toBe(true)
    expect(ctx.props.onSubmit).toHaveBeenCalledTimes(1)
    expect(jest.mocked(ctx.props.onSubmit).mock.calls[0][0]).toBe("/unrecognized example")
    expect(ctx.props.onCommand).not.toHaveBeenCalled()
  })

  it("keeps ordinary prose, URLs and native commands independent of plugin readiness", async () => {
    const { ctx, done } = submit("See /research at https://docs.example/path")
    await expect(done).resolves.toBe(true)
    expect(ctx.props.onSubmit).toHaveBeenCalledTimes(1)
    const line = "/model"
    const native = context(line, {
      segments: parseSegments(line, () => true),
      commandMap: new Map(BUILTIN_SLASH_COMMANDS.map((command) => [command.name, command])),
    })
    await expect(runComposerSubmit(native.ctx)).resolves.toBe(true)
    expect(native.ctx.props.onCommand).toHaveBeenCalledTimes(1)
    expect(getBootDiagnosticsSnapshot().pending).not.toContain("plugin-runtime")
  })
})
