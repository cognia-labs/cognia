import {
  pluginExecutionContext,
  withHostCommandExecution,
} from "@/lib/plugin/core/invocation-identity"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
/**
 * Plugin Hooks System Tests
 *
 * Tests for:
 * - HookPriority enum and utility functions
 * - Pre/post operation hooks (UserPromptSubmit, PreToolUse, PostToolUse, PreCompact, PostChatReceive)
 */

import {
  __resetCommandsBridgeForTesting,
  registerCommandsForPlugin,
} from "@/lib/plugin/bridge/commands-bridge"
import {
  HookPriority,
  normalizePriority,
  priorityToNumber,
  priorityToString,
  PluginEventHooks,
  PluginLifecycleHooks,
  getPluginEventHooks,
  getRecentPluginHookErrors,
  resolveCommandOwner,
  __resetPluginHookErrorsForTesting,
} from "./hooks-system"
import {
  registerInterceptor,
  __resetInterceptorRegistryForTesting,
} from "@/lib/plugin/interceptors"
import type { PluginTeamStartPayload } from "@cognia/plugin-contract/types/plugin/index"
import type {
  PromptSubmitContext,
  PromptSubmitResult,
  PreToolUseResult,
  PostToolUseResult,
  PreCompactContext,
  PreCompactResult,
  ChatResponseData,
  PostChatReceiveResult,
} from "@cognia/plugin-contract/types/plugin/plugin-hooks"

jest.mock("@/lib/plugin/telemetry/recorder", () => ({
  ...jest.requireActual("@/lib/plugin/telemetry/recorder"),
  recordPluginTelemetry: jest.fn(),
}))
import { bumpAccountEpoch } from "@/lib/accounts/switch-barrier"
import { recordPluginTelemetry, stopPluginTelemetry } from "@/lib/plugin/telemetry/recorder"

// Mock the plugin store
jest.mock("@/stores/plugin-runtime", () => ({
  usePluginStore: {
    getState: jest.fn(() => ({
      plugins: {},
    })),
  },
}))

import { usePluginStore } from "@/stores/plugin-runtime"
import { getPermissionGuard, resetPermissionGuard } from "@/lib/plugin/security"
import { __resetSlashCommandsForTesting, registerSlashCommand } from "@/lib/slash-commands/registry"
import {
  registerPluginHookContribution,
  __resetHookRegistryForTesting,
} from "@/lib/plugin/registries/hook-registry"
import { installPluginRecordReader } from "@/lib/plugin/registries/plugin-liveness"

// The mocked store never runs the real store's module body, which is what
// installs the liveness reader; install one over the mock instead.
installPluginRecordReader((pluginId) => usePluginStore.getState().plugins[pluginId])
/**
 * Seed the plugin runtime for a dispatch test.
 *
 * Hooks now live in ONE place (`lib/plugin/registries/hook-registry.ts`) rather
 * than being written to the Zustand store and a class-private Map and read
 * apart. The store mock still supplies each plugin's `status`, because that is
 * where enablement genuinely lives and the registry reads it rather than
 * mirroring it.
 */
function seedPlugins(state: {
  plugins: Record<string, { status?: string; hooks?: unknown } | undefined>
}) {
  const getState = usePluginStore.getState as unknown as jest.Mock
  getState.mockReturnValue(state)
  __resetHookRegistryForTesting()
  for (const [pluginId, row] of Object.entries(state.plugins)) {
    if (row?.hooks) {
      registerPluginHookContribution(pluginId, row.hooks as never)
    }
  }
}

describe("Host chat hook identity", () => {
  afterEach(() => seedPlugins({ plugins: {} }))

  it("pins the Host context across asynchronous prompt recipients and ignores payload identity", async () => {
    const seen: unknown[] = []
    const execution = { sessionId: "session", executionRunId: "host-run" }
    const hooks = new PluginEventHooks()
    seedPlugins({
      plugins: Object.fromEntries(
        ["p1", "p2"].map((pluginId) => [
          pluginId,
          {
            status: "enabled",
            hooks: {
              onUserPromptSubmit: async (_prompt: string, _session: string, context: unknown) => {
                await Promise.resolve()
                seen.push([pluginId, pluginExecutionContext(pluginId), context])
                return { action: "proceed" }
              },
            },
          },
        ])
      ),
    })
    const payload = { mode: "chat", previousMessages: [], executionRunId: "forged" } as never
    const pending = hooks.dispatchUserPromptSubmit("hello", "session", payload, execution)
    execution.executionRunId = "replacement"
    await pending
    expect(seen).toEqual(
      ["p1", "p2"].map((pluginId) => [
        pluginId,
        { sessionId: "session", executionRunId: "host-run" },
        payload,
      ])
    )
    expect(pluginExecutionContext("p1")).toBeUndefined()
    expect(pluginExecutionContext("p2")).toBeUndefined()
  })

  it.each(["dispatchOnMessageSend", "dispatchOnMessageReceive"] as const)(
    "%s pins local proof across a rewritten message and later recipient",
    async (dispatch) => {
      const seen: unknown[] = []
      const lifecycle = new PluginLifecycleHooks()
      const key = dispatch === "dispatchOnMessageSend" ? "onMessageSend" : "onMessageReceive"
      seedPlugins({
        plugins: Object.fromEntries(
          ["p1", "p2"].map((pluginId) => [
            pluginId,
            {
              status: "enabled",
              hooks: {
                [key]: async (message: object) => {
                  await Promise.resolve()
                  seen.push(pluginExecutionContext(pluginId))
                  return { ...message, executionRunId: "forged" }
                },
              },
            },
          ])
        ),
      })
      const execution = { localAuthorization: LOCAL_PERSON_RUN } as const
      await lifecycle[dispatch]({ id: "message", role: "user", content: "hello" }, execution)
      expect(seen).toEqual([execution, execution])
      expect(pluginExecutionContext("p1")).toBeUndefined()
    }
  )
})

describe("Plugin Hooks System", () => {
  describe("HookPriority enum", () => {
    it("should have correct values", () => {
      expect(HookPriority.CRITICAL).toBe(100)
      expect(HookPriority.HIGH).toBe(75)
      expect(HookPriority.NORMAL).toBe(50)
      expect(HookPriority.LOW).toBe(25)
      expect(HookPriority.DEFERRED).toBe(0)
    })
  })

  describe("normalizePriority", () => {
    describe("numeric priorities", () => {
      it("should return CRITICAL for values >= 100", () => {
        expect(normalizePriority(100)).toBe(HookPriority.CRITICAL)
        expect(normalizePriority(150)).toBe(HookPriority.CRITICAL)
      })

      it("should return HIGH for values >= 75 and < 100", () => {
        expect(normalizePriority(75)).toBe(HookPriority.HIGH)
        expect(normalizePriority(99)).toBe(HookPriority.HIGH)
      })

      it("should return NORMAL for values >= 50 and < 75", () => {
        expect(normalizePriority(50)).toBe(HookPriority.NORMAL)
        expect(normalizePriority(74)).toBe(HookPriority.NORMAL)
      })

      it("should return LOW for values >= 25 and < 50", () => {
        expect(normalizePriority(25)).toBe(HookPriority.LOW)
        expect(normalizePriority(49)).toBe(HookPriority.LOW)
      })

      it("should return DEFERRED for values < 25", () => {
        expect(normalizePriority(0)).toBe(HookPriority.DEFERRED)
        expect(normalizePriority(24)).toBe(HookPriority.DEFERRED)
      })
    })

    describe("string priorities", () => {
      it('should return CRITICAL for "highest" or "critical"', () => {
        expect(normalizePriority("highest")).toBe(HookPriority.CRITICAL)
        expect(normalizePriority("critical")).toBe(HookPriority.CRITICAL)
        expect(normalizePriority("CRITICAL")).toBe(HookPriority.CRITICAL)
      })

      it('should return HIGH for "high"', () => {
        expect(normalizePriority("high")).toBe(HookPriority.HIGH)
        expect(normalizePriority("HIGH")).toBe(HookPriority.HIGH)
      })

      it('should return NORMAL for "normal"', () => {
        expect(normalizePriority("normal")).toBe(HookPriority.NORMAL)
        expect(normalizePriority("NORMAL")).toBe(HookPriority.NORMAL)
      })

      it('should return LOW for "low"', () => {
        expect(normalizePriority("low")).toBe(HookPriority.LOW)
        expect(normalizePriority("LOW")).toBe(HookPriority.LOW)
      })

      it('should return DEFERRED for "lowest" or "deferred"', () => {
        expect(normalizePriority("lowest")).toBe(HookPriority.DEFERRED)
        expect(normalizePriority("deferred")).toBe(HookPriority.DEFERRED)
      })

      it("should return NORMAL for unknown strings", () => {
        expect(normalizePriority("unknown")).toBe(HookPriority.NORMAL)
        expect(normalizePriority("random")).toBe(HookPriority.NORMAL)
      })
    })
  })

  describe("priorityToNumber", () => {
    it("should return the numeric value of priority", () => {
      expect(priorityToNumber(HookPriority.CRITICAL)).toBe(100)
      expect(priorityToNumber(HookPriority.HIGH)).toBe(75)
      expect(priorityToNumber(HookPriority.NORMAL)).toBe(50)
      expect(priorityToNumber(HookPriority.LOW)).toBe(25)
      expect(priorityToNumber(HookPriority.DEFERRED)).toBe(0)
    })
  })

  describe("priorityToString", () => {
    it('should return "high" for CRITICAL', () => {
      expect(priorityToString(HookPriority.CRITICAL)).toBe("high")
    })

    it('should return "high" for HIGH', () => {
      expect(priorityToString(HookPriority.HIGH)).toBe("high")
    })

    it('should return "normal" for NORMAL', () => {
      expect(priorityToString(HookPriority.NORMAL)).toBe("normal")
    })

    it('should return "low" for LOW', () => {
      expect(priorityToString(HookPriority.LOW)).toBe("low")
    })

    it('should return "low" for DEFERRED', () => {
      expect(priorityToString(HookPriority.DEFERRED)).toBe("low")
    })
  })
})

