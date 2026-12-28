/** @jest-environment jsdom */
import type { ComposerMemoryTarget } from "@/lib/chat/memory-target"
import type { SlashCommand } from "@/lib/slash-commands/builtin"
import type { ChatSession } from "@cognia/agent-config-types"

import { useComposerTeamInputsStore } from "@/stores/chat/composer-team-inputs-store"
import { useChatStore } from "@/stores/chat"
import { desktopElementSelection } from "@/lib/chat/desktop-element-selection"
import { OutboundQueueFullError } from "@/lib/db/outbound-jobs"

import {
  runComposerMemorySubmit,
  runComposerShellSubmit,
  runComposerSlashCommand,
  runComposerTurn,
} from "./composer-turn-handlers"

const toast = { error: jest.fn(), success: jest.fn() }
jest.mock("sonner", () => ({
  toast: { error: (m: string) => toast.error(m), success: (m: string) => toast.success(m) },
}))
jest.mock("@/lib/telemetry/events/track-event", () => ({
  trackEvent: jest.fn(async () => undefined),
}))
const rememberFact = jest.fn()
jest.mock("@/lib/memory/write/remember-fact", () => ({
  rememberFact: (...args: unknown[]) => rememberFact(...args),
}))
const sendManualMessageToConversation = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/inbox/manual-send", () => ({
  UnsupportedPlatformAttachmentsError: class extends Error {},
  sendManualMessageToConversation: (...args: unknown[]) => sendManualMessageToConversation(...args),
}))

// The `!` runners: a line in an SSH workspace must reach only the remote one.
const mockStartSshShellLine = jest.fn(async (..._args: unknown[]) => ({}))
jest.mock("@/lib/shell-intelligence/ssh-shell-run", () => ({
  startSshShellLine: (...args: unknown[]) => mockStartSshShellLine(...args),
}))
const mockSshUnavailable = jest.fn((): "not-desktop" | "remote-host" | null => null)
jest.mock("@/lib/terminal/lightweight-ssh-workspace", () => ({
  lightweightSshWorkspaceUnavailable: () => mockSshUnavailable(),
}))
const mockStartShellJob = jest.fn()
jest.mock("@/lib/shell-intelligence/shell-job", () => ({
  ...jest.requireActual("@/lib/shell-intelligence/shell-job"),
  startShellJob: (...args: unknown[]) => mockStartShellJob(...args),
}))
const mockRunShellLine = jest.fn()
jest.mock("@/lib/shell-intelligence/execute", () => ({
  ...jest.requireActual("@/lib/shell-intelligence/execute"),
  runShellLine: (...args: unknown[]) => mockRunShellLine(...args),
}))
const mockRunInTerminalDock = jest.fn()
jest.mock("@/lib/terminal/run-in-dock", () => ({
  runInTerminalDock: (...args: unknown[]) => mockRunInTerminalDock(...args),
}))

// Pass-throughs by default, so a test can hold one of them pending.
const buildLinkContextBlocks = jest.fn()
jest.mock("@/lib/chat/link-context", () => {
  const actual = jest.requireActual("@/lib/chat/link-context")
  return {
    ...actual,
    buildLinkContextBlocks: (...args: unknown[]) => buildLinkContextBlocks(...args),
  }
})
const refreshSelectionFreshness = jest.fn()
jest.mock("@/lib/chat/mentions/selection-freshness", () => {
  const actual = jest.requireActual("@/lib/chat/mentions/selection-freshness")
  return {
    ...actual,
    refreshSelectionFreshness: (...args: unknown[]) => refreshSelectionFreshness(...args),
  }
})

const t = ((key: string) => key) as never
type SlashCtx = Parameters<typeof runComposerSlashCommand>[0]

function slashContext(extra: Partial<SlashCtx> = {}): SlashCtx {
  return {
    session: { id: "s1", kind: "direct" } as ChatSession,
    onStartNewSession: jest.fn(),
    onOpenSettings: jest.fn(),
    tCommands: t,
    status: "ready",
    setPermissionMode: jest.fn(),
    pushSystemMessage: jest.fn(),
    runPluginCommand: jest.fn(async () => true),
    isMobileShell: false,
    ...extra,
  } as unknown as SlashCtx
}

beforeEach(() => {
  jest.clearAllMocks()
  const linkContext = jest.requireActual("@/lib/chat/link-context")
  const freshness = jest.requireActual("@/lib/chat/mentions/selection-freshness")
  buildLinkContextBlocks.mockImplementation(linkContext.buildLinkContextBlocks)
  refreshSelectionFreshness.mockImplementation(freshness.refreshSelectionFreshness)
})

