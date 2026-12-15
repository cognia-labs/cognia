import connectors from "./module"

describe("the connectors manifest", () => {
  it("declares a stable module whose real-world smoke is still owed", () => {
    expect(connectors).toMatchObject({ id: "connectors", kind: "module", stage: "stable" })
    expect(connectors.acceptance).toEqual({ realSmoke: "pending" })
  })

  it("asks for OCR, speech and the room hand-off through ports, and provides its own", async () => {
    expect(connectors.requires).toEqual(["ocr", "speech", "room-squad-handoff?", "bot-dispatch?"])
    expect(connectors.provides?.map((provision) => provision.port)).toEqual([
      "conversation-channel",
      "identity-principal-links",
      "inbound-jobs",
      "personal-delivery",
    ])
    const { port } = (await connectors.provides![0]!.load()) as {
      port: { claimsBinding: unknown }
    }
    expect(typeof port.claimsBinding).toBe("function")
  })

  it("contributes its prompts and its IM workflow nodes lazily", async () => {
    const { prompts } = await connectors.prompts!()
    expect(prompts.length).toBeGreaterThan(0)
    const { workflowNodeKinds } = await connectors.workflowNodes!.load()
    expect(workflowNodeKinds).toContain("action.connector.send")
  })

  it("owns the conversation-override pull through its sync handlers", async () => {
    expect(connectors.syncHandlers?.tables).toEqual(["conversationOverrides"])
    const { syncHandlers } = await connectors.syncHandlers!.load()
    expect(Object.keys(syncHandlers).sort()).toEqual(["conversationOverrides"])
  })

  it("builds ctx.connectors and answers the connectors bridge through its plugin API", async () => {
    expect(connectors.pluginApi).toMatchObject({
      namespaces: ["connectors"],
      bridges: ["connectors"],
    })
    const { pluginApi } = await connectors.pluginApi!.load()
    expect(typeof pluginApi.namespaces?.connectors).toBe("function")
    expect(typeof pluginApi.bridges?.connectors?.register).toBe("function")
  })

  it("owns the inbound job store and provides it to recovery and the testing API", async () => {
    expect(connectors.hostWriteCommands?.commands).toEqual(
      expect.arrayContaining([
        "connector_inbound_recovery_get",
        "connector_inbound_recovery_resolve",
      ])
    )
    expect(connectors.owns).toContain("lib/db/connector-inbound-jobs.ts")
    expect(connectors.api).toContain("lib/db/connector-inbound-jobs.ts")
    const inboundJobs = connectors.provides!.find((provision) => provision.port === "inbound-jobs")
    const { port } = (await inboundJobs!.load()) as {
      port: { findJobForRun: unknown; continueJob: unknown; seedRunningJob: unknown }
    }
    expect(typeof port.findJobForRun).toBe("function")
    expect(typeof port.continueJob).toBe("function")
    expect(typeof port.seedRunningJob).toBe("function")
  })

  it("provides the connector personal-delivery boundary the kernel asks (ADR-0243)", async () => {
    const personal = connectors.provides!.find(
      (provision) => provision.port === "personal-delivery"
    )
    const { port } = (await personal!.load()) as {
      port: Record<
        "resolveAudience" | "checkSink" | "offerToolDisclosure" | "offerAuthorization",
        unknown
      >
    }
    for (const method of [
      "resolveAudience",
      "checkSink",
      "offerToolDisclosure",
      "offerAuthorization",
    ] as const)
      expect(typeof port[method]).toBe("function")
  })
})