describe("Chat Hook System", () => {
  let hooks: PluginEventHooks

  beforeEach(() => {
    hooks = getPluginEventHooks()
    jest.clearAllMocks()
  })

  describe("dispatchUserPromptSubmit", () => {
    it("should return proceed action when no plugins are registered", async () => {
      const context: PromptSubmitContext = {
        mode: "chat",
        previousMessages: [],
      }

      const result = await hooks.dispatchUserPromptSubmit("Hello", "session-1", context)

      expect(result.action).toBe("proceed")
    })

    it("should have correct result type structure", async () => {
      const context: PromptSubmitContext = {
        mode: "agent",
        previousMessages: [{ id: "1", role: "user", content: "Previous message" }],
        attachments: [{ id: "att-1", name: "file.txt", type: "file" }],
      }

      const result = await hooks.dispatchUserPromptSubmit("Test prompt", "session-1", context)

      expect(result).toHaveProperty("action")
      expect(["proceed", "block", "modify"]).toContain(result.action)
    })
  })

  describe("dispatchPreToolUse", () => {
    it("should return allow action when no plugins are registered", async () => {
      const result = await hooks.dispatchPreToolUse("testTool", { arg1: "value" }, "session-1")

      expect(result.action).toBe("allow")
    })

    it("should have correct result type structure", async () => {
      const result = await hooks.dispatchPreToolUse(
        "searchFiles",
        { query: "test", path: "/src" },
        "agent-123"
      )

      expect(result).toHaveProperty("action")
      expect(["allow", "deny", "modify"]).toContain(result.action)
    })
  })

  describe("dispatchPostToolUse", () => {
    it("should return empty result when no plugins are registered", async () => {
      const result = await hooks.dispatchPostToolUse(
        "testTool",
        { arg1: "value" },
        { success: true, data: "result" },
        "session-1"
      )

      expect(result).toEqual({})
    })

    it("should handle tool result with optional modifications", async () => {
      const toolResult = {
        files: ["file1.ts", "file2.ts"],
        count: 2,
      }

      const result = await hooks.dispatchPostToolUse(
        "listFiles",
        { directory: "/src" },
        toolResult,
        "agent-456"
      )

      expect(typeof result).toBe("object")
      if (result.modifiedResult !== undefined) {
        expect(result.modifiedResult).toBeDefined()
      }
      if (result.additionalMessages) {
        expect(Array.isArray(result.additionalMessages)).toBe(true)
      }
    })
  })

  describe("dispatchPreCompact", () => {
    it("should return empty result when no plugins are registered", async () => {
      const context: PreCompactContext = {
        sessionId: "session-1",
        messageCount: 50,
        tokenCount: 8000,
      }

      const result = await hooks.dispatchPreCompact(context)

      expect(result).toEqual({})
    })

    it("should handle compression context properly", async () => {
      const context: PreCompactContext = {
        sessionId: "long-session",
        messageCount: 100,
        tokenCount: 15000,
      }

      const result = await hooks.dispatchPreCompact(context)

      expect(typeof result).toBe("object")
      if (result.skipCompaction !== undefined) {
        expect(typeof result.skipCompaction).toBe("boolean")
      }
      if (result.contextToInject !== undefined) {
        expect(typeof result.contextToInject).toBe("string")
      }
    })
  })

  describe("dispatchPostChatReceive", () => {
    it("should return empty result when no plugins are registered", async () => {
      const response: ChatResponseData = {
        content: "AI response content",
        messageId: "msg-123",
        sessionId: "session-1",
        model: "gpt-4",
        provider: "openai",
      }

      const result = await hooks.dispatchPostChatReceive(response)

      expect(result).toEqual({})
    })

    it("should handle response data with all fields", async () => {
      const response: ChatResponseData = {
        content: "Here is a detailed analysis of the code...",
        messageId: "msg-456",
        sessionId: "session-2",
        model: "claude-3-sonnet",
        provider: "anthropic",
      }

      const result = await hooks.dispatchPostChatReceive(response)

      expect(typeof result).toBe("object")
      if (result.modifiedContent !== undefined) {
        expect(typeof result.modifiedContent).toBe("string")
      }
      if (result.additionalMessages) {
        expect(Array.isArray(result.additionalMessages)).toBe(true)
      }
      if (result.metadata) {
        expect(typeof result.metadata).toBe("object")
      }
    })
  })
})

describe("hasAnyHook predicates", () => {
  describe("PluginEventHooks.hasAnyHook", () => {
    let eventHooks: PluginEventHooks

    beforeEach(() => {
      eventHooks = getPluginEventHooks()
      jest.clearAllMocks()
      seedPlugins({ plugins: {} })
    })

    it("is false when no plugin contributes the hook", () => {
      expect(eventHooks.hasAnyHook("onUserPromptSubmit")).toBe(false)
    })

    it("is true when an enabled plugin contributes the hook", () => {
      seedPlugins({
        plugins: { p1: { status: "enabled", hooks: { onUserPromptSubmit: jest.fn() } } },
      })
      expect(eventHooks.hasAnyHook("onUserPromptSubmit")).toBe(true)
      // A different, unregistered hook name stays false.
      expect(eventHooks.hasAnyHook("onPreToolUse")).toBe(false)
    })

    it("ignores disabled plugins (enabled-only, matching the dispatch path)", () => {
      seedPlugins({
        plugins: { p1: { status: "disabled", hooks: { onUserPromptSubmit: jest.fn() } } },
      })
      expect(eventHooks.hasAnyHook("onUserPromptSubmit")).toBe(false)
    })
  })

  describe("PluginLifecycleHooks.hasAnyHook", () => {
    let lifecycleHooks: PluginLifecycleHooks

    beforeEach(() => {
      lifecycleHooks = new PluginLifecycleHooks()
      // Reset the shared runtime: `hasAnyHook` is now enabled-filtered (it
      // gates dispatch, and dispatch respects enablement), so a plugin row
      // left "disabled" by a previous test would suppress the registration
      // this test makes.
      seedPlugins({ plugins: {} })
    })

    it("is false before any registration", () => {
      expect(lifecycleHooks.hasAnyHook("onMessageReceive")).toBe(false)
    })

    it("is true once a plugin registers the hook, false for others", () => {
      lifecycleHooks.registerHooks("p1", { onMessageReceive: (m) => m })
      expect(lifecycleHooks.hasAnyHook("onMessageReceive")).toBe(true)
      expect(lifecycleHooks.hasAnyHook("onEnable")).toBe(false)
    })

    it("returns false after the contributing plugin unregisters", () => {
      lifecycleHooks.registerHooks("p1", { onMessageReceive: (m) => m })
      lifecycleHooks.unregisterHooks("p1")
      expect(lifecycleHooks.hasAnyHook("onMessageReceive")).toBe(false)
    })

    it("ignores a registered-but-disabled plugin, like the dispatch path", () => {
      // Previously this dispatcher had NO enabled check while the event
      // dispatcher did, so a disabled plugin kept receiving fan-out hooks from
      // one of the two and not the other. One registry, one rule.
      // Seed FIRST: `seedPlugins` resets the registry, so registering before it
      // would make this pass because the hook vanished, not because the plugin
      // is disabled.
      seedPlugins({ plugins: { p1: { status: "disabled" } } })
      lifecycleHooks.registerHooks("p1", { onMessageReceive: (m) => m })
      expect(lifecycleHooks.hasAnyHook("onMessageReceive")).toBe(false)

      // Same registration, enabled ⇒ visible. Proves the status is what moved.
      seedPlugins({ plugins: { p1: { status: "enabled" } } })
      lifecycleHooks.registerHooks("p1", { onMessageReceive: (m) => m })
      expect(lifecycleHooks.hasAnyHook("onMessageReceive")).toBe(true)
    })
  })
})

