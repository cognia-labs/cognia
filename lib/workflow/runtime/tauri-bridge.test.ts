/**
 * @jest-environment jsdom
 *
 * Web-mode behavior of the workflow Tauri bridge. Without the Tauri globals
 * `isTauri()` is false, so every wrapper degrades gracefully instead of
 * throwing — the orchestrator must run end-to-end in the browser shell.
 *
 * The native-call suites below pin the two things the bridge got wrong for a
 * long time: which hosts have a workflow state to talk to (the desktop AND
 * the headless brain, never a companion), and the argument shape the Rust
 * commands read (`{ input }`, not the bare object).
 */
import {
  respondToWebhook,
  registerTrigger,
  reloadInFlightRuns,
  getWebhookUrl,
  unregisterTrigger,
  createNativeWorkflowWaitpoint,
  getNativeWorkflowWaitpoint,
  listNativePendingWorkflowWaitpoints,
  decideNativeWorkflowWaitpoint,
  persistNativeWorkflowWaitEvent,
  pruneNativeWorkflowWaitEvents,
} from "./tauri-bridge"

describe("tauri-bridge (web mode, no Tauri globals)", () => {
  it("respondToWebhook resolves to false (no receiver to answer)", async () => {
    await expect(
      respondToWebhook("whr_1", { status: 200, body: "ok", headers: { "x-a": "b" } })
    ).resolves.toBe(false)
  })

  it("respondToWebhook tolerates an omitted headers map", async () => {
    await expect(respondToWebhook("whr_2", { status: 204, body: "" })).resolves.toBe(false)
  })

  it("registerTrigger arms nothing and says nobody will (T09)", async () => {
    await expect(
      registerTrigger({
        workflowId: "wf",
        triggerId: "trg",
        kind: "trigger.webhook",
        enabled: true,
        webhookPath: "x",
        webhookAwaitResponse: true,
      })
    ).resolves.toBe("unhosted")
  })

  it("reloadInFlightRuns returns an empty list in web mode", async () => {
    await expect(reloadInFlightRuns()).resolves.toEqual([])
  })

  it("unregisterTrigger resolves with workflow-scoped identity in web mode", async () => {
    await expect(unregisterTrigger("wf", "trg")).resolves.toBeUndefined()
  })

  it("getWebhookUrl returns null in web mode", async () => {
    await expect(getWebhookUrl("wf", "trg")).resolves.toBeNull()
  })

  it("durable waitpoint mirror degrades to the web repository outside Tauri", async () => {
    const waitpoint = {
      id: "wait_1",
      kind: "approval" as const,
      status: "pending" as const,
      runId: "run_1",
      workflowId: "wf_1",
      stepId: "gate",
      key: "approval:wait_1",
      createdAt: 1,
      notBefore: 1,
      updatedAt: 1,
    }
    await expect(createNativeWorkflowWaitpoint(waitpoint)).resolves.toBeNull()
    await expect(getNativeWorkflowWaitpoint("wait_1")).resolves.toBeNull()
    await expect(listNativePendingWorkflowWaitpoints()).resolves.toBeNull()
    await expect(
      decideNativeWorkflowWaitpoint("wait_1", {
        outcome: "approved",
        respondedBy: "test",
        resolvedAt: 2,
      })
    ).resolves.toBeNull()
    await expect(
      persistNativeWorkflowWaitEvent({
        id: "event_1",
        key: "ready",
        source: "test",
        emittedAt: 1,
        expiresAt: 2,
      })
    ).resolves.toBeUndefined()
    await expect(pruneNativeWorkflowWaitEvents(2)).resolves.toBeNull()
  })

  it("listenTriggerEvents returns a no-op unsubscribe in web mode (stub transport)", async () => {
    const { listenTriggerEvents } = await import("./tauri-bridge")
    const stop = await listenTriggerEvents(() => {})
    expect(stop()).toBeUndefined()
  })

  it("listenResumeEvents returns a no-op unsubscribe in web mode", async () => {
    const { listenResumeEvents } = await import("./tauri-bridge")
    const stop = await listenResumeEvents(() => {})
    expect(stop()).toBeUndefined()
  })
})