describe("runComposerSlashCommand", () => {
  it("runs a command's handler with this conversation's context", async () => {
    const handler = jest.fn(async () => undefined)
    const ctx = slashContext()

    await expect(
      runComposerSlashCommand(ctx, { name: "compact", handler } as unknown as SlashCommand, "now")
    ).resolves.toBe(true)
    expect(handler).toHaveBeenCalledWith(
      expect.objectContaining({ args: "now", activeSessionId: "s1", isAside: false })
    )
  })

  it("lets the command reach the composer it was typed in", async () => {
    const handler = jest.fn(async () => undefined)
    const composer = { insertIntoDraft: () => true, openModelPicker: () => true }
    await runComposerSlashCommand(
      slashContext(),
      { name: "model", handler } as unknown as SlashCommand,
      "",
      undefined,
      composer
    )
    expect(handler).toHaveBeenCalledWith(expect.objectContaining(composer))
  })

  it("hands a plugin command to the plugin runner", async () => {
    const ctx = slashContext()
    const cmd = { name: "lint", scope: "plugin", handler: jest.fn() } as unknown as SlashCommand

    await expect(runComposerSlashCommand(ctx, cmd, "")).resolves.toBe(true)
    expect(ctx.runPluginCommand).toHaveBeenCalledWith(cmd, expect.objectContaining({ args: "" }))
    expect(cmd.handler).not.toHaveBeenCalled()
  })

  it("reports a failed handler", async () => {
    const ctx = slashContext()
    const failing = {
      name: "boom",
      handler: jest.fn(async () => {
        throw new Error("nope")
      }),
    } as unknown as SlashCommand
    await expect(runComposerSlashCommand(ctx, failing, "")).resolves.toBe(true)
    expect(toast.error).toHaveBeenLastCalledWith("nope")
  })
})

describe("runComposerShellSubmit", () => {
  it("needs a line and a working directory", async () => {
    const ctx = {
      session: null,
      tShell: t,
      shellJobCopy: {},
      shell: { availability: "full", shell: { path: "/bin/zsh" } },
      cwd: null,
      pushSystemMessage: jest.fn(),
    } as unknown as Parameters<typeof runComposerShellSubmit>[0]

    await expect(runComposerShellSubmit(ctx, "   ")).resolves.toBe(false)
    await expect(runComposerShellSubmit(ctx, "ls")).resolves.toBe(false)
    expect(toast.error).toHaveBeenCalledWith("needsCwd")
  })

  describe("in a conversation bound to a lightweight SSH workspace", () => {
    const binding = { kind: "ssh" as const, profileId: "ssh-1", remoteRoot: "/srv/app" }
    const tWithValues = ((key: string, values?: Record<string, unknown>) =>
      values ? `${key}:${JSON.stringify(values)}` : key) as never
    function sshContext() {
      return {
        session: {
          id: "remote",
          kind: "direct",
          executionContext: {
            location: "local",
            workspaceBinding: binding,
            projectId: "",
            projectRoot: "",
          },
        } as ChatSession,
        tShell: tWithValues,
        shellJobCopy: { noOutput: "none" },
        shell: { availability: "full", shell: { path: "/bin/zsh" } },
        // No local directory: the remote root is where the line runs.
        cwd: null,
        pushSystemMessage: jest.fn(),
      } as unknown as Parameters<typeof runComposerShellSubmit>[0]
    }
    function expectNothingLocal() {
      expect(mockStartShellJob).not.toHaveBeenCalled()
      expect(mockRunShellLine).not.toHaveBeenCalled()
      expect(mockRunInTerminalDock).not.toHaveBeenCalled()
      expect(toast.error).not.toHaveBeenCalledWith("needsCwd")
    }

    it("runs the line on the SSH host as a session job, never on this machine", async () => {
      const ctx = sshContext()
      await expect(runComposerShellSubmit(ctx, "  make test ")).resolves.toBe(true)
      expect(mockStartSshShellLine).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: "remote",
          binding,
          line: "make test",
          copy: ctx.shellJobCopy,
          transcript: expect.objectContaining({ upsert: expect.any(Function) }),
          // The Job Center lists it under the same label as a local line.
          label: "job.label",
        })
      )
      expect(ctx.pushSystemMessage).not.toHaveBeenCalled()
      expectNothingLocal()
    })

    it("says why it cannot run off the desktop or while another Host drives it", async () => {
      for (const [reason, key] of [
        ["not-desktop", "ssh.notDesktop"],
        ["remote-host", "ssh.remoteHost"],
      ] as const) {
        mockSshUnavailable.mockReturnValueOnce(reason)
        const ctx = sshContext()
        await expect(runComposerShellSubmit(ctx, "ls")).resolves.toBe(true)
        expect(ctx.pushSystemMessage).toHaveBeenCalledWith(`${key}:{"cmd":"ls"}`)
      }
      expect(mockStartSshShellLine).not.toHaveBeenCalled()
      expectNothingLocal()
    })

    it("sends a command that needs a terminal to the SSH tab instead of a local one", async () => {
      const ctx = sshContext()
      await expect(runComposerShellSubmit(ctx, "vim README.md")).resolves.toBe(true)
      expect(ctx.pushSystemMessage).toHaveBeenCalledWith('ssh.interactive:{"cmd":"vim README.md"}')
      expect(mockStartSshShellLine).not.toHaveBeenCalled()
      expectNothingLocal()
    })
  })
})