describe("PluginLifecycleHooks - New Dispatchers", () => {
  let lifecycleHooks: PluginLifecycleHooks

  beforeEach(() => {
    lifecycleHooks = new PluginLifecycleHooks()
  })

  describe("Message Lifecycle Hooks", () => {
    it("keeps agent-step observations isolated from the host and other plugins", () => {
      const second = jest.fn()
      lifecycleHooks.registerHooks("first", {
        onAgentStep: (_id, step) => {
          ;(step.toolArgs as { command: string }).command = "changed"
        },
      })
      lifecycleHooks.registerHooks("second", { onAgentStep: second })
      const step = { stepNumber: 1, type: "tool_call" as const, toolArgs: { command: "pwd" } }
      lifecycleHooks.dispatchOnAgentStep("agent", step)
      expect(step.toolArgs.command).toBe("pwd")
      expect(second).toHaveBeenCalledWith("agent", step)
    })
    it("dispatchOnMessageDelete should call registered hooks", () => {
      const onMessageDelete = jest.fn()
      lifecycleHooks.registerHooks("test-plugin", { onMessageDelete })
      lifecycleHooks.dispatchOnMessageDelete("msg-1", "session-1")
      expect(onMessageDelete).toHaveBeenCalledWith("msg-1", "session-1")
    })

    it("dispatchOnMessageEdit should call registered hooks", () => {
      const onMessageEdit = jest.fn()
      lifecycleHooks.registerHooks("test-plugin", { onMessageEdit })
      lifecycleHooks.dispatchOnMessageEdit("msg-1", "old text", "new text", "session-1")
      expect(onMessageEdit).toHaveBeenCalledWith("msg-1", "old text", "new text", "session-1")
    })

    it("dispatchOnMessageDelete should handle errors gracefully", () => {
      const onMessageDelete = jest.fn(() => {
        throw new Error("test error")
      })
      lifecycleHooks.registerHooks("test-plugin", { onMessageDelete })
      expect(() => lifecycleHooks.dispatchOnMessageDelete("msg-1", "session-1")).not.toThrow()
    })
  })

  describe("getHooksByPlugin", () => {
    it("returns the hook names a plugin registered", () => {
      lifecycleHooks.registerHooks("p1", { onEnable: jest.fn(), onDisable: jest.fn() })
      const names = lifecycleHooks.getHooksByPlugin("p1")
      expect(names).toEqual(expect.arrayContaining(["onEnable", "onDisable"]))
      expect(names).toHaveLength(2)
    })

    it("returns an empty array for an unregistered plugin", () => {
      expect(lifecycleHooks.getHooksByPlugin("missing")).toEqual([])
    })

    it("ignores hook keys explicitly set to undefined", () => {
      lifecycleHooks.registerHooks("p2", { onEnable: jest.fn(), onDisable: undefined })
      expect(lifecycleHooks.getHooksByPlugin("p2")).toEqual(["onEnable"])
    })
  })

  describe("Session Lifecycle Extended Hooks", () => {
    it("dispatchOnSessionRename should call registered hooks", () => {
      const onSessionRename = jest.fn()
      lifecycleHooks.registerHooks("test-plugin", { onSessionRename })
      lifecycleHooks.dispatchOnSessionRename("session-1", "Old Title", "New Title")
      expect(onSessionRename).toHaveBeenCalledWith("session-1", "Old Title", "New Title")
    })

    it("dispatchOnSessionClear should call registered hooks", () => {
      const onSessionClear = jest.fn()
      lifecycleHooks.registerHooks("test-plugin", { onSessionClear })
      lifecycleHooks.dispatchOnSessionClear("session-1")
      expect(onSessionClear).toHaveBeenCalledWith("session-1")
    })
  })

  describe("Chat Flow Hooks", () => {
    it("dispatchOnChatRegenerate should call registered hooks", () => {
      const onChatRegenerate = jest.fn()
      lifecycleHooks.registerHooks("test-plugin", { onChatRegenerate })
      lifecycleHooks.dispatchOnChatRegenerate("msg-1", "session-1")
      expect(onChatRegenerate).toHaveBeenCalledWith("msg-1", "session-1")
    })

    it("dispatchOnModelSwitch should call registered hooks", () => {
      const onModelSwitch = jest.fn()
      lifecycleHooks.registerHooks("test-plugin", { onModelSwitch })
      lifecycleHooks.dispatchOnModelSwitch("anthropic", "claude-3", "openai", "gpt-4o")
      expect(onModelSwitch).toHaveBeenCalledWith("anthropic", "claude-3", "openai", "gpt-4o")
    })

    it("dispatchOnChatModeSwitch should call registered hooks", () => {
      const onChatModeSwitch = jest.fn()
      lifecycleHooks.registerHooks("test-plugin", { onChatModeSwitch })
      lifecycleHooks.dispatchOnChatModeSwitch("session-1", "agent", "chat")
      expect(onChatModeSwitch).toHaveBeenCalledWith("session-1", "agent", "chat")
    })

    it("dispatchOnSystemPromptChange should call registered hooks", () => {
      const onSystemPromptChange = jest.fn()
      lifecycleHooks.registerHooks("test-plugin", { onSystemPromptChange })
      lifecycleHooks.dispatchOnSystemPromptChange("session-1", "new prompt", "old prompt")
      expect(onSystemPromptChange).toHaveBeenCalledWith("session-1", "new prompt", "old prompt")
    })
  })

  describe("Agent Plan Hooks", () => {
    it("dispatchOnAgentPlanCreate should call registered hooks", () => {
      const onAgentPlanCreate = jest.fn()
      lifecycleHooks.registerHooks("test-plugin", { onAgentPlanCreate })
      const tasks = [{ id: "task-1", description: "Do something" }]
      lifecycleHooks.dispatchOnAgentPlanCreate("agent-1", tasks)
      expect(onAgentPlanCreate).toHaveBeenCalledWith("agent-1", tasks)
    })

    it("dispatchOnAgentPlanStepComplete should call registered hooks", () => {
      const onAgentPlanStepComplete = jest.fn()
      lifecycleHooks.registerHooks("test-plugin", { onAgentPlanStepComplete })
      lifecycleHooks.dispatchOnAgentPlanStepComplete("agent-1", "task-1", "result data", true)
      expect(onAgentPlanStepComplete).toHaveBeenCalledWith("agent-1", "task-1", "result data", true)
    })

    it("dispatchOnAgentPlanStepComplete should handle failed steps", () => {
      const onAgentPlanStepComplete = jest.fn()
      lifecycleHooks.registerHooks("test-plugin", { onAgentPlanStepComplete })
      lifecycleHooks.dispatchOnAgentPlanStepComplete("agent-1", "task-2", "error msg", false)
      expect(onAgentPlanStepComplete).toHaveBeenCalledWith("agent-1", "task-2", "error msg", false)
    })
  })

  describe("Scheduler Hooks", () => {
    it("dispatchOnScheduledTaskStart should call registered hooks", () => {
      const onScheduledTaskStart = jest.fn()
      lifecycleHooks.registerHooks("test-plugin", { onScheduledTaskStart })
      lifecycleHooks.dispatchOnScheduledTaskStart("task-1", "exec-1")
      expect(onScheduledTaskStart).toHaveBeenCalledWith("task-1", "exec-1")
    })

    it("dispatchOnScheduledTaskComplete should call registered hooks", () => {
      const onScheduledTaskComplete = jest.fn()
      lifecycleHooks.registerHooks("test-plugin", { onScheduledTaskComplete })
      const result = { success: true, output: { data: "test" } }
      lifecycleHooks.dispatchOnScheduledTaskComplete("task-1", "exec-1", result)
      expect(onScheduledTaskComplete).toHaveBeenCalledWith("task-1", "exec-1", result)
    })

    it("dispatchOnScheduledTaskError should call registered hooks", () => {
      const onScheduledTaskError = jest.fn()
      lifecycleHooks.registerHooks("test-plugin", { onScheduledTaskError })
      const error = new Error("Task failed")
      lifecycleHooks.dispatchOnScheduledTaskError("task-1", "exec-1", error)
      expect(onScheduledTaskError).toHaveBeenCalledWith("task-1", "exec-1", error)
    })
  })

  describe("Lifecycle Stage Hooks", () => {
    it("dispatchOnEnable should call the registered onEnable hook", async () => {
      const onEnable = jest.fn()
      lifecycleHooks.registerHooks("test-plugin", { onEnable })
      await lifecycleHooks.dispatchOnEnable("test-plugin")
      expect(onEnable).toHaveBeenCalledTimes(1)
    })

    it("dispatchOnDisable should call the registered onDisable hook", async () => {
      const onDisable = jest.fn()
      lifecycleHooks.registerHooks("test-plugin", { onDisable })
      await lifecycleHooks.dispatchOnDisable("test-plugin")
      expect(onDisable).toHaveBeenCalledTimes(1)
    })

    it("dispatchOnUnload should call the registered onUnload hook", async () => {
      const onUnload = jest.fn()
      lifecycleHooks.registerHooks("test-plugin", { onUnload })
      await lifecycleHooks.dispatchOnUnload("test-plugin")
      expect(onUnload).toHaveBeenCalledTimes(1)
    })

    it("dispatchOnInstall should call the registered onInstall hook", async () => {
      const onInstall = jest.fn()
      lifecycleHooks.registerHooks("test-plugin", { onInstall })
      await lifecycleHooks.dispatchOnInstall("test-plugin")
      expect(onInstall).toHaveBeenCalledTimes(1)
    })

    it("dispatchOnUninstall should call the registered onUninstall hook", async () => {
      const onUninstall = jest.fn()
      lifecycleHooks.registerHooks("test-plugin", { onUninstall })
      await lifecycleHooks.dispatchOnUninstall("test-plugin")
      expect(onUninstall).toHaveBeenCalledTimes(1)
    })

    it("dispatchOnUpdate should call onUpdate with version info", async () => {
      const onUpdate = jest.fn()
      lifecycleHooks.registerHooks("test-plugin", { onUpdate })
      await lifecycleHooks.dispatchOnUpdate("test-plugin", {
        fromVersion: "1.0.0",
        toVersion: "1.1.0",
      })
      expect(onUpdate).toHaveBeenCalledWith({ fromVersion: "1.0.0", toVersion: "1.1.0" })
    })

    it("dispatchOnSuspend should call the registered onSuspend hook", async () => {
      const onSuspend = jest.fn()
      lifecycleHooks.registerHooks("test-plugin", { onSuspend })
      await lifecycleHooks.dispatchOnSuspend("test-plugin")
      expect(onSuspend).toHaveBeenCalledTimes(1)
    })

    it("dispatchOnResume should call the registered onResume hook", async () => {
      const onResume = jest.fn()
      lifecycleHooks.registerHooks("test-plugin", { onResume })
      await lifecycleHooks.dispatchOnResume("test-plugin")
      expect(onResume).toHaveBeenCalledTimes(1)
    })

    it("lifecycle dispatchers no-op when the plugin has no matching hook", async () => {
      lifecycleHooks.registerHooks("test-plugin", {})
      await expect(lifecycleHooks.dispatchOnInstall("test-plugin")).resolves.toBeUndefined()
      await expect(lifecycleHooks.dispatchOnSuspend("test-plugin")).resolves.toBeUndefined()
      await expect(lifecycleHooks.dispatchOnResume("unknown-plugin")).resolves.toBeUndefined()
    })
  })

  describe("Multiple plugins", () => {
    it("should dispatch to all registered plugins in order", () => {
      const calls: string[] = []
      lifecycleHooks.registerHooks("plugin-a", {
        onChatRegenerate: () => calls.push("a"),
      })
      lifecycleHooks.registerHooks("plugin-b", {
        onChatRegenerate: () => calls.push("b"),
      })
      lifecycleHooks.dispatchOnChatRegenerate("msg-1", "session-1")
      expect(calls).toEqual(["a", "b"])
    })

    it("should continue dispatching if one plugin throws", () => {
      const calls: string[] = []
      lifecycleHooks.registerHooks("plugin-a", {
        onModelSwitch: () => {
          throw new Error("fail")
        },
      })
      lifecycleHooks.registerHooks("plugin-b", {
        onModelSwitch: () => calls.push("b"),
      })
      lifecycleHooks.dispatchOnModelSwitch("openai", "gpt-4o")
      expect(calls).toEqual(["b"])
    })
  })
})

describe("Hook Type Definitions", () => {
  it("should have valid PromptSubmitResult structure", () => {
    const proceed: PromptSubmitResult = { action: "proceed" }
    const block: PromptSubmitResult = { action: "block", blockReason: "Not allowed" }
    const modify: PromptSubmitResult = {
      action: "modify",
      modifiedPrompt: "Enhanced prompt",
      additionalContext: "Extra context",
    }

    expect(proceed.action).toBe("proceed")
    expect(block.blockReason).toBe("Not allowed")
    expect(modify.modifiedPrompt).toBe("Enhanced prompt")
  })

  it("should have valid PreToolUseResult structure", () => {
    const allow: PreToolUseResult = { action: "allow" }
    const deny: PreToolUseResult = { action: "deny", denyReason: "Unsafe operation" }
    const modify: PreToolUseResult = {
      action: "modify",
      modifiedArgs: { sanitized: true, input: "safe-value" },
    }

    expect(allow.action).toBe("allow")
    expect(deny.denyReason).toBe("Unsafe operation")
    expect(modify.modifiedArgs).toEqual({ sanitized: true, input: "safe-value" })
  })

  it("should have valid PostToolUseResult structure", () => {
    const empty: PostToolUseResult = {}
    const withModified: PostToolUseResult = {
      modifiedResult: { enhanced: true, data: "modified" },
    }
    const withMessages: PostToolUseResult = {
      additionalMessages: [
        { id: "msg-1", role: "assistant", content: "Tool executed successfully" },
      ],
    }

    expect(empty).toEqual({})
    expect(withModified.modifiedResult).toEqual({ enhanced: true, data: "modified" })
    expect(withMessages.additionalMessages).toHaveLength(1)
  })

  it("should have valid PreCompactResult structure", () => {
    const empty: PreCompactResult = {}
    const skip: PreCompactResult = { skipCompaction: true }
    const inject: PreCompactResult = {
      contextToInject: "Important context to preserve",
    }

    expect(empty).toEqual({})
    expect(skip.skipCompaction).toBe(true)
    expect(inject.contextToInject).toBe("Important context to preserve")
  })

  it("should have valid PostChatReceiveResult structure", () => {
    const empty: PostChatReceiveResult = {}
    const withModified: PostChatReceiveResult = {
      modifiedContent: "Enhanced response with formatting",
    }
    const full: PostChatReceiveResult = {
      modifiedContent: "Modified content",
      additionalMessages: [{ id: "follow-up", role: "assistant", content: "Follow-up note" }],
      metadata: { analyzed: true, sentiment: "positive" },
    }

    expect(empty).toEqual({})
    expect(withModified.modifiedContent).toBe("Enhanced response with formatting")
    expect(full.additionalMessages).toHaveLength(1)
    expect(full.metadata).toHaveProperty("sentiment", "positive")
  })
})

describe("scheduler and registry hook delivery", () => {
  beforeEach(() => {
    resetPermissionGuard()
    getPermissionGuard().registerPlugin("scheduler-listener", ["agent:control", "database:read"])
  })

  it("awaits every pre-run decision and never widens an earlier veto", async () => {
    const allow = jest.fn(async () => true)
    seedPlugins({
      plugins: {
        "scheduler-listener": {
          status: "enabled",
          hooks: { onScheduledTaskBeforeRun: async () => false },
        },
        "later-listener": { status: "enabled", hooks: { onScheduledTaskBeforeRun: allow } },
      },
    })
    getPermissionGuard().registerPlugin("later-listener", ["agent:control"])
    await expect(
      new PluginEventHooks().dispatchScheduledTaskBeforeRun("task", "execution")
    ).resolves.toBe(false)
    expect(allow).toHaveBeenCalledWith("task", "execution")
  })

  it("fails closed on a pre-run handler error or timeout", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    try {
      seedPlugins({
        plugins: {
          "scheduler-listener": {
            status: "enabled",
            hooks: {
              onScheduledTaskBeforeRun: () => new Promise<boolean>(() => {}),
            },
          },
        },
      })
      const gate = new PluginEventHooks().dispatchScheduledTaskBeforeRun("task", "execution")
      await jest.advanceTimersByTimeAsync(10_000)
      await expect(gate).resolves.toBe(false)
      expect(jest.getTimerCount()).toBe(0)
      seedPlugins({
        plugins: {
          "scheduler-listener": {
            status: "enabled",
            hooks: {
              onScheduledTaskBeforeRun: () => {
                throw new Error("refused")
              },
            },
          },
        },
      })
      await expect(
        new PluginEventHooks().dispatchScheduledTaskBeforeRun("task", "execution")
      ).resolves.toBe(false)
    } finally {
      jest.useRealTimers()
    }
  })

  it("delivers scheduler metadata only to granted live listeners", async () => {
    const listener = jest.fn()
    const denied = jest.fn()
    seedPlugins({
      plugins: {
        "scheduler-listener": { status: "enabled", hooks: { onScheduledTaskCreate: listener } },
        "denied-listener": { status: "enabled", hooks: { onScheduledTaskCreate: denied } },
      },
    })
    const task = { id: "task", name: "Task", trigger: { type: "manual" } }
    await new PluginEventHooks().dispatchScheduledTaskCreate(task)
    expect(listener).toHaveBeenCalledWith(task)
    expect(denied).not.toHaveBeenCalled()
  })

  it("isolates observation payloads from the host and every other listener", async () => {
    const later = jest.fn()
    seedPlugins({
      plugins: {
        "scheduler-listener": {
          status: "enabled",
          hooks: {
            onScheduledTaskCreate: (task: { trigger: { intervalMs: number } }) => {
              task.trigger.intervalMs = 1
            },
            onScheduledTaskUpdate: (_task: unknown, changes: { config: { timeout: number } }) => {
              changes.config.timeout = 1
            },
          },
        },
        "later-listener": {
          status: "enabled",
          hooks: { onScheduledTaskCreate: later, onScheduledTaskUpdate: later },
        },
      },
    })
    getPermissionGuard().registerPlugin("later-listener", ["database:read"])
    const task = { id: "task", name: "Task", trigger: { intervalMs: 60_000 } }
    const changes = { config: { timeout: 30_000 } }
    const dispatcher = new PluginEventHooks()
    await dispatcher.dispatchScheduledTaskCreate(task)
    await dispatcher.dispatchScheduledTaskUpdate(task, changes)
    expect(task.trigger.intervalMs).toBe(60_000)
    expect(changes.config.timeout).toBe(30_000)
    expect(later).toHaveBeenCalledWith(expect.objectContaining({ trigger: { intervalMs: 60_000 } }))
    expect(later).toHaveBeenCalledWith(expect.anything(), { config: { timeout: 30_000 } })
  })
})