describe("tauri-bridge listeners (non-Tauri host with an events plane)", () => {
  afterEach(() => {
    jest.resetModules()
    jest.dontMock("@/lib/tauri")
  })

  it("listenTriggerEvents subscribes to workflow:trigger through the active transport", async () => {
    const unsubscribe = jest.fn()
    const subscribe = jest.fn(
      (_channel: string, _handler: (payload: unknown) => void) => unsubscribe
    )
    jest.doMock("@/lib/tauri", () => ({ transport: { subscribe } }))
    const { listenTriggerEvents, listenResumeEvents } = await import("./tauri-bridge")
    const handler = jest.fn()
    const stop = await listenTriggerEvents(handler)
    expect(subscribe).toHaveBeenCalledWith("workflow:trigger", expect.any(Function))
    // Frames are handed to the handler as-is (already the payload).
    subscribe.mock.calls[0][1]({ workflowId: "wf", kind: "trigger.cron" })
    expect(handler).toHaveBeenCalledWith({ workflowId: "wf", kind: "trigger.cron" })
    stop()
    expect(unsubscribe).toHaveBeenCalledTimes(1)

    await listenResumeEvents(() => {})
    expect(subscribe).toHaveBeenLastCalledWith("workflow:resume", expect.any(Function))
  })

  it("is subscribed once a host that arms triggers has answered", async () => {
    ;(globalThis as { __COGNIA_HEADLESS__?: unknown }).__COGNIA_HEADLESS__ = true
    let answer = () => {}
    const whenSubscribed = jest.fn(
      (_channels: string[]) => new Promise<void>((resolve) => (answer = resolve))
    )
    const subscribe = jest.fn((_channel: string, _handler: (payload: unknown) => void) => jest.fn())
    jest.doMock("@/lib/tauri", () => ({ transport: { subscribe, whenSubscribed } }))
    try {
      const { listenFileWatchStatus, listenTriggerEvents } = await import("./tauri-bridge")
      let listening = false
      const waiting = listenTriggerEvents(() => {}).then(() => (listening = true))
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(whenSubscribed).toHaveBeenCalledWith(["workflow:trigger"])
      expect(listening).toBe(false)
      answer()
      await waiting

      const onStatus = jest.fn()
      const statuses = listenFileWatchStatus(onStatus)
      await new Promise((resolve) => setTimeout(resolve, 0))
      answer()
      await statuses
      const status = { workflowId: "wf", triggerId: "t", root: "/r", runId: "r1" }
      const [channel, deliver] = subscribe.mock.calls[1]
      expect(channel).toBe("workflow:file-watch-status")
      deliver(status)
      expect(onStatus).toHaveBeenCalledWith(status)
    } finally {
      delete (globalThis as { __COGNIA_HEADLESS__?: unknown }).__COGNIA_HEADLESS__
    }
  })

  it("rejects when the subscription fails (T08)", async () => {
    jest.doMock("@/lib/tauri", () => ({
      transport: {
        subscribe: () => {
          throw new Error("no events plane")
        },
      },
    }))
    const { listenTriggerEvents } = await import("./tauri-bridge")
    await expect(listenTriggerEvents(() => {})).rejects.toThrow("no events plane")
  })

  it("accepts a transport without events only on a shell that arms nothing (T08)", async () => {
    jest.doMock("@/lib/tauri", () => ({ transport: {} }))
    const web = await import("./tauri-bridge")
    expect((await web.listenTriggerEvents(() => {}))()).toBeUndefined()
    ;(globalThis as { __COGNIA_HEADLESS__?: unknown }).__COGNIA_HEADLESS__ = true
    try {
      jest.resetModules()
      const brain = await import("./tauri-bridge")
      await expect(brain.listenTriggerEvents(() => {})).rejects.toThrow("workflow:trigger")
    } finally {
      delete (globalThis as { __COGNIA_HEADLESS__?: unknown }).__COGNIA_HEADLESS__
    }
  })
})

