import catalog from "../../../../contract/catalog.json"
import {
  clearPluginApiAuditEvents,
  evaluatePluginApiCall,
  getRecentPluginApiAuditEvents,
  getPluginApiMethodContract,
  listPluginApiMethodContracts,
  recordPluginApiAudit,
  subscribePluginApiAudit,
} from "./interface-catalog"

describe("plugin interface catalog", () => {
  beforeEach(() => clearPluginApiAuditEvents())

  it("indexes the canonical ctx method surface", () => {
    // Compared by id: a removed method and an added one must not cancel out.
    expect(
      listPluginApiMethodContracts()
        .map((method) => method.id)
        .sort()
    ).toEqual(
      catalog.apiNamespaces.flatMap(({ methods }) => methods.map((method) => method.id)).sort()
    )
    for (const method of ["register", "run", "request", "status", "reset"]) {
      expect(getPluginApiMethodContract(`sync.${method}`)).toMatchObject({
        requiredPermissions: ["sync:run"],
        consentTier: "policy",
        namespace: {
          enforcement: "active",
          runtimes: ["frontend", "hybrid"],
          platforms: ["desktop", "web", "mobile", "headless"],
          lifecycle: "plugin",
        },
      })
    }
    expect(getPluginApiMethodContract("sync.register")).toMatchObject({
      resourceEffect: { kind: "returned-handle", disposeMethod: "dispose" },
    })
    expect(getPluginApiMethodContract("sync.run")).toMatchObject({ cancellable: true })
    // ADR-0264 §7: a delivery's runs, roots, decisions and changesets.
    expect(getPluginApiMethodContract("issues.startRun")).toMatchObject({
      requiredPermissions: ["issue:write", "agent:dispatch"],
      idempotent: true,
      resourceEffect: { kind: "host-owned" },
    })
    expect(getPluginApiMethodContract("executionRoots.acquireWorkspace")).toMatchObject({
      requiredPermissions: ["agent:control"],
      resourceEffect: { kind: "host-owned" },
      namespace: { runtimes: ["frontend", "hybrid"], platforms: ["desktop", "web", "mobile"] },
    })
    expect(getPluginApiMethodContract("deliveryDecisions.request")).toMatchObject({
      requiredPermissions: ["agent:control"],
    })
    expect(getPluginApiMethodContract("changesets.merge")).toMatchObject({
      requiredPermissions: ["git:write", "integrations:execute", "agent:control"],
      risk: "high",
    })
    expect(getPluginApiMethodContract("changesets.review")).toMatchObject({ cancellable: true })
    expect(getPluginApiMethodContract("changesets.verifyPullRequest")).toMatchObject({
      requiredPermissions: ["git:read", "integrations:execute", "agent:control"],
      idempotent: true,
    })
    expect(getPluginApiMethodContract("sourceControl.registerProvider")).toMatchObject({
      requiredPermissions: ["scm:provide"],
      resourceEffect: { kind: "returned-handle", disposeMethod: "unregister" },
      namespace: { runtimes: ["frontend", "hybrid"], platforms: ["desktop", "web", "mobile"] },
    })
    expect(getPluginApiMethodContract("backup.registerDestination")).toMatchObject({
      requiredPermissions: ["backup:destination"],
      consentTier: "policy",
      risk: "medium",
      runtimes: ["frontend", "hybrid"],
      resourceEffect: { kind: "returned-handle", disposeMethod: "unregister" },
    })
    expect(getPluginApiMethodContract("docsProviders.register")).toMatchObject({
      requiredPermissions: ["docs:provide"],
      namespace: { enforcement: "active", runtimes: ["frontend", "hybrid"] },
      resourceEffect: { kind: "returned-handle", disposeMethod: "unregister" },
    })
    for (const method of ["get", "list", "requestGrant", "onDidChange"]) {
      expect(getPluginApiMethodContract(`auth.connections.${method}`)).toMatchObject({
        requiredPermissions: ["auth:consume"],
        namespace: { enforcement: "active", transport: "direct" },
      })
    }
    expect(getPluginApiMethodContract("files.save")).toMatchObject({
      requiredPermissions: ["filesystem:write"],
      namespace: { enforcement: "active", platforms: ["desktop", "web", "mobile"] },
    })
    expect(getPluginApiMethodContract("skills.invokeBuiltIn")).toMatchObject({
      requiredPermissions: ["builtin-skills:invoke"],
      cancellable: true,
      idempotent: false,
    })
    expect(getPluginApiMethodContract("plans.run")).toMatchObject({
      requiredPermissions: ["plan:write"],
      namespace: { enforcement: "active" },
    })
    for (const method of [
      "listKnowledgeDocuments",
      "readKnowledgeOutline",
      "readKnowledgeRange",
      "locateKnowledgeDocument",
    ]) {
      expect(getPluginApiMethodContract(`project.${method}`)).toMatchObject({
        requiredPermissions: ["project:read"],
        namespace: { runtimes: ["frontend", "hybrid"], transport: "direct" },
      })
    }
    // ADR-0216: external-agent configurations — reads gated by read, every
    // write by the dangerous manage permission, the feed a scope-owned disposer.
    expect(getPluginApiMethodContract("externalAgents.list")).toMatchObject({
      requiredPermissions: ["agent:external:read"],
      namespace: { runtimes: ["frontend", "hybrid", "python"] },
    })
    expect(getPluginApiMethodContract("externalAgents.onChange")).toMatchObject({
      requiredPermissions: ["agent:external:read"],
      resourceEffect: { kind: "returned-disposer" },
    })
    expect(getPluginApiMethodContract("externalAgents.update")).toMatchObject({
      requiredPermissions: ["agent:external:manage"],
      risk: "high",
    })
    // These return void; the host releases what they registered on disable.
    expect(getPluginApiMethodContract("agent.registerExternalAgentPreset")).toMatchObject({
      resourceEffect: { kind: "host-owned" },
    })
    expect(getPluginApiMethodContract("agent.registerExternalAgentAdapter")).toMatchObject({
      resourceEffect: { kind: "host-owned" },
    })
    // The scheduler surfaces: plugin-owned tasks are capability-gated, the
    // user's schedule is permission-gated and reachable from python.
    expect(getPluginApiMethodContract("scheduler.onExecution")).toMatchObject({
      resourceEffect: { kind: "returned-disposer" },
    })
    expect(getPluginApiMethodContract("scheduler.runTaskNow")).toMatchObject({ risk: "medium" })
    expect(getPluginApiMethodContract("userScheduler.cancelExecution")).toMatchObject({
      requiredPermissions: ["agent:control", "database:write"],
      namespace: { runtimes: ["frontend", "hybrid", "python"] },
    })
    expect(getPluginApiMethodContract("userScheduler.getUpcoming")).toMatchObject({
      requiredPermissions: ["database:read"],
    })
    // ADR-0225 §6: capability-gated, no permission; the scope owns the disposers.
    expect(getPluginApiMethodContract("glance.register")).toMatchObject({
      requiredPermissions: [],
      resourceEffect: { kind: "returned-disposer" },
      namespace: { authorPath: "ctx.glance", runtimes: ["frontend", "hybrid", "python"] },
    })
    expect(getPluginApiMethodContract("glance.onVisibilityChange")).toMatchObject({
      resourceEffect: { kind: "returned-disposer" },
    })
    expect(getPluginApiMethodContract("glance.update")).toMatchObject({
      resourceEffect: { kind: "none" },
    })
    // The one opener for a `location: "panel"` view container; guarded, not free.
    expect(getPluginApiMethodContract("ui.openViewContainer")).toMatchObject({
      requiredPermissions: ["extension:ui"],
      namespace: { authorPath: "ctx.ui" },
    })
    expect(
      [
        "bots.getInstallation",
        "bots.enqueue",
        "bots.cancelResource",
        "bots.recordMonitor",
        "workspace.snapshot",
        "workspace.publish",
      ].every((method) => getPluginApiMethodContract(method))
    ).toBe(true)
    // Readable while no run is open, so an idle Bot's view learns of lost access.
    expect(getPluginApiMethodContract("bots.listInstallations")).toMatchObject({
      requiredPermissions: ["agent:control"],
      idempotent: true,
    })
    expect(getPluginApiMethodContract("bots.onInstallationsChange")).toMatchObject({
      requiredPermissions: ["agent:control"],
      takesCallback: true,
      resourceEffect: { kind: "returned-disposer" },
    })
    expect(getPluginApiMethodContract("session.listSessions")).toMatchObject({
      name: "listSessions",
      namespace: { authorPath: "ctx.session" },
    })
    expect(getPluginApiMethodContract("auth.registerProvider")).toMatchObject({
      requiredPermissions: ["auth:provide"],
      namespace: { dataClassification: "secret" },
    })
    expect(getPluginApiMethodContract("templates.instantiate")).toMatchObject({
      consentTier: "confirm",
      requiredPermissions: ["templates:instantiate"],
    })
    expect(getPluginApiMethodContract("media.video.export")).toMatchObject({
      requiredPermissions: ["media:video:export"],
    })
    // `ctx.logs` splits its own surface: operational log reads and span reads
    // are separate grants, because spans can carry model input/output.
    expect(getPluginApiMethodContract("logs.query")).toMatchObject({
      requiredPermissions: ["logs:read"],
      namespace: { authorPath: "ctx.logs", dataClassification: "sensitive" },
    })
    expect(getPluginApiMethodContract("logs.traces.timeline")).toMatchObject({
      name: "traces.timeline",
      requiredPermissions: ["trace:read"],
    })
  })

  it("supports managed shell processes on headless hosts without advertising desktop UI actions", () => {
    const evaluate = (methodId: string) =>
      evaluatePluginApiCall({
        methodId,
        runtime: "frontend",
        platform: "headless",
        hasPermission: () => true,
      })
    expect(evaluate("shell.spawn")).toMatchObject({ allowed: true })
    expect(evaluate("shell.execute")).toMatchObject({ allowed: true })
    expect(evaluate("shell.open")).toMatchObject({ allowed: false, reason: "platform" })
    expect(evaluate("shell.showInFolder")).toMatchObject({ allowed: false, reason: "platform" })
  })

  it("allows core non-UI plugin namespaces on headless CLI hosts while still denying UI/desktop-only APIs", () => {
    const evaluate = (methodId: string) =>
      evaluatePluginApiCall({
        methodId,
        runtime: "frontend",
        platform: "headless",
        hasPermission: () => true,
      })
    for (const methodId of [
      "logger.info",
      "i18n.t",
      "prompts.register",
      "sandbox.execute",
      "resources.listSkills",
      "storage.get",
      "artifact.createArtifact",
      "chat.use",
    ]) {
      expect(evaluate(methodId)).toMatchObject({ allowed: true })
    }
    for (const methodId of [
      "recorder.getAvailability",
      "files.save",
      "ui.openViewContainer",
      "clipboard.readText",
      "uri.registerHandler",
      "chat.appendToComposer",
      "export.download",
      "artifact.openArtifact",
      "auth.createPkceFlow",
      "auth.connections.requestGrant",
      "permissions.requestPermission",
    ]) {
      expect(evaluate(methodId)).toMatchObject({ allowed: false, reason: "platform" })
    }
  })

  it("allows Python IPC calls but enforces JS-only method overrides", () => {
    const evaluate = (methodId: string) =>
      evaluatePluginApiCall({
        methodId,
        runtime: "python",
        platform: "desktop",
        hasPermission: () => true,
      })
    expect(evaluate("events.ipc.call")).toMatchObject({ allowed: true })
    expect(evaluate("events.ipc.describeExposedMethods")).toMatchObject({ allowed: true })
    expect(evaluate("events.ipc.expose")).toMatchObject({ allowed: false, reason: "runtime" })
    expect(evaluate("events.bus.on")).toMatchObject({ allowed: false, reason: "runtime" })
    expect(evaluate("libraries.importModule")).toMatchObject({ allowed: false, reason: "runtime" })
  })

  it("fails closed for unmapped calls and reports missing permissions", () => {
    expect(
      evaluatePluginApiCall({
        methodId: "missing.call",
        runtime: "frontend",
        platform: "desktop",
        hasPermission: () => true,
      })
    ).toMatchObject({ allowed: false, mode: "active", reason: "unmapped" })
    expect(
      evaluatePluginApiCall({
        methodId: "session.listSessions",
        runtime: "frontend",
        platform: "desktop",
        hasPermission: () => false,
      })
    ).toMatchObject({
      allowed: false,
      mode: "active",
      reason: "permission",
      missingPermissions: ["session:read"],
    })
  })

  it("audits metadata without accepting payload content", () => {
    const listener = jest.fn()
    const unsubscribe = subscribePluginApiAudit(listener)
    recordPluginApiAudit({
      pluginId: "example",
      methodId: "session.listSessions",
      runtime: "frontend",
      outcome: "allowed",
      durationMs: 2,
      dataClassification: "sensitive",
    })
    unsubscribe()
    expect(listener).toHaveBeenCalledWith(
      expect.not.objectContaining({ args: expect.anything(), data: expect.anything() })
    )
  })

  it("stamps the finish time when the caller omits it and keeps one it was given", () => {
    const listener = jest.fn()
    const unsubscribe = subscribePluginApiAudit(listener)
    const base = {
      pluginId: "example",
      methodId: "session.listSessions",
      runtime: "frontend" as const,
      outcome: "allowed" as const,
      durationMs: 2,
      dataClassification: "sensitive" as const,
    }
    const before = Date.now()
    recordPluginApiAudit(base)
    recordPluginApiAudit({ ...base, timestamp: 42 })
    unsubscribe()
    expect(listener.mock.calls[0][0].timestamp).toBeGreaterThanOrEqual(before)
    expect(listener.mock.calls[1][0].timestamp).toBe(42)
  })

  it("isolates API behavior from failing audit subscribers", () => {
    const healthyListener = jest.fn()
    const unsubscribeFailing = subscribePluginApiAudit(() => {
      throw new Error("telemetry unavailable")
    })
    const unsubscribeHealthy = subscribePluginApiAudit(healthyListener)
    const event = {
      pluginId: "example",
      methodId: "session.listSessions",
      runtime: "frontend" as const,
      outcome: "allowed" as const,
      durationMs: 2,
      dataClassification: "sensitive" as const,
    }

    expect(() => recordPluginApiAudit(event)).not.toThrow()
    expect(healthyListener).toHaveBeenCalledWith({ ...event, timestamp: expect.any(Number) })
    unsubscribeFailing()
    unsubscribeHealthy()
  })

  it("retains a bounded metadata-only audit history without a mounted subscriber", () => {
    for (let index = 0; index < 501; index += 1) {
      recordPluginApiAudit({
        pluginId: "example",
        methodId: `session.listSessions.${index}`,
        runtime: "frontend",
        outcome: "allowed",
        durationMs: index,
        dataClassification: "sensitive",
      })
    }

    const events = getRecentPluginApiAuditEvents()
    expect(events).toHaveLength(500)
    expect(events.every((event) => typeof event.timestamp === "number")).toBe(true)
    expect(events[0].methodId).toBe("session.listSessions.1")
    expect(events.at(-1)).not.toEqual(
      expect.objectContaining({ args: expect.anything(), data: expect.anything() })
    )
  })
})