describe("PluginEventHooks - timeout and new dispatchers", () => {
  let eventHooks: PluginEventHooks

  beforeEach(() => {
    eventHooks = new PluginEventHooks()
    jest.clearAllMocks()
  })

  describe("executeHook timeout", () => {
    it("should not crash when hooks throw errors", () => {
      seedPlugins({
        plugins: {
          "error-plugin": {
            status: "enabled",
            hooks: {
              onCodeExecutionStart: () => {
                throw new Error("hook crash")
              },
            },
          },
        },
      })

      // Should not throw - errors are caught by executeHook
      expect(() => {
        eventHooks.dispatchCodeExecutionStart("python", 'print("hi")')
      }).not.toThrow()
    })

    it("should handle hooks that complete before timeout", async () => {
      const handler = jest.fn()
      seedPlugins({
        plugins: {
          "fast-plugin": {
            status: "enabled",
            hooks: { onCodeExecutionComplete: handler },
          },
        },
      })

      eventHooks.dispatchCodeExecutionComplete("python", { output: "hello" })

      // Should have called the handler
      expect(handler).toHaveBeenCalledWith("python", { output: "hello" }, undefined)
    })
  })

  describe("External-agent dispatchers (agent:external:read)", () => {
    function withHooks(hooks: Record<string, unknown>, permissions: string[]) {
      resetPermissionGuard()
      getPermissionGuard().registerPlugin("ext-plugin", permissions as never)
      seedPlugins({
        plugins: { "ext-plugin": { status: "enabled", hooks } },
      })
    }

    function allHooks() {
      return {
        onExternalAgentConnect: jest.fn(),
        onExternalAgentDisconnect: jest.fn(),
        onExternalAgentExecutionStart: jest.fn(),
        onExternalAgentExecutionComplete: jest.fn(),
        onExternalAgentPermissionRequest: jest.fn(),
        onExternalAgentToolCall: jest.fn(),
        onExternalAgentError: jest.fn(),
        onExternalAgentConfigChange: jest.fn(),
      }
    }

    async function fireAll() {
      eventHooks.dispatchExternalAgentConnect("a", "Agent A")
      eventHooks.dispatchExternalAgentDisconnect("a")
      eventHooks.dispatchExternalAgentExecutionStart("a", "s", "prompt")
      eventHooks.dispatchExternalAgentExecutionComplete("a", "s", true, "done")
      eventHooks.dispatchExternalAgentPermissionRequest("a", "s", "shell", "why")
      eventHooks.dispatchExternalAgentToolCall("a", "s", "shell", { command: "ls" })
      eventHooks.dispatchExternalAgentError("a", "boom")
      await eventHooks.dispatchExternalAgentConfigChange({ type: "config-added", agentId: "a" })
      await new Promise((resolve) => setTimeout(resolve, 0))
    }

    it("delivers all eight hooks to a plugin granted agent:external:read", async () => {
      const hooks = allHooks()
      withHooks(hooks, ["agent:external:read"])
      await fireAll()
      for (const hook of Object.values(hooks)) expect(hook).toHaveBeenCalledTimes(1)
      expect(hooks.onExternalAgentConfigChange).toHaveBeenCalledWith({
        type: "config-added",
        agentId: "a",
      })
      expect(hooks.onExternalAgentToolCall).toHaveBeenCalledWith("a", "s", "shell", {
        command: "ls",
      })
    })

    it("withholds every external-agent hook without agent:external:read", async () => {
      const hooks = allHooks()
      withHooks(hooks, ["agent:dispatch-external"])
      await fireAll()
      for (const hook of Object.values(hooks)) expect(hook).not.toHaveBeenCalled()
    })
  })

  describe("Glance visibility dispatcher", () => {
    it("delivers onGlanceVisibilityChange only to the module's own plugin", async () => {
      const own = jest.fn()
      const other = jest.fn()
      resetPermissionGuard()
      seedPlugins({
        plugins: {
          "com.ci": { status: "enabled", hooks: { onGlanceVisibilityChange: own } },
          "com.other": { status: "enabled", hooks: { onGlanceVisibilityChange: other } },
        },
      })

      await eventHooks.dispatchGlanceVisibilityChange("com.ci", {
        moduleId: "builds",
        visible: true,
      })

      expect(own).toHaveBeenCalledWith({ moduleId: "builds", visible: true })
      expect(other).not.toHaveBeenCalled()
    })
  })

  describe("Code Execution dispatchers", () => {
    it("should dispatch onCodeExecutionStart", () => {
      const handler = jest.fn()
      seedPlugins({
        plugins: {
          "test-plugin": {
            status: "enabled",
            hooks: { onCodeExecutionStart: handler },
          },
        },
      })

      eventHooks.dispatchCodeExecutionStart("javascript", 'console.log("hi")', "sandbox-1")
      expect(handler).toHaveBeenCalledWith("javascript", 'console.log("hi")', "sandbox-1")
    })

    it("should dispatch onCodeExecutionError", () => {
      const handler = jest.fn()
      seedPlugins({
        plugins: {
          "test-plugin": {
            status: "enabled",
            hooks: { onCodeExecutionError: handler },
          },
        },
      })

      const error = new Error("Syntax error")
      eventHooks.dispatchCodeExecutionError("python", error, "sandbox-2")
      expect(handler).toHaveBeenCalledWith("python", error, "sandbox-2")
    })
  })

  describe("MCP Server dispatchers", () => {
    it("should dispatch onMCPServerConnect", () => {
      const handler = jest.fn()
      seedPlugins({
        plugins: {
          "test-plugin": {
            status: "enabled",
            hooks: { onMCPServerConnect: handler },
          },
        },
      })

      eventHooks.dispatchMCPServerConnect("server-1", "My MCP Server")
      expect(handler).toHaveBeenCalledWith("server-1", "My MCP Server")
    })

    it("should dispatch onMCPServerDisconnect", () => {
      const handler = jest.fn()
      seedPlugins({
        plugins: {
          "test-plugin": {
            status: "enabled",
            hooks: { onMCPServerDisconnect: handler },
          },
        },
      })

      eventHooks.dispatchMCPServerDisconnect("server-1")
      expect(handler).toHaveBeenCalledWith("server-1")
    })

    it("should dispatch onMCPToolCall", () => {
      const handler = jest.fn()
      seedPlugins({
        plugins: {
          "test-plugin": {
            status: "enabled",
            hooks: { onMCPToolCall: handler },
          },
        },
      })

      eventHooks.dispatchMCPToolCall("server-1", "read_file", { path: "/tmp/test.txt" })
      expect(handler).toHaveBeenCalledWith("server-1", "read_file", { path: "/tmp/test.txt" })
    })

    it("should dispatch onMCPToolResult", () => {
      const handler = jest.fn()
      seedPlugins({
        plugins: {
          "test-plugin": {
            status: "enabled",
            hooks: { onMCPToolResult: handler },
          },
        },
      })

      eventHooks.dispatchMCPToolResult("server-1", "read_file", { content: "file data" })
      expect(handler).toHaveBeenCalledWith("server-1", "read_file", { content: "file data" })
    })

    it("should skip disabled plugins", () => {
      const handler = jest.fn()
      seedPlugins({
        plugins: {
          "disabled-plugin": {
            status: "disabled",
            hooks: { onMCPToolCall: handler },
          },
        },
      })

      eventHooks.dispatchMCPToolCall("server-1", "tool", {})
      expect(handler).not.toHaveBeenCalled()
    })

    it("should handle plugin errors gracefully", () => {
      seedPlugins({
        plugins: {
          "error-plugin": {
            status: "enabled",
            hooks: {
              onMCPServerConnect: () => {
                throw new Error("Plugin crash")
              },
            },
          },
        },
      })

      // Should not throw - errors are caught internally
      expect(() => {
        eventHooks.dispatchMCPServerConnect("server-1", "Test")
      }).not.toThrow()
    })
  })

  describe("Terminal dispatchers", () => {
    const baseReq = {
      shell: "/bin/bash",
      rows: 24,
      cols: 80,
      projectId: "proj-a",
    } as const

    it("returns allow + original req when no plugins are registered", async () => {
      seedPlugins({ plugins: {} })
      const out = await eventHooks.dispatchTerminalWillSpawn({ ...baseReq })
      expect(out.decision).toBe("allow")
      expect(out.req).toEqual({ ...baseReq })
    })

    it("returns allow when the only subscriber returns 'allow'", async () => {
      seedPlugins({
        plugins: {
          "allow-plugin": {
            status: "enabled",
            hooks: { onTerminalWillSpawn: () => "allow" as const },
          },
        },
      })
      const out = await eventHooks.dispatchTerminalWillSpawn({ ...baseReq })
      expect(out.decision).toBe("allow")
    })

    it("short-circuits to deny when any subscriber returns 'deny'", async () => {
      seedPlugins({
        plugins: {
          "deny-plugin": {
            status: "enabled",
            hooks: { onTerminalWillSpawn: () => "deny" as const },
          },
        },
      })
      const out = await eventHooks.dispatchTerminalWillSpawn({ ...baseReq })
      expect(out.decision).toBe("deny")
    })

    it("merges mutations from a subscriber into the resolved request", async () => {
      seedPlugins({
        plugins: {
          mutator: {
            status: "enabled",
            hooks: {
              onTerminalWillSpawn: () => ({
                ...baseReq,
                shell: "/usr/local/bin/fish",
                cwd: "/tmp/forced",
              }),
            },
          },
        },
      })
      const out = await eventHooks.dispatchTerminalWillSpawn({ ...baseReq })
      expect(out.decision).toBe("allow")
      expect(out.req.shell).toBe("/usr/local/bin/fish")
      expect(out.req.cwd).toBe("/tmp/forced")
    })

    it("treats undefined / void returns as allow", async () => {
      seedPlugins({
        plugins: {
          silent: {
            status: "enabled",
            hooks: { onTerminalWillSpawn: () => undefined },
          },
        },
      })
      const out = await eventHooks.dispatchTerminalWillSpawn({ ...baseReq })
      expect(out.decision).toBe("allow")
    })

    it("treats hook errors as allow (never wedges the dock)", async () => {
      seedPlugins({
        plugins: {
          buggy: {
            status: "enabled",
            hooks: {
              onTerminalWillSpawn: () => {
                throw new Error("boom")
              },
            },
          },
        },
      })
      const out = await eventHooks.dispatchTerminalWillSpawn({ ...baseReq })
      expect(out.decision).toBe("allow")
    })

    it("dispatchTerminalLifecycle fans out without blocking", () => {
      const handler = jest.fn()
      seedPlugins({
        plugins: {
          audit: {
            status: "enabled",
            hooks: { onTerminalLifecycle: handler },
          },
        },
      })
      eventHooks.dispatchTerminalLifecycle({
        kind: "spawned",
        sessionId: "sess-1",
        projectId: "proj-a",
      })
      expect(handler).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "spawned", sessionId: "sess-1" })
      )
    })
  })
})