describe("tauri-bridge listeners (Tauri mode)", () => {
  afterEach(() => {
    jest.resetModules()
    jest.dontMock("@tauri-apps/api/event")
    delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
  })

  /**
   * Loads a fresh copy of the bridge with Tauri globals present and
   * `@tauri-apps/api/event` mocked. `_isTauri` is cached at module scope,
   * so the module must be re-required after the global is stubbed.
   */
  async function loadBridgeWithMockedListen(unlisten: () => void | Promise<void>) {
    jest.resetModules()
    ;(window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {}
    const listen = jest.fn().mockResolvedValue(unlisten)
    jest.doMock("@tauri-apps/api/event", () => ({ listen }))
    const bridge = await import("./tauri-bridge")
    return { bridge, listen }
  }

  it("wraps the trigger unlisten in safeUnlisten so a StrictMode-race rejection is swallowed", async () => {
    // Tauri's injected unregisterListener throws "undefined is not an object
    // (evaluating 'listeners[eventId].handlerId')" as an async rejection when
    // the registration eval hasn't landed yet — the disposer must not rethrow.
    const rejecting = jest
      .fn()
      .mockRejectedValue(
        new TypeError("undefined is not an object (evaluating 'listeners[eventId].handlerId')")
      )
    const { bridge, listen } = await loadBridgeWithMockedListen(rejecting)
    const stop = await bridge.listenTriggerEvents(() => {})
    expect(listen).toHaveBeenCalledWith("workflow:trigger", expect.any(Function))
    expect(() => stop()).not.toThrow()
    expect(rejecting).toHaveBeenCalledTimes(1)
    // Drain microtasks — an unhandled rejection here would fail the suite.
    await Promise.resolve()
    await Promise.resolve()
  })

  it("wraps the resume unlisten and swallows synchronous throws too", async () => {
    const throwing = jest.fn(() => {
      throw new TypeError("listeners[eventId] is undefined")
    })
    const { bridge, listen } = await loadBridgeWithMockedListen(throwing)
    const stop = await bridge.listenResumeEvents(() => {})
    expect(listen).toHaveBeenCalledWith("workflow:resume", expect.any(Function))
    expect(() => stop()).not.toThrow()
    expect(throwing).toHaveBeenCalledTimes(1)
  })

  it("rejects when Tauri refuses the subscription (T08)", async () => {
    const { bridge, listen } = await loadBridgeWithMockedListen(() => {})
    listen.mockRejectedValueOnce(new Error("event.listen not allowed"))
    await expect(bridge.listenTriggerEvents(() => {})).rejects.toThrow("not allowed")
  })

  it("still delivers event payloads to the handler", async () => {
    const { bridge, listen } = await loadBridgeWithMockedListen(() => {})
    const handler = jest.fn()
    await bridge.listenTriggerEvents(handler)
    const cb = listen.mock.calls[0][1] as (e: { payload: unknown }) => void
    cb({ payload: { workflowId: "wf", kind: "trigger.cron", originAt: 1 } })
    expect(handler).toHaveBeenCalledWith({ workflowId: "wf", kind: "trigger.cron", originAt: 1 })
  })
})

describe("tauri-bridge native calls (headless brain)", () => {
  afterEach(() => {
    jest.resetModules()
    jest.dontMock("@/lib/tauri")
    jest.dontMock("./companion-run-events")
    delete (globalThis as { __COGNIA_HEADLESS__?: unknown }).__COGNIA_HEADLESS__
  })

  /**
   * The brain marks itself with `__COGNIA_HEADLESS__` before anything else
   * boots (`cli/src/serve/serve-command.ts`), and `detectHostProfile` reads
   * that marker ahead of every browser check. The transport is the brain's
   * `CompanionTransport`; here it is a recording stub.
   */
  async function loadHeadlessBridge(call: jest.Mock) {
    jest.resetModules()
    ;(globalThis as { __COGNIA_HEADLESS__?: unknown }).__COGNIA_HEADLESS__ = true
    jest.doMock("@/lib/tauri", () => ({ transport: { call } }))
    jest.doMock("./companion-run-events", () => ({
      notifyCompanionsOfRunState: jest.fn(async () => undefined),
    }))
    return import("./tauri-bridge")
  }

  it("routes mirror writes through the shared transport, wrapped the way the Rust commands read them", async () => {
    const call = jest.fn(async () => null)
    const bridge = await loadHeadlessBridge(call)
    await bridge.persistRunState({ runId: "run_1", workflowId: "wf_1", status: "running" })
    expect(call).toHaveBeenCalledWith("workflow_persist_run_state", {
      input: { runId: "run_1", workflowId: "wf_1", status: "running" },
    })
    await bridge.registerTrigger({
      workflowId: "wf_1",
      triggerId: "trg_1",
      kind: "trigger.cron",
      enabled: true,
      cron: "0 9 * * *",
    })
    expect(call).toHaveBeenLastCalledWith("workflow_register_trigger", {
      input: expect.objectContaining({ triggerId: "trg_1", cron: "0 9 * * *" }),
    })
    await bridge.unregisterTrigger("wf_1", "trg_1")
    expect(call).toHaveBeenLastCalledWith("workflow_unregister_trigger", {
      workflowId: "wf_1",
      triggerId: "trg_1",
    })
    await bridge.ackRunCompleted("run_1")
    expect(call).toHaveBeenLastCalledWith("workflow_ack_completed", { runId: "run_1" })
  })

  it("rejects required calls with a typed command error on the native plane", async () => {
    const cause = new Error("host unavailable")
    const bridge = await loadHeadlessBridge(jest.fn().mockRejectedValue(cause))
    const calls = [
      [
        "workflow_register_trigger",
        () =>
          bridge.registerTrigger({
            workflowId: "wf",
            triggerId: "t",
            kind: "trigger.cron",
            cron: "@daily",
            enabled: true,
          }),
      ],
      [
        "workflow_persist_run_state",
        () => bridge.persistRunState({ runId: "r", workflowId: "wf", status: "running" }),
      ],
      ["workflow_unregister_trigger", () => bridge.unregisterTrigger("wf", "t")],
      [
        "workflow_waitpoint_create",
        () => bridge.createNativeWorkflowWaitpoint({ id: "w" } as never),
      ],
      ["workflow_waitpoint_get", () => bridge.getNativeWorkflowWaitpoint("w")],
      ["workflow_waitpoint_list_pending", () => bridge.listNativePendingWorkflowWaitpoints()],
      [
        "workflow_waitpoint_decide",
        () =>
          bridge.decideNativeWorkflowWaitpoint("w", {
            outcome: "approved",
            resolvedAt: 1,
            respondedBy: "test",
          }),
      ],
      [
        "workflow_wait_event_persist",
        () => bridge.persistNativeWorkflowWaitEvent({ id: "e" } as never),
      ],
      ["workflow_webhook_respond", () => bridge.respondToWebhook("c", { status: 200, body: "ok" })],
    ] as const
    for (const [command, invoke] of calls) {
      await expect(invoke()).rejects.toBeInstanceOf(bridge.WorkflowNativeCallError)
      await expect(invoke()).rejects.toMatchObject({ command, cause })
    }
  })

  it("still publishes authoritative run transitions when the mirror write fails", async () => {
    const bridge = await loadHeadlessBridge(jest.fn().mockRejectedValue(new Error("disk full")))
    const { notifyCompanionsOfRunState } = await import("./companion-run-events")
    const state = { runId: "r", workflowId: "wf", status: "running" as const }
    await expect(bridge.persistRunState(state)).rejects.toBeInstanceOf(
      bridge.WorkflowNativeCallError
    )
    expect(notifyCompanionsOfRunState).toHaveBeenCalledWith(state)
  })

  it("tolerates bounded acknowledgements and housekeeping failures", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    try {
      const bridge = await loadHeadlessBridge(jest.fn().mockRejectedValue(new Error("unavailable")))
      const ended = { state: "ended", runId: "r" } as const
      await expect(bridge.ackFileWatch("wf", "t", ended)).resolves.toBeUndefined()
      await expect(bridge.ackRunCompleted("r")).resolves.toBeUndefined()
      await expect(bridge.pruneNativeWorkflowWaitEvents(1)).resolves.toBeNull()
    } finally {
      warn.mockRestore()
    }
  })

  it("reads the in-flight rows back from the host's mirror", async () => {
    const rows = [{ runId: "run_1", workflowId: "wf_1", snapshot: {}, startedAt: 1 }]
    const call = jest.fn(async () => rows)
    const bridge = await loadHeadlessBridge(call)
    await expect(bridge.reloadInFlightRuns()).resolves.toEqual(rows)
    expect(call).toHaveBeenCalledWith("workflow_reload_in_flight_runs", undefined)
    await expect(bridge.getWebhookUrl("wf_1", "trg_1")).resolves.toEqual(rows)
  })

  it("degrades to null and reports a failing host once per command", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    const call = jest.fn(async () => {
      throw new Error("unknown command")
    })
    const bridge = await loadHeadlessBridge(call)
    await expect(bridge.getWebhookUrl("wf", "trg")).resolves.toBeNull()
    await expect(bridge.getWebhookUrl("wf", "trg")).resolves.toBeNull()
    await expect(bridge.reloadInFlightRuns()).rejects.toMatchObject({
      command: "workflow_reload_in_flight_runs",
    })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain("workflow_get_webhook_url")
    warn.mockRestore()
  })
})