describe("runComposerMemorySubmit", () => {
  const ctx = { session: { id: "s1" }, tMemory: t, cwd: "/repo" } as unknown as Parameters<
    typeof runComposerMemorySubmit
  >[0]
  const store = { target: "store", scope: "global" } as ComposerMemoryTarget

  it("remembers a fact in the store", async () => {
    rememberFact.mockResolvedValue({ ok: true })
    await expect(runComposerMemorySubmit(ctx, store, "use pnpm")).resolves.toBe(true)
    expect(rememberFact).toHaveBeenCalledWith({
      text: "use pnpm",
      scope: "global",
      sessionId: "s1",
    })
    expect(toast.success).toHaveBeenCalledWith("storedInMemory")
  })

  it("says why the store refused", async () => {
    rememberFact.mockResolvedValue({ ok: false, reason: "duplicate" })
    await expect(runComposerMemorySubmit(ctx, store, "use pnpm")).resolves.toBe(false)
    expect(toast.error).toHaveBeenCalledWith("storeError.duplicate")
  })
})

describe("runComposerTurn", () => {
  type TurnCtx = Parameters<typeof runComposerTurn>[0]
  function turnContext(extra: Partial<TurnCtx>): TurnCtx {
    return {
      session: { id: "s1", kind: "direct" },
      ...extra,
    } as unknown as TurnCtx
  }

  it("posts into the IM conversation a session is bound to", async () => {
    const session = { id: "s1", kind: "direct", platformBinding: { platform: "lark" } }
    const ctx = turnContext({ session: session as unknown as ChatSession })

    await runComposerTurn(ctx, "hello there", [])

    expect(sendManualMessageToConversation).toHaveBeenCalledWith(
      expect.objectContaining({ session, text: "hello there", files: [] })
    )
  })

  it("keeps the draft and says why when the connection takes no more messages (B12)", async () => {
    const session = { id: "s1", platformBinding: { platform: "lark" } }
    const ctx = turnContext({ session: session as unknown as ChatSession, tPlatform: t })
    sendManualMessageToConversation.mockRejectedValueOnce(new OutboundQueueFullError("bot"))
    await expect(runComposerTurn(ctx, "hello there", [])).resolves.toBe(false)
    expect(toast.error).toHaveBeenCalledWith("queueFull")
  })

  it("sends nothing to an IM conversation for an empty submit", async () => {
    const session = { id: "s1", platformBinding: { platform: "lark" } }
    const ctx = turnContext({ session: session as unknown as ChatSession })
    await expect(runComposerTurn(ctx, "  ", [])).resolves.toBe(false)
    expect(sendManualMessageToConversation).not.toHaveBeenCalled()
  })

  describe("team files (ADR-0262 S6)", () => {
    const staged = {
      workspaceId: "ws_1",
      workspaceName: "Design",
      entryId: "tfe_1",
      versionId: "tfv_1",
      path: "data/input.csv",
      byteLength: 12,
      sha256: "a".repeat(64),
      mediaType: "text/csv",
    }
    function sendContext(onSend: jest.Mock) {
      return turnContext({
        onSend,
        tAttach: t,
        tWebSearch: t,
        tRoute: t,
        tRouteRuntime: t,
        videoRoute: { available: false },
        attachmentCitations: { citationsFor: () => [] },
        setOversizeConfirm: jest.fn(),
        pushSystemMessage: jest.fn(),
        readSettings: () => undefined,
      } as unknown as Partial<TurnCtx>)
    }

    beforeEach(() => {
      useComposerTeamInputsStore.setState({ inputs: {} })
      useComposerTeamInputsStore.getState().add("s1", [staged])
    })

    // The staged records' freshness and the linked pages are independent:
    // a send used to wait for one, then start the other.
    it("reads linked pages while the references' freshness is still being checked", async () => {
      let settleFreshness: (value: { selections: never[]; changed: boolean }) => void = () => {}
      refreshSelectionFreshness.mockImplementation(
        () => new Promise((resolve) => (settleFreshness = resolve))
      )
      buildLinkContextBlocks.mockResolvedValue({
        blocks: [],
        manifest: [],
        rejected: [],
        tokens: 0,
      })
      const onSend = jest.fn(async () => true)
      const sent = runComposerTurn(sendContext(onSend), "see https://example.com/a", [])
      await Promise.resolve()
      expect(refreshSelectionFreshness).toHaveBeenCalledTimes(1)
      expect(buildLinkContextBlocks).toHaveBeenCalledWith("see https://example.com/a")
      settleFreshness({ selections: [], changed: false })
      await expect(sent).resolves.toBe(true)
    })

    it("sends the staged files with the turn, tells the agent where they are, then clears them", async () => {
      const onSend = jest.fn(async () => true)
      await expect(runComposerTurn(sendContext(onSend), "use the data", [])).resolves.toBe(true)
      const [content, , , metadata] = onSend.mock.calls[0] as unknown as [
        string,
        unknown,
        unknown,
        { teamFileInputs?: unknown; promptPreamble?: { sections: string[] } },
      ]
      expect(content).toContain("`.cognia/team-inputs/Design/data/input.csv`")
      expect(content.endsWith("use the data")).toBe(true)
      expect(metadata.teamFileInputs).toEqual([staged])
      expect(metadata.promptPreamble?.sections).toEqual(["teamFiles"])
      expect(useComposerTeamInputsStore.getState().inputs).toEqual({})
    })

    it("keeps them staged when the send is refused", async () => {
      const onSend = jest.fn(async () => false)
      await expect(runComposerTurn(sendContext(onSend), "use the data", [])).resolves.toBe(false)
      expect(useComposerTeamInputsStore.getState().inputs.s1).toEqual([staged])
    })
  })

  describe("pinned desktop controls (region picker)", () => {
    const reference = (locator: string) => ({
      platform: "macos" as const,
      app: { pid: 42, name: "Mail" },
      window: { title: "Inbox" },
      isWindow: false,
      role: "AXButton",
      name: "Send",
      bounds: { x: 1, y: 2, width: 3, height: 4 },
      locator,
      fingerprint: "6f131ffc4056fe1b",
      capturedAt: 5,
    })
    const carriedPin = { referenceId: "r0", reference: reference("ael1:old") }

    function sendContext(onSend: jest.Mock) {
      return turnContext({
        onSend,
        tAttach: t,
        tWebSearch: t,
        tRoute: t,
        tRouteRuntime: t,
        videoRoute: { available: false },
        attachmentCitations: { citationsFor: () => [] },
        setOversizeConfirm: jest.fn(),
        pushSystemMessage: jest.fn(),
        readSettings: () => undefined,
      } as unknown as Partial<TurnCtx>)
    }

    beforeEach(() => {
      useComposerTeamInputsStore.setState({ inputs: {} })
      useChatStore.getState().clear()
      useChatStore
        .getState()
        .addContextSelection(desktopElementSelection("r1", reference("ael1:send")), "s1")
    })

    afterEach(() => useChatStore.getState().clear())

    it("sends this turn's pins and a put-back draft's with the turn, and cites them", async () => {
      useChatStore
        .getState()
        .addCarriedPreambles([{ preamble: "<carried>", desktopElements: [carriedPin] }], "s1")
      const onSend = jest.fn(async () => true)
      await expect(runComposerTurn(sendContext(onSend), "press send", [])).resolves.toBe(true)
      const metadata = (
        onSend.mock.calls[0] as unknown as [unknown, unknown, unknown, never]
      )[3] as {
        desktopElements?: Array<{ referenceId: string }>
        citations?: unknown[]
      }
      expect(metadata.desktopElements?.map((pin) => pin.referenceId)).toEqual(["r1", "r0"])
      expect(metadata.citations).toContainEqual({
        kind: "desktopElement",
        id: "r1",
        label: "Send — Mail",
      })
    })

    const held = { kind: "entity", id: "message:s0#m1", label: "Earlier answer" } as const

    function citationsSent(onSend: jest.Mock): unknown[] {
      const metadata = (onSend.mock.calls[0] as unknown as [unknown, unknown, unknown, never])[3]
      return (metadata as { citations?: unknown[] }).citations ?? []
    }

    it("cites what a put-back envelope holds while its card is re-sent", async () => {
      useChatStore
        .getState()
        .addCarriedPreambles([{ preamble: "<carried>", citations: [held] }], "s1")
      const onSend = jest.fn(async () => true)
      await expect(runComposerTurn(sendContext(onSend), "compare", [])).resolves.toBe(true)
      expect(citationsSent(onSend)).toContainEqual(held)
    })

    it("cites none of it once the card is removed", async () => {
      useChatStore
        .getState()
        .addCarriedPreambles([{ preamble: "<carried>", citations: [held] }], "s1")
      useChatStore.getState().removeCarriedPreamble(0, "s1")
      const onSend = jest.fn(async () => true)
      await expect(runComposerTurn(sendContext(onSend), "compare", [])).resolves.toBe(true)
      expect(citationsSent(onSend)).not.toContainEqual(held)
    })
  })

  // G04: what a turn actually sent, in counts only.
  describe("chat.reference.sent", () => {
    const { trackEvent } = jest.requireMock("@/lib/telemetry/events/track-event") as {
      trackEvent: jest.Mock
    }
    const { truncationMarker } = jest.requireActual("@/lib/docs-providers/limits") as {
      truncationMarker: (what: string, kept: number, unit: string) => string
    }
    const { captureComposerSubmission } = jest.requireActual("./composer-submission") as {
      captureComposerSubmission: (sessionId: string | null) => Record<string, unknown>
    }

    function sendContext(onSend: jest.Mock) {
      return turnContext({
        onSend,
        tAttach: t,
        tWebSearch: t,
        tRoute: t,
        tRouteRuntime: t,
        videoRoute: { available: false },
        attachmentCitations: { citationsFor: () => [] },
        setOversizeConfirm: jest.fn(),
        pushSystemMessage: jest.fn(),
        readSettings: () => undefined,
      } as unknown as Partial<TurnCtx>)
    }

    const memory = (id: string, over: Record<string, unknown> = {}) =>
      ({
        kind: "entity",
        entityKind: "memory",
        entityId: id,
        title: id,
        snapshot: "body",
        comment: "",
        capturedAt: 1,
        fingerprint: "v1",
        ...over,
      }) as never

    beforeEach(() => {
      useComposerTeamInputsStore.setState({ inputs: {} })
      useChatStore.getState().clear()
    })
    afterEach(() => useChatStore.getState().clear())

    it("counts the references sent, those cut, those unchecked, and the preparation time", async () => {
      useChatStore.getState().addContextSelection(memory("a"), "s1")
      useChatStore
        .getState()
        .addContextSelection(
          memory("b", { snapshot: `long${truncationMarker("this record", 4, "characters")}` }),
          "s1"
        )
      useChatStore.getState().addContextSelection(memory("c", { fingerprint: undefined }), "s1")
      // The first one's check could not run; the third has no version at all.
      refreshSelectionFreshness.mockImplementationOnce(async (staged: unknown[]) => ({
        selections: staged,
        changed: false,
        unchecked: [staged[0], staged[2]],
      }))
      const onSend = jest.fn(async () => true)
      await expect(runComposerTurn(sendContext(onSend), "compare", [])).resolves.toBe(true)
      expect(trackEvent).toHaveBeenCalledWith("chat.reference.sent", {
        kinds: "entity",
        staleCount: 0,
        referenceCount: 3,
        truncatedCount: 1,
        unverifiedCount: 2,
        prepareMs: expect.any(Number),
        queued: false,
      })
    })

    it("says a turn submitted while another ran waits in the queue", async () => {
      useChatStore.getState().addContextSelection(memory("a"), "s1")
      refreshSelectionFreshness.mockImplementationOnce(async (staged: unknown[]) => ({
        selections: staged,
        changed: false,
        unchecked: [],
      }))
      const submission = { ...captureComposerSubmission("s1"), followUpIntent: "queue" }
      const onSend = jest.fn(async () => true)
      await runComposerTurn(
        sendContext(onSend),
        "and this",
        [],
        undefined,
        null,
        submission as never
      )
      expect(trackEvent).toHaveBeenCalledWith(
        "chat.reference.sent",
        expect.objectContaining({ queued: true, referenceCount: 1, unverifiedCount: 0 })
      )
    })
  })
})