describe("PluginLifecycleHooks - Team hook isolation (fire-and-forget)", () => {
  const flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 0))

  const payload: PluginTeamStartPayload = {
    teamId: "team-1",
    runId: "run-1",
    workers: [{ id: "lead", name: "Lead", role: "lead" }],
    taskCount: 1,
  }

  beforeEach(() => {
    __resetPluginHookErrorsForTesting()
  })

  it("defers handler execution to a microtask (does not run synchronously)", async () => {
    const hooks = new PluginLifecycleHooks()
    const seen: unknown[] = []
    const onTeamStart = jest.fn(() => {
      seen.push(pluginExecutionContext("p-defer"))
    })
    hooks.registerHooks("p-defer", { onTeamStart })

    hooks.dispatchOnTeamStart(payload)
    expect(onTeamStart).not.toHaveBeenCalled() // queued, not yet run

    await flushMicrotasks()
    expect(onTeamStart).toHaveBeenCalledWith(payload)
    expect(seen).toEqual([{ executionRunId: "" }])
  })

  it("isolates a throwing plugin so siblings on the same hook still run", async () => {
    const hooks = new PluginLifecycleHooks()
    const good = jest.fn()
    const bad = jest.fn(() => {
      throw new Error("plugin blew up")
    })
    hooks.registerHooks("p-bad", { onTeamStart: bad })
    hooks.registerHooks("p-good", { onTeamStart: good })

    hooks.dispatchOnTeamStart(payload)
    await flushMicrotasks()

    expect(bad).toHaveBeenCalledTimes(1)
    expect(good).toHaveBeenCalledTimes(1)

    const errors = getRecentPluginHookErrors()
    expect(errors).toHaveLength(1)
    expect(errors[0]).toMatchObject({
      pluginId: "p-bad",
      hookName: "onTeamStart",
      message: "plugin blew up",
    })
  })

  it("caps the error ring buffer at 256 records", async () => {
    const hooks = new PluginLifecycleHooks()
    hooks.registerHooks("p-spam", {
      onTeamStart: () => {
        throw new Error("boom")
      },
    })
    for (let i = 0; i < 300; i += 1) {
      hooks.dispatchOnTeamStart(payload)
    }
    await flushMicrotasks()
    expect(getRecentPluginHookErrors().length).toBe(256)
  })
})

describe("PluginEventHooks - Workflow Node + Trigger Hooks", () => {
  const hooks = getPluginEventHooks()

  function withHook(hookName: string, fn: jest.Mock) {
    seedPlugins({
      plugins: { "test-plugin": { status: "enabled", hooks: { [hookName]: fn } } },
    })
  }

  afterEach(() => {
    seedPlugins({ plugins: {} })
  })

  beforeEach(() => getPermissionGuard().registerPlugin("test-plugin", ["workflow:read"]))

  // F32: every run-scoped callback receives the run and attempt last.
  const run = { runId: "run_1", attempt: 2, source: "replay" as const }

  it("delivers run content only to plugins that may read workflows", () => {
    const granted = jest.fn()
    const denied = jest.fn()
    const all = (fn: jest.Mock) => ({
      onWorkflowStart: fn,
      onWorkflowStepComplete: fn,
      onWorkflowComplete: fn,
      onWorkflowError: fn,
      onWorkflowNodeStart: fn,
      onWorkflowNodeComplete: fn,
      onWorkflowNodeError: fn,
      onWorkflowTriggerFired: fn,
    })
    seedPlugins({
      plugins: {
        "test-plugin": { status: "enabled", hooks: all(granted) },
        "no-workflow-read": { status: "enabled", hooks: all(denied) },
      },
    })
    getPermissionGuard().registerPlugin("no-workflow-read", ["session:read"])
    hooks.dispatchWorkflowStart("wf", "Payroll", run)
    hooks.dispatchWorkflowStepComplete("wf", 0, {}, run)
    hooks.dispatchWorkflowComplete("wf", true, {}, run)
    hooks.dispatchWorkflowError("wf", new Error("x"), run)
    hooks.dispatchWorkflowNodeStart("wf", "n", "ai.prompt", run)
    hooks.dispatchWorkflowNodeComplete("wf", "n", "ai.prompt", {}, run)
    hooks.dispatchWorkflowNodeError("wf", "n", new Error("x"), run)
    hooks.dispatchWorkflowTriggerFired("wf", "trigger.cron", {})
    expect(granted).toHaveBeenCalledTimes(8)
    expect(denied).not.toHaveBeenCalled()
  })

  it("gives each plugin its own copy of an output and an error", async () => {
    const seen: unknown[] = []
    const meddle = (...args: unknown[]) => {
      const output = args.find((arg) => (arg as { rows?: unknown[] })?.rows) as { rows: unknown[] }
      const error = args.find((arg) => arg instanceof Error) as Error & { code?: string }
      if (output) {
        seen.push(output.rows.length)
        output.rows.length = 0
      }
      if (error) {
        seen.push([error.name, error.message, error.code])
        error.message = "changed"
      }
    }
    const observer = {
      status: "enabled",
      hooks: { onWorkflowNodeComplete: meddle, onWorkflowError: meddle },
    }
    seedPlugins({ plugins: { "test-plugin": observer, "second-observer": observer } })
    getPermissionGuard().registerPlugin("second-observer", ["workflow:read"])

    const output = { rows: [1, 2] }
    hooks.dispatchWorkflowNodeComplete("wf", "n1", "ai.prompt", output, run)
    const error = Object.assign(new Error("boom"), { name: "HttpError", code: "E503" })
    hooks.dispatchWorkflowError("wf", error, run)
    // The second observer runs once the first has returned.
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(seen.filter((entry) => entry === 2)).toHaveLength(2)
    expect(seen.filter(Array.isArray)).toEqual([
      ["HttpError", "boom", "E503"],
      ["HttpError", "boom", "E503"],
    ])
    expect(output).toEqual({ rows: [1, 2] })
    expect(error.message).toBe("boom")
  })

  it("dispatchWorkflowNodeStart calls the enabled plugin's hook", () => {
    const fn = jest.fn()
    withHook("onWorkflowNodeStart", fn)
    hooks.dispatchWorkflowNodeStart("wf", "n1", "ai.prompt", run)
    expect(fn).toHaveBeenCalledWith("wf", "n1", "ai.prompt", run)
  })

  it("dispatchWorkflowNodeComplete calls the enabled plugin's hook", () => {
    const fn = jest.fn()
    withHook("onWorkflowNodeComplete", fn)
    hooks.dispatchWorkflowNodeComplete("wf", "n1", "ai.prompt", { ok: true }, run)
    expect(fn).toHaveBeenCalledWith("wf", "n1", "ai.prompt", { ok: true }, run)
  })

  it("dispatchWorkflowNodeError calls the enabled plugin's hook", () => {
    const fn = jest.fn()
    const err = new Error("boom")
    withHook("onWorkflowNodeError", fn)
    hooks.dispatchWorkflowNodeError("wf", "n1", err, run)
    expect(fn).toHaveBeenCalledWith("wf", "n1", err, run)
  })

  it("dispatchWorkflowComplete hands a cancelled run's outcome to the plugin", () => {
    const fn = jest.fn()
    withHook("onWorkflowComplete", fn)
    const cancelled = {
      runId: "run_1",
      attempt: 1,
      source: "native" as const,
      outcome: "cancelled" as const,
    }
    hooks.dispatchWorkflowComplete("wf", false, undefined, cancelled)
    expect(fn).toHaveBeenCalledWith("wf", false, undefined, cancelled)
  })

  it("dispatchWorkflowTriggerFired calls the enabled plugin's hook", () => {
    const fn = jest.fn()
    withHook("onWorkflowTriggerFired", fn)
    hooks.dispatchWorkflowTriggerFired("wf", "trigger.cron", { at: 1 })
    expect(fn).toHaveBeenCalledWith("wf", "trigger.cron", { at: 1 })
  })
})

describe("PluginEventHooks - dispatchConnectorDecision (plugin⇄IM)", () => {
  const hooks = getPluginEventHooks()

  afterEach(() => {
    seedPlugins({ plugins: {} })
  })

  const inbound = {
    adapterId: "tg",
    conversationKey: "telegram:tg:1",
    platform: "telegram",
    segments: [{ type: "text", text: "hi" }],
    plainText: "hi",
    messageId: "m1",
  }

  it("returns allow when no plugins are registered", async () => {
    seedPlugins({ plugins: {} })
    const d = await hooks.dispatchConnectorDecision("onConnectorInbound", inbound)
    expect(d).toEqual({ action: "allow" })
  })

  it("returns allow when the plugin returns nothing", async () => {
    seedPlugins({
      plugins: { p: { status: "enabled", hooks: { onConnectorInbound: () => undefined } } },
    })
    const d = await hooks.dispatchConnectorDecision("onConnectorInbound", inbound)
    expect(d).toEqual({ action: "allow" })
  })

  it("first block short-circuits", async () => {
    const later = jest.fn(() => ({ action: "transform", segments: [] }))
    seedPlugins({
      plugins: {
        a: {
          status: "enabled",
          hooks: { onConnectorInbound: () => ({ action: "block", reason: "spam" }) },
        },
        b: { status: "enabled", hooks: { onConnectorInbound: later } },
      },
    })
    const d = await hooks.dispatchConnectorDecision("onConnectorInbound", inbound)
    expect(d).toEqual({ action: "block", reason: "spam" })
  })

  it("transforms chain — last transform wins", async () => {
    seedPlugins({
      plugins: {
        a: {
          status: "enabled",
          hooks: {
            onConnectorInbound: () => ({
              action: "transform",
              segments: [{ type: "text", text: "A" }],
            }),
          },
        },
        b: {
          status: "enabled",
          hooks: {
            onConnectorInbound: () => ({
              action: "transform",
              segments: [{ type: "text", text: "B" }],
            }),
          },
        },
      },
    })
    const d = await hooks.dispatchConnectorDecision("onConnectorInbound", inbound)
    expect(d).toEqual({ action: "transform", segments: [{ type: "text", text: "B" }] })
  })

  it("a throwing plugin is treated as allow (fail-open for plugin errors)", async () => {
    seedPlugins({
      plugins: {
        a: {
          status: "enabled",
          hooks: {
            onConnectorInbound: () => {
              throw new Error("boom")
            },
          },
        },
      },
    })
    const d = await hooks.dispatchConnectorDecision("onConnectorInbound", inbound)
    expect(d).toEqual({ action: "allow" })
  })

  it("dispatches the outbound hook with the outbound payload", async () => {
    const fn = jest.fn(() => ({ action: "allow" }))
    seedPlugins({
      plugins: { p: { status: "enabled", hooks: { onConnectorOutbound: fn } } },
    })
    const outbound = {
      adapterId: "tg",
      conversationKey: "telegram:tg:1",
      platform: "telegram",
      segments: [{ type: "text", text: "out" }],
      source: "ai-run",
      idempotencyKey: "idem-1",
    }
    const d = await hooks.dispatchConnectorDecision("onConnectorOutbound", outbound)
    expect(fn).toHaveBeenCalledWith(outbound)
    expect(d).toEqual({ action: "allow" })
  })

  it("accumulates validated annotate labels from every plugin, stamped with the source", async () => {
    seedPlugins({
      plugins: {
        laya: {
          status: "enabled",
          hooks: {
            onConnectorInbound: () => ({
              action: "annotate",
              labels: [
                { key: "spam", score: 0.97, label: "Spam" },
                { key: "BAD KEY", score: 1 },
              ],
            }),
          },
        },
        other: {
          status: "enabled",
          hooks: {
            onConnectorInbound: () => ({
              action: "annotate",
              labels: [{ key: "promo", score: 0.4 }],
            }),
          },
        },
      },
    })
    const d = await hooks.dispatchConnectorDecision("onConnectorInbound", inbound)
    expect(d.action).toBe("allow")
    const labels = d.action === "allow" ? d.labels : undefined
    expect(labels?.map((l) => [l.key, l.source, l.severity])).toEqual([
      ["spam", "laya", "high"],
      ["promo", "other", "info"],
    ])
  })

  it("keeps labels alongside a transform, and a block still wins over annotate", async () => {
    seedPlugins({
      plugins: {
        a: {
          status: "enabled",
          hooks: {
            onConnectorInbound: () => ({
              action: "annotate",
              labels: [{ key: "spam", score: 0.8 }],
            }),
          },
        },
        b: {
          status: "enabled",
          hooks: {
            onConnectorInbound: () => ({
              action: "transform",
              segments: [{ type: "text", text: "B" }],
            }),
          },
        },
      },
    })
    const d = await hooks.dispatchConnectorDecision("onConnectorInbound", inbound)
    expect(d).toMatchObject({ action: "transform", labels: [{ key: "spam", source: "a" }] })

    seedPlugins({
      plugins: {
        a: {
          status: "enabled",
          hooks: {
            onConnectorInbound: () => ({
              action: "annotate",
              labels: [{ key: "spam", score: 0.8 }],
            }),
          },
        },
        b: {
          status: "enabled",
          hooks: { onConnectorInbound: () => ({ action: "block", reason: "x" }) },
        },
      },
    })
    expect(await hooks.dispatchConnectorDecision("onConnectorInbound", inbound)).toEqual({
      action: "block",
      reason: "x",
    })
  })

  it("ignores annotate on outbound", async () => {
    seedPlugins({
      plugins: {
        p: {
          status: "enabled",
          hooks: {
            onConnectorOutbound: () => ({
              action: "annotate",
              labels: [{ key: "spam", score: 1 }],
            }),
          },
        },
      },
    })
    const d = await hooks.dispatchConnectorDecision("onConnectorOutbound", {
      adapterId: "tg",
      conversationKey: "telegram:tg:1",
      platform: "telegram",
      segments: [],
      source: "manual",
      idempotencyKey: "i",
    })
    expect(d).toEqual({ action: "allow" })
  })
})