describe("tauri-bridge native calls (Tauri desktop and companions)", () => {
  afterEach(() => {
    jest.resetModules()
    jest.dontMock("@/lib/tauri")
    jest.dontMock("./companion-run-events")
    delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
  })

  it("wraps persist and register under `input` on the desktop too", async () => {
    jest.resetModules()
    ;(window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {}
    const call = jest.fn(async () => null)
    jest.doMock("@/lib/tauri", () => ({ transport: { call } }))
    jest.doMock("./companion-run-events", () => ({
      notifyCompanionsOfRunState: jest.fn(async () => undefined),
    }))
    const bridge = await import("./tauri-bridge")
    await bridge.persistRunState({ runId: "run_1", workflowId: "wf_1", status: "succeeded" })
    expect(call).toHaveBeenCalledWith("workflow_persist_run_state", {
      input: { runId: "run_1", workflowId: "wf_1", status: "succeeded" },
    })
  })

  it("answers a file watch and hears its status on the desktop", async () => {
    jest.resetModules()
    ;(window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {}
    const call = jest.fn(async () => null)
    const unlisten = jest.fn()
    const listen = jest.fn(
      async (_channel: string, _handler: (event: { payload: unknown }) => void) => unlisten
    )
    jest.doMock("@/lib/tauri", () => ({ transport: { call } }))
    jest.doMock("@tauri-apps/api/event", () => ({ listen }))
    try {
      const bridge = await import("./tauri-bridge")
      await bridge.ackFileWatch("wf", "t", { state: "admitted", occurrenceKey: "o", runId: "r" })
      expect(call).toHaveBeenCalledWith("workflow_file_watch_ack", {
        input: {
          workflowId: "wf",
          triggerId: "t",
          state: "admitted",
          occurrenceKey: "o",
          runId: "r",
        },
      })
      const onStatus = jest.fn()
      const stop = await bridge.listenFileWatchStatus(onStatus)
      const [channel, deliver] = listen.mock.calls[0]
      expect(channel).toBe("workflow:file-watch-status")
      const status = { workflowId: "wf", triggerId: "t", root: "/r" }
      deliver({ payload: status })
      expect(onStatus).toHaveBeenCalledWith(status)
      stop()
      expect(unlisten).toHaveBeenCalledTimes(1)
    } finally {
      jest.dontMock("@tauri-apps/api/event")
    }
  })

  it("never puts a mirror write on the wire from a shell with no workflow state", async () => {
    jest.resetModules()
    const call = jest.fn(async () => null)
    jest.doMock("@/lib/tauri", () => ({ transport: { call } }))
    jest.doMock("./companion-run-events", () => ({
      notifyCompanionsOfRunState: jest.fn(async () => undefined),
    }))
    const bridge = await import("./tauri-bridge")
    await bridge.persistRunState({ runId: "run_1", workflowId: "wf_1", status: "running" })
    await expect(bridge.reloadInFlightRuns()).resolves.toEqual([])
    expect(call).not.toHaveBeenCalled()
  })
})