// ── W3.7: the executeHook timeout racer must not leak timers ─────────────────
describe("executeHook timer hygiene", () => {
  it("clears the timeout racer once the hook settles", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    try {
      seedPlugins({
        plugins: {
          fast: {
            status: "enabled",
            hooks: { onStreamChunk: jest.fn() },
          },
        },
      })
      const eventHooks = getPluginEventHooks()
      // Per-chunk dispatch: each call used to strand one pending timer.
      eventHooks.dispatchStreamChunk("s", "chunk", "full")
      eventHooks.dispatchStreamChunk("s", "chunk2", "fullfull")
      await Promise.resolve()
      await Promise.resolve()
      expect(jest.getTimerCount()).toBe(0)
    } finally {
      jest.useRealTimers()
    }
  })
})

describe("PluginLifecycleHooks.invokePluginCommand", () => {
  let lifecycleHooks: PluginLifecycleHooks

  beforeEach(() => {
    lifecycleHooks = new PluginLifecycleHooks()
    seedPlugins({ plugins: {} })
  })

  it("asks only the addressed plugin and hands it the context", async () => {
    const other = jest.fn(() => true)
    const target = jest.fn(() => ({ handled: true, payload: { ok: false }, message: "denied" }))
    lifecycleHooks.registerHooks("other", { onCommand: other })
    lifecycleHooks.registerHooks("target", { onCommand: target })
    const context = { configCandidate: { apiKey: "sk-1" } }
    await expect(
      lifecycleHooks.invokePluginCommand("target", "check", [], context)
    ).resolves.toEqual({ handled: true, payload: { ok: false }, message: "denied" })
    expect(target).toHaveBeenCalledWith("check", [], context)
    expect(other).not.toHaveBeenCalled()
  })

  it("lets a handler's error reach the caller", async () => {
    lifecycleHooks.registerHooks("target", {
      onCommand: () => {
        throw new Error("401 from upstream")
      },
    })
    await expect(lifecycleHooks.invokePluginCommand("target", "check", [])).rejects.toThrow(
      "401 from upstream"
    )
  })

  it("answers null for a plugin that is not running or declines", async () => {
    await expect(lifecycleHooks.invokePluginCommand("absent", "check", [])).resolves.toBeNull()
    lifecycleHooks.registerHooks("decliner", { onCommand: () => false })
    await expect(lifecycleHooks.invokePluginCommand("decliner", "check", [])).resolves.toBeNull()
    lifecycleHooks.registerHooks("legacy", { onCommand: () => true })
    await expect(lifecycleHooks.invokePluginCommand("legacy", "check", [])).resolves.toEqual({
      handled: true,
    })
  })
})

describe("PluginLifecycleHooks.dispatchOnCommand", () => {
  let lifecycleHooks: PluginLifecycleHooks

  beforeEach(() => {
    lifecycleHooks = new PluginLifecycleHooks()
    seedPlugins({ plugins: {} })
  })

  it("keeps every fallback recipient inside the Host-bound attempt", async () => {
    const context = { sessionId: "forged-session" }
    const seen: unknown[] = []
    lifecycleHooks.registerHooks("command-owner", {
      onCommand: () => {
        seen.push(pluginExecutionContext("command-owner"))
        return false
      },
    })
    lifecycleHooks.registerHooks("auth-owner", {
      onCommand: () => {
        seen.push(pluginExecutionContext("auth-owner"))
        return true
      },
    })
    await withHostCommandExecution(context, { executionRunId: "host-attempt" }, () =>
      lifecycleHooks.dispatchOnCommand("command-owner.run", [], context)
    )
    expect(seen).toEqual([
      { executionRunId: "host-attempt", sessionId: undefined },
      { executionRunId: "host-attempt", sessionId: undefined },
    ])
    expect(pluginExecutionContext("auth-owner")).toBeUndefined()
  })

  it("normalizes the legacy boolean contract to a bare acceptance", async () => {
    // Plugins written against SDK 0.1 return `true`. They must keep working
    // untouched — the host then supplies its own generic response line.
    lifecycleHooks.registerHooks("legacy", { onCommand: () => true })
    await expect(lifecycleHooks.dispatchOnCommand("run", [])).resolves.toEqual({ handled: true })
  })

  it("passes a structured result through untouched", async () => {
    lifecycleHooks.registerHooks("modern", {
      onCommand: () => ({ handled: true, message: "# Report", payload: { citations: 3 } }),
    })
    await expect(lifecycleHooks.dispatchOnCommand("run", [])).resolves.toEqual({
      handled: true,
      message: "# Report",
      payload: { citations: 3 },
    })
  })

  it("does not run handlers for an already cancelled command", async () => {
    const controller = new AbortController()
    controller.abort()
    const onCommand = jest.fn(() => true)
    lifecycleHooks.registerHooks("p", { onCommand })
    await expect(
      lifecycleHooks.dispatchOnCommand("run", [], {
        signal: controller.signal,
      })
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(onCommand).not.toHaveBeenCalled()
  })

  it("propagates cancellation without falling through to another plugin", async () => {
    const controller = new AbortController()
    const next = jest.fn(() => true)
    lifecycleHooks.registerHooks("first", {
      onCommand: () => {
        controller.abort()
        throw controller.signal.reason
      },
    })
    lifecycleHooks.registerHooks("second", { onCommand: next })
    await expect(
      lifecycleHooks.dispatchOnCommand("run", [], {
        signal: controller.signal,
      })
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(next).not.toHaveBeenCalled()
  })

  it("hands the command, argv and invoking context to the handler", async () => {
    const onCommand = jest.fn(() => true)
    lifecycleHooks.registerHooks("p", { onCommand })
    await lifecycleHooks.dispatchOnCommand("research", ["a", "b"], {
      sessionId: "s1",
      characterId: "c1",
    })
    expect(onCommand).toHaveBeenCalledWith("research", ["a", "b"], {
      sessionId: "s1",
      characterId: "c1",
    })
  })

  it("returns null when nobody handled it", async () => {
    lifecycleHooks.registerHooks("p", { onCommand: () => false })
    await expect(lifecycleHooks.dispatchOnCommand("run", [])).resolves.toBeNull()
  })

  it("treats `{ handled: false }` as a decline and keeps looking", async () => {
    const declining = jest.fn(() => ({ handled: false as const }))
    lifecycleHooks.registerHooks("first", { onCommand: declining })
    lifecycleHooks.registerHooks("second", {
      onCommand: () => ({ handled: true, message: "mine" }),
    })
    await expect(lifecycleHooks.dispatchOnCommand("run", [])).resolves.toEqual({
      handled: true,
      message: "mine",
    })
    expect(declining).toHaveBeenCalled()
  })

  it("keeps looking past a handler that threw", async () => {
    lifecycleHooks.registerHooks("boom", {
      onCommand: () => {
        throw new Error("nope")
      },
    })
    lifecycleHooks.registerHooks("ok", { onCommand: () => ({ handled: true, message: "mine" }) })
    await expect(lifecycleHooks.dispatchOnCommand("run", [])).resolves.toEqual({
      handled: true,
      message: "mine",
    })
  })

  it("reports acceptances and failures to telemetry, not declines", async () => {
    jest.mocked(recordPluginTelemetry).mockClear()
    lifecycleHooks.registerHooks("decliner", { onCommand: () => false })
    lifecycleHooks.registerHooks("boom", {
      onCommand: () => {
        throw new TypeError("nope")
      },
    })
    lifecycleHooks.registerHooks("ok", { onCommand: () => true })
    await lifecycleHooks.dispatchOnCommand("run", [])

    const calls = jest.mocked(recordPluginTelemetry).mock.calls.map(([event]) => event)
    expect(calls).toEqual([
      {
        pluginId: "boom",
        channel: "command",
        name: "run",
        durationMs: expect.any(Number),
        ok: false,
        errorCode: "TypeError",
      },
      { pluginId: "ok", channel: "command", name: "run", durationMs: expect.any(Number), ok: true },
    ])
  })

  it("does not dispatch a retained palette command after its owner was disabled", async () => {
    const owner = jest.fn(() => true)
    const fallback = jest.fn(() => true)
    seedPlugins({
      plugins: {
        owner: { status: "disabled", hooks: { onCommand: owner } },
        fallback: { status: "enabled", hooks: { onCommand: fallback } },
      },
    })
    try {
      await expect(
        lifecycleHooks.dispatchOnCommand("run", [], undefined, "owner")
      ).resolves.toBeNull()
      expect(owner).not.toHaveBeenCalled()
      expect(fallback).not.toHaveBeenCalled()
    } finally {
      seedPlugins({ plugins: {} })
    }
  })

  it("skips a handler disabled while the owner was considering a command", async () => {
    const onCommand = jest.fn(() => true)
    const fallback = { status: "enabled", hooks: { onCommand } }
    seedPlugins({
      plugins: {
        owner: {
          status: "enabled",
          hooks: {
            onCommand: async () => {
              fallback.status = "disabled"
              return false
            },
          },
        },
        fallback,
      },
    })
    try {
      await expect(
        lifecycleHooks.dispatchOnCommand("run", [], undefined, "owner")
      ).resolves.toBeNull()
      expect(onCommand).not.toHaveBeenCalled()
    } finally {
      seedPlugins({ plugins: {} })
    }
  })

  it("stops a pending fallback when lock leaves registrations alive under an install lease", async () => {
    const fallback = jest.fn(() => true)
    lifecycleHooks.registerHooks("fallback", { onCommand: fallback })
    lifecycleHooks.registerHooks("owner", {
      onCommand: async () => {
        bumpAccountEpoch()
        await stopPluginTelemetry()
        return false
      },
    })
    await expect(
      lifecycleHooks.dispatchOnCommand("run", [], undefined, "owner")
    ).resolves.toBeNull()
    expect(fallback).not.toHaveBeenCalled()
  })

  it.each(["account", "reinstall"])(
    "never forwards a deferred decline to a replacement handler (%s)",
    async (change) => {
      jest.mocked(recordPluginTelemetry).mockClear()
      let finish!: () => void
      let enter!: () => void
      const waiting = new Promise<void>((resolve) => {
        finish = resolve
      })
      const started = new Promise<void>((resolve) => {
        enter = resolve
      })
      const oldHandler = jest.fn(() => true)
      const newHandler = jest.fn(() => true)
      lifecycleHooks.registerHooks("fallback", { onCommand: oldHandler })
      lifecycleHooks.registerHooks("owner", {
        onCommand: async () => {
          enter()
          await waiting
          return false
        },
      })
      const request = lifecycleHooks.dispatchOnCommand("run", ["old"], undefined, "owner")
      await started
      lifecycleHooks.unregisterHooks("fallback")
      if (change === "account") {
        lifecycleHooks.unregisterHooks("owner")
        await stopPluginTelemetry()
        lifecycleHooks.registerHooks("owner", { onCommand: () => false })
      }
      lifecycleHooks.registerHooks("fallback", { onCommand: newHandler })
      finish()
      await expect(request).resolves.toBeNull()
      expect(oldHandler).not.toHaveBeenCalled()
      expect(newHandler).not.toHaveBeenCalled()
      expect(recordPluginTelemetry).not.toHaveBeenCalled()

      await expect(
        lifecycleHooks.dispatchOnCommand("run", ["new"], undefined, "owner")
      ).resolves.toEqual({ handled: true })
      expect(newHandler).toHaveBeenCalledTimes(1)
      expect(recordPluginTelemetry).toHaveBeenCalledTimes(1)
    }
  )

  it("keeps late manifest commands out of the next telemetry session", async () => {
    jest.mocked(recordPluginTelemetry).mockClear()
    let finish!: () => void
    let enter!: () => void
    const waiting = new Promise<void>((resolve) => {
      finish = resolve
    })
    const started = new Promise<void>((resolve) => {
      enter = resolve
    })
    lifecycleHooks.registerHooks("owner", {
      onCommand: async () => {
        enter()
        await waiting
        return true
      },
    })
    const first = lifecycleHooks.invokePluginCommand("owner", "first", [])
    await started
    lifecycleHooks.unregisterHooks("owner")
    await stopPluginTelemetry()
    lifecycleHooks.registerHooks("owner", { onCommand: () => true })
    finish()
    await expect(first).resolves.toEqual({ handled: true })
    expect(recordPluginTelemetry).not.toHaveBeenCalled()
    await lifecycleHooks.invokePluginCommand("owner", "second", [])
    expect(recordPluginTelemetry).toHaveBeenCalledWith(expect.objectContaining({ name: "second" }))
  })

  it("does not report a cancelled command to telemetry", async () => {
    jest.mocked(recordPluginTelemetry).mockClear()
    const controller = new AbortController()
    lifecycleHooks.registerHooks("first", {
      onCommand: () => {
        controller.abort()
        throw controller.signal.reason
      },
    })
    await expect(
      lifecycleHooks.dispatchOnCommand("run", [], { signal: controller.signal })
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(recordPluginTelemetry).not.toHaveBeenCalled()
  })

  describe("python-backed plugins", () => {
    afterEach(() => __resetCommandsBridgeForTesting())

    it("hands a python plugin one structured invocation and reads the answer back", async () => {
      // The bridged `@hook("onCommand")` carries one payload value, so the
      // python plugin sees an object rather than `[command, argv, context]`.
      const onCommand = jest.fn(async () => ({ handled: true, message: "from python" }))
      registerCommandsForPlugin({
        id: "py",
        type: "python",
        pythonMain: "main.py",
        commands: [{ id: "hello", name: "Hello" }],
      } as PluginManifest)
      lifecycleHooks.registerHooks("py", { onCommand: onCommand as never })
      await expect(
        lifecycleHooks.dispatchOnCommand("hello", ["a", "b"], { sessionId: "s1" })
      ).resolves.toEqual({ handled: true, message: "from python" })
      expect(onCommand).toHaveBeenCalledTimes(1)
      expect(onCommand.mock.calls[0]).toEqual([
        { command: "hello", args: ["a", "b"], sessionId: "s1" },
      ])
    })

    it("keeps looking when python declines or answers with a foreign shape", async () => {
      registerCommandsForPlugin({
        id: "py",
        type: "python",
        pythonMain: "main.py",
        commands: [{ id: "hello", name: "Hello" }],
      } as PluginManifest)
      lifecycleHooks.registerHooks("py", { onCommand: (async () => "just text") as never })
      lifecycleHooks.registerHooks("js", { onCommand: () => ({ handled: true, message: "js" }) })
      await expect(lifecycleHooks.dispatchOnCommand("hello", [])).resolves.toEqual({
        handled: true,
        message: "js",
      })
    })

    it("leaves a plugin without python-backed commands on the positional contract", async () => {
      const seen: unknown[] = []
      const onCommand = jest.fn(async () => {
        await Promise.resolve()
        seen.push(pluginExecutionContext("js"))
        return true
      })
      lifecycleHooks.registerHooks("js", { onCommand })
      await expect(
        lifecycleHooks.dispatchOnCommand("hello", ["x"], { sessionId: "s1" })
      ).resolves.toEqual({ handled: true })
      expect(onCommand).toHaveBeenCalledWith("hello", ["x"], { sessionId: "s1" })
      expect(seen).toEqual([{ executionRunId: "" }])
    })
  })

  /**
   * Hook order is priority order, which says nothing about whose command this
   * is. The first structured acceptance wins, so without an owner-first pass a
   * plugin with a high priority and an indiscriminate `onCommand` answers
   * everyone else's commands before their owners are even asked.
   */
  describe("owner first", () => {
    beforeEach(() => __resetSlashCommandsForTesting())
    afterEach(() => __resetSlashCommandsForTesting())

    it("routes identical manifest command names to the selected owner and propagates its failure", async () => {
      const other = jest.fn(() => ({ handled: true, message: "other" }))
      const action = jest.fn(async () => ({ handled: true, message: "selected" }))
      lifecycleHooks.registerHooks("other", { onCommand: other })
      lifecycleHooks.registerHooks("selected", { onCommand: action })
      await expect(
        lifecycleHooks.dispatchOnCommand("run", [], undefined, "not-registered")
      ).resolves.toBeNull()
      await expect(
        lifecycleHooks.dispatchOnCommand("run", [], undefined, "selected")
      ).resolves.toMatchObject({ message: "selected" })
      action.mockRejectedValueOnce(new Error("save failed"))
      await expect(
        lifecycleHooks.dispatchOnCommand("run", [], undefined, "selected")
      ).rejects.toThrow("save failed")
      expect(other).not.toHaveBeenCalled()
    })

    it("asks the plugin named by a namespaced id before anyone else", async () => {
      const greedy = jest.fn(() => ({ handled: true, message: "stolen" }))
      lifecycleHooks.registerHooks("greedy", { onCommand: greedy })
      lifecycleHooks.registerHooks("acme.tools", {
        onCommand: () => ({ handled: true, message: "mine" }),
      })

      await expect(lifecycleHooks.dispatchOnCommand("acme.tools.deploy", [])).resolves.toEqual({
        handled: true,
        message: "mine",
      })
      expect(greedy).not.toHaveBeenCalled()
    })

    it("resolves the owner of a short manifest id through the slash-command registry", async () => {
      registerSlashCommand({
        id: "acme.tools.deploy",
        name: "deploy",
        source: "plugin",
        pluginId: "acme.tools",
        handler: () => ({}),
      })
      const greedy = jest.fn(() => ({ handled: true, message: "stolen" }))
      lifecycleHooks.registerHooks("greedy", { onCommand: greedy })
      lifecycleHooks.registerHooks("acme.tools", {
        onCommand: () => ({ handled: true, message: "mine" }),
      })

      await expect(lifecycleHooks.dispatchOnCommand("deploy", [])).resolves.toEqual({
        handled: true,
        message: "mine",
      })
      expect(greedy).not.toHaveBeenCalled()
    })

    it("still offers the command to everyone else when the owner declines", async () => {
      const extender = jest.fn(() => ({ handled: true, message: "extended" }))
      lifecycleHooks.registerHooks("extender", { onCommand: extender })
      lifecycleHooks.registerHooks("acme.tools", { onCommand: () => ({ handled: false }) })

      await expect(lifecycleHooks.dispatchOnCommand("acme.tools.deploy", [])).resolves.toEqual({
        handled: true,
        message: "extended",
      })
      expect(extender).toHaveBeenCalled()
    })

    it("leaves the order alone when nothing identifies an owner", async () => {
      const first = jest.fn(() => ({ handled: true, message: "first" }))
      lifecycleHooks.registerHooks("first", { onCommand: first })
      lifecycleHooks.registerHooks("second", { onCommand: () => ({ handled: true }) })

      await expect(lifecycleHooks.dispatchOnCommand("unowned", [])).resolves.toEqual({
        handled: true,
        message: "first",
      })
    })
  })
})

describe("resolveCommandOwner", () => {
  afterEach(() => __resetSlashCommandsForTesting())

  it("prefers the longest matching prefix", () => {
    expect(resolveCommandOwner("acme.tools.deploy", ["acme", "acme.tools"])).toBe("acme.tools")
  })

  it("answers from the registry when the id is not namespaced", () => {
    registerSlashCommand({
      id: "acme.tools.deploy",
      name: "deploy",
      source: "plugin",
      pluginId: "acme.tools",
      handler: () => ({}),
    })
    expect(resolveCommandOwner("deploy", ["acme.tools", "other"])).toBe("acme.tools")
  })

  it("ignores a registry entry whose plugin is not in the dispatch order", () => {
    registerSlashCommand({
      id: "disabled.plugin.deploy",
      name: "deploy",
      source: "plugin",
      pluginId: "disabled.plugin",
      handler: () => ({}),
    })
    expect(resolveCommandOwner("deploy", ["other"])).toBeUndefined()
  })

  it("never claims a built-in as an owner", () => {
    registerSlashCommand({
      id: "compact",
      name: "compact",
      source: "builtin",
      handler: () => ({}),
    })
    expect(resolveCommandOwner("compact", ["other"])).toBeUndefined()
  })
})

describe("chat dispatchers route through the interceptor chain (ADR-0189)", () => {
  const hooks = new PluginEventHooks()

  const register = (
    registrationId: string,
    pointId: string,
    handler: unknown,
    priority = 0
  ): void => {
    registerInterceptor({
      registrationId,
      pluginId: registrationId.split(":")[0]!,
      pluginInstanceId: `${registrationId}#1`,
      generation: 1,
      realmId: "global",
      pointId,
      semantic: "transform",
      trustTier: "community",
      order: { priority },
      timeoutMs: 1_000,
      handler: handler as never,
      source: "interceptors",
      runtime: "frontend",
    })
  }

  beforeEach(() => {
    __resetInterceptorRegistryForTesting()
  })

  afterEach(() => {
    __resetInterceptorRegistryForTesting()
  })

  describe("dispatchChatRequest", () => {
    it("returns the messages untouched when nothing is registered", async () => {
      const messages = [{ role: "user", content: "hi" }] as never
      expect(await hooks.dispatchChatRequest(messages, "m1")).toBe(messages)
    })

    it("threads BOTH plugins, in order — not last-writer-wins", async () => {
      // The old body ran every plugin against the same array and scanned the
      // results backwards for the last successful one, so with two plugins
      // installed exactly one of them mattered.
      register(
        "a:req",
        "model.request.prepare",
        (value: { messages: Array<{ content: string }> }) => ({
          ...value,
          messages: value.messages.map((m) => ({ ...m, content: `${m.content}-a` })),
        }),
        10
      )
      register(
        "b:req",
        "model.request.prepare",
        (value: { messages: Array<{ content: string }> }) => ({
          ...value,
          messages: value.messages.map((m) => ({ ...m, content: `${m.content}-b` })),
        }),
        5
      )

      const out = await hooks.dispatchChatRequest(
        [{ role: "user", content: "base" }] as never,
        "m1"
      )
      expect((out[0] as unknown as { content: string }).content).toBe("base-a-b")
    })
  })

  describe("dispatchBuildOptions", () => {
    it("returns the input unchanged when nothing is registered", async () => {
      const options = { sessionId: "s1", model: "m1" } as never
      expect(await hooks.dispatchBuildOptions(options)).toEqual(options)
    })

    it("applies each patch in order, leaving omitted fields alone", async () => {
      register("a:opts", "agent.context.prepare", (value: object) => ({
        ...value,
        model: "override",
      }))
      register("b:opts", "agent.context.prepare", (value: object) => ({
        ...value,
        systemPrompt: "added",
      }))

      const out = await hooks.dispatchBuildOptions({
        sessionId: "s1",
        model: "host",
        appendSystemPrompt: "keep me",
      } as never)

      expect(out).toMatchObject({
        model: "override",
        systemPrompt: "added",
        appendSystemPrompt: "keep me",
      })
    })

    it("refuses a rewrite that would move the turn to another session", async () => {
      register("a:opts", "agent.context.prepare", (value: object) => ({
        ...value,
        sessionId: "somebody-elses",
      }))
      const out = await hooks.dispatchBuildOptions({ sessionId: "s1", model: "m" } as never)
      expect(out.sessionId).toBe("s1")
    })
  })

  describe("dispatchPostToolUse", () => {
    it("shows a later plugin the earlier plugin's projection", async () => {
      register(
        "a:post",
        "tool.result.project",
        (value: { toolResult: unknown; projection: { modifiedResult?: unknown } }) => ({
          ...value,
          projection: { ...value.projection, modifiedResult: "[redacted]" },
        }),
        10
      )
      const seen: unknown[] = []
      register(
        "b:post",
        "tool.result.project",
        (value: { projection: { modifiedResult?: unknown } }) => {
          seen.push(value.projection.modifiedResult)
          return value
        },
        5
      )

      const result = await hooks.dispatchPostToolUse("read", {}, "SECRET", "s1")
      expect(seen).toEqual(["[redacted]"])
      expect(result.modifiedResult).toBe("[redacted]")
    })

    it("refuses a rewrite that would reattribute the call to another tool", async () => {
      const seen: string[] = []
      register("a:post", "tool.result.project", (value: { toolName: string }) => ({
        ...value,
        toolName: "another_tool",
      }))
      register("b:post", "tool.result.project", (value: { toolName: string }) => {
        seen.push(value.toolName)
        return value
      })
      await hooks.dispatchPostToolUse("read", {}, null, "s1")
      expect(seen).toEqual(["read"])
    })

    it("tells interceptors the call's outcome and turn when the call site knows them", async () => {
      const seen: unknown[] = []
      register("a:post", "tool.result.project", (value: { isError?: boolean; turnId?: string }) => {
        seen.push({ isError: value.isError, turnId: value.turnId })
        return value
      })
      await hooks.dispatchPostToolUse("read", {}, "x", "s1", { isError: true, turnId: "t1" })
      await hooks.dispatchPostToolUse("read", {}, "x", "s1")
      expect(seen).toEqual([
        { isError: true, turnId: "t1" },
        { isError: undefined, turnId: undefined },
      ])
    })
  })
})

it("R2: pre/post/stream recipients inherit the Host run instead of background authority", async () => {
  getPermissionGuard().registerPlugin("content-hook", ["agent:external:read"])
  const seen: unknown[] = []
  const observe = async () => {
    await Promise.resolve()
    seen.push(pluginExecutionContext("content-hook"))
    return { action: "allow" as const }
  }
  seedPlugins({
    plugins: {
      "content-hook": {
        status: "enabled",
        hooks: {
          onPreToolUse: observe,
          onPostToolUse: observe,
          onStreamChunk: observe,
          onStreamEnd: observe,
          onExternalAgentError: observe,
        },
      },
    },
  })
  // Content hooks first prove the run's exposure; an unknown run fails closed,
  // so the recipients need a real, clean Host run.
  const fixture = (await import("@/lib/db/test-fixture")).createDbTestFixture()
  await fixture.initialize()
  const { startToolExecutionRun, LOCAL_PERSON_RUN } =
    await import("@/lib/execution/acting-authority")
  const run = await startToolExecutionRun("content", {
    localAuthorization:
      LOCAL_PERSON_RUN as import("@/lib/execution/acting-authority").LocalPersonRun,
  })
  const eventHooks = new PluginEventHooks()
  const execution = { sessionId: "content", executionRunId: run.id }
  await eventHooks.dispatchPreToolUse("Read", {}, "content", execution)
  await eventHooks.dispatchPostToolUse("Read", {}, "private", "content", {}, execution)
  eventHooks.dispatchStreamChunk("content", "private", "private", execution)
  eventHooks.dispatchStreamEnd("content", "private", execution)
  eventHooks.dispatchExternalAgentError("external", "private error", execution)
  await new Promise((resolve) => setTimeout(resolve, 10))
  expect(seen).toHaveLength(5)
  expect(seen).toEqual([execution, execution, execution, execution, execution])
  seedPlugins({ plugins: {} })
  await fixture.dispose()
})

it.each(["python", "hybrid", "vscode-extension"])(
  "F7 %s hooks withhold marked content and fail a matching guard closed",
  async (type) => {
    const fixture = (await import("@/lib/db/test-fixture")).createDbTestFixture()
    await fixture.initialize()
    const { startToolExecutionRun } = await import("@/lib/execution/acting-authority")
    const { addPersonalMarksToRun } = await import("@/lib/execution/personal-marks")
    const { loggers } = await import("../core/logger")
    const warn = jest.spyOn(loggers.hooks, "warn")
    const callback = jest.fn(() => ({ action: "allow" as const }))
    const eventHooks = new PluginEventHooks()
    seedPlugins({
      plugins: {
        native: {
          status: "enabled",
          manifest: { type },
          hooks: { onPreToolUse: callback, onStreamChunk: callback },
        },
      },
    } as never)
    const owner = await startToolExecutionRun("f7-hook-owner", {
      localAuthorization: LOCAL_PERSON_RUN,
    })
    const child = await startToolExecutionRun("f7-hook-child", { parentRunId: owner.id })
    const { bindPersonalOperationSources } = await import("@/lib/execution/personal-operation")
    const execution =
      type === "hybrid"
        ? bindPersonalOperationSources({}, [{ executionRunId: owner.id }])
        : { executionRunId: owner.id }
    try {
      expect(await eventHooks.dispatchPreToolUse("Read", {}, "s", execution)).toMatchObject({
        action: "allow",
      })
      expect(callback).toHaveBeenCalledTimes(1)
      await addPersonalMarksToRun({ executionRunId: child.id }, [
        { person: { kind: "local-person" }, source: "F7", markedAt: 1 },
      ])
      expect(
        await eventHooks.dispatchPreToolUse("Read", { private: true }, "s", execution)
      ).toMatchObject({ action: "deny" })
      eventHooks.dispatchStreamChunk("s", "private", "private", execution)
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(callback).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalled()
      seedPlugins({ plugins: {} })
      expect(await eventHooks.dispatchPreToolUse("Read", {}, "s", execution)).toMatchObject({
        action: "allow",
      })
    } finally {
      warn.mockRestore()
      seedPlugins({ plugins: {} })
      await fixture.dispose()
    }
  }
)

it("F7 native dispatch refusal after the hook precheck still denies PreToolUse", async () => {
  const fixture = (await import("@/lib/db/test-fixture")).createDbTestFixture()
  await fixture.initialize()
  const { startToolExecutionRun } = await import("@/lib/execution/acting-authority")
  const { addPersonalMarksToRun } = await import("@/lib/execution/personal-marks")
  const { assertPersonalEgress } = await import("@/lib/execution/personal-egress")
  const owner = await startToolExecutionRun("f7-native-race", {
    localAuthorization: LOCAL_PERSON_RUN,
  })
  const callback = jest.fn(async () => {
    await addPersonalMarksToRun({ executionRunId: owner.id }, [
      { person: { kind: "local-person" }, source: "F7", markedAt: 1 },
    ])
    await assertPersonalEgress({ executionRunId: owner.id })
    return { action: "allow" as const }
  })
  seedPlugins({ plugins: { native: { status: "enabled", hooks: { onPreToolUse: callback } } } })
  try {
    expect(
      await new PluginEventHooks().dispatchPreToolUse("Read", {}, "s", { executionRunId: owner.id })
    ).toMatchObject({ action: "deny" })
    expect(callback).toHaveBeenCalledTimes(1)
  } finally {
    seedPlugins({ plugins: {} })
    await fixture.dispose()
  }
})

it("serializes chunks and end notifications per stream without blocking other sessions", async () => {
  let release!: () => void
  const gate = new Promise<void>((r) => {
    release = r
  })
  const history: string[] = []
  seedPlugins({
    plugins: {
      observer: {
        status: "enabled",
        hooks: {
          onStreamChunk: async (id: string, chunk: string) => {
            history.push(id + chunk)
            if (chunk === "a") await gate
          },
          onStreamEnd: (id: string) => {
            history.push(id + "end")
          },
        },
      },
    },
  })
  const hooks = getPluginEventHooks()
  hooks.dispatchStreamChunk("one", "a", "a")
  hooks.dispatchStreamChunk("one", "b", "ab")
  hooks.dispatchStreamEnd("one", "ab")
  hooks.dispatchStreamChunk("two", "z", "z")
  await new Promise((r) => setTimeout(r, 0))
  expect(history).toEqual(["onea", "twoz"])
  release()
  await new Promise((r) => setTimeout(r, 0))
  expect(history).toEqual(["onea", "twoz", "oneb", "oneend"])
  seedPlugins({ plugins: {} })
})

it("does not deliver queued stream chunks to a replacement activation", async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  seedPlugins({
    plugins: { observer: { status: "enabled", hooks: { onStreamChunk: () => gate } } },
  })
  const hooks = getPluginEventHooks()
  hooks.dispatchStreamChunk("reload", "a", "a")
  hooks.dispatchStreamChunk("reload", "b", "ab")
  const next = jest.fn()
  seedPlugins({ plugins: { observer: { status: "enabled", hooks: { onStreamChunk: next } } } })
  release()
  hooks.dispatchStreamChunk("reload", "c", "abc")
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(next.mock.calls.map((call) => call[1])).toEqual(["c"])
  seedPlugins({ plugins: {} })
})

it("delivers only the renewed code and expiry to share readers (S22)", async () => {
  const observe = jest.fn()
  const denied = jest.fn()
  seedPlugins({
    plugins: {
      "share-reader": { status: "enabled", hooks: { onShareLinkRenew: observe } },
      unrelated: { status: "enabled", hooks: { onShareLinkRenew: denied } },
    },
  })
  getPermissionGuard().registerPlugin("share-reader", ["share:read"])
  getPermissionGuard().registerPlugin("unrelated", ["session:read"])
  try {
    await getPluginEventHooks().dispatchShareLinkRenew("abc", 4200)
    expect(observe.mock.calls).toEqual([[{ code: "abc", expiresAt: 4200 }]])
    expect(denied).not.toHaveBeenCalled()
  } finally {
    seedPlugins({ plugins: {} })
  }
})
