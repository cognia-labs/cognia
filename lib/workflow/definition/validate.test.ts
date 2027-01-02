import {
  collectGraphIntegrityIssues,
  collectUnauthorizedCycleNodes,
  validateGraphIntegrity,
  validateWorkflow,
  visualWorkflowSchema,
} from "./validate"
import {
  DEFAULT_MAX_CONCURRENCY,
  type VisualWorkflow,
} from "@cognia/plugin-contract/types/workflow/visual"

function baseWorkflow(overrides: Partial<VisualWorkflow> = {}): VisualWorkflow {
  return {
    id: "wf_x",
    schemaVersion: 2,
    name: "Test",
    createdAt: 0,
    updatedAt: 0,
    nodes: [
      {
        id: "n1",
        type: "trigger.manual",
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: "Run", params: {} },
      },
      {
        id: "n2",
        type: "ai.prompt",
        typeVersion: 2,
        position: { x: 200, y: 0 },
        data: { label: "Prompt", params: {} },
      },
    ],
    edges: [{ id: "e1", source: "n1", target: "n2" }],
    settings: {
      errorPolicy: "stop",
      timeoutMs: 60_000,
      concurrency: 1,
      retryDefaults: { attempts: 3, backoff: "exponential", baseMs: 1000 },
    },
    ...overrides,
  }
}

describe("visualWorkflowSchema", () => {
  it("accepts a well-formed workflow", () => {
    const result = visualWorkflowSchema.safeParse(baseWorkflow())
    expect(result.success).toBe(true)
  })

  it("preserves workflow-level placement and defaults legacy workflows to colocate", () => {
    const legacy = visualWorkflowSchema.safeParse(baseWorkflow())
    expect(legacy.success).toBe(true)
    if (legacy.success) expect(legacy.data.settings.runOn).toEqual({ mode: "colocate" })

    const pinned = baseWorkflow()
    pinned.settings.runOn = { mode: "pinned", ref: "host-cloud-primary" }
    const parsed = visualWorkflowSchema.safeParse(pinned)
    expect(parsed.success).toBe(true)
    if (parsed.success) {
      expect(parsed.data.settings.runOn).toEqual({
        mode: "pinned",
        ref: "host-cloud-primary",
      })
    }

    const malformed = baseWorkflow()
    malformed.settings.runOn = { mode: "pinned", ref: "" }
    expect(visualWorkflowSchema.safeParse(malformed).success).toBe(false)
  })

  it("accepts a plugin kind in the case its author wrote", () => {
    for (const kind of [
      "cognia-clipboard-tools.action.readText",
      "acme.desk_v2.action.issue_create",
      "trigger.acme.newTicket",
      "acme.fetchPage",
    ]) {
      const wf = baseWorkflow()
      wf.nodes[1].type = kind as never
      expect(visualWorkflowSchema.safeParse(wf).success).toBe(true)
    }
    for (const kind of ["fetchPage", "acme.", "acme..fetch", "Acme.fetch", "acme.fetch page"]) {
      const wf = baseWorkflow()
      wf.nodes[1].type = kind as never
      expect(visualWorkflowSchema.safeParse(wf).success).toBe(false)
    }
  })

  it("rejects an empty name", () => {
    const result = visualWorkflowSchema.safeParse(baseWorkflow({ name: "" }))
    expect(result.success).toBe(false)
  })

  it("preserves per-node errorHandling through safeParse (zod strips unknown keys)", () => {
    const wf = baseWorkflow()
    wf.nodes[1].data.errorHandling = {
      retry: { maxRetries: 3, retryIntervalMs: 250, backoff: "fixed" },
      onError: "defaultValue",
      defaultValue: { completion: "fallback" },
    }
    const result = visualWorkflowSchema.safeParse(wf)
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.nodes[1].data.errorHandling).toEqual(wf.nodes[1].data.errorHandling)
    }
  })

  it("preserves every serializable workflow, node, and edge metadata field", () => {
    const wf = baseWorkflow({
      complexity: "advanced",
      folderId: "folder-a",
      interface: {
        inputSchema: { type: "object", properties: { query: { type: "string" } } },
        outputSchema: { type: "object" },
      },
      published: { at: 123, toolName: "advanced_flow" },
    })
    wf.nodes[1].data = {
      ...wf.nodes[1].data,
      authoredBy: "ai",
      pluginMetadata: { stable: true },
    }
    wf.edges[0].data = { kind: "conditional", comment: "Keep this note" }

    const result = visualWorkflowSchema.safeParse(wf)
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.complexity).toBe("advanced")
      expect(result.data.folderId).toBe("folder-a")
      expect(result.data.interface).toEqual(wf.interface)
      expect(result.data.published).toEqual(wf.published)
      expect(result.data.nodes[1].data.authoredBy).toBe("ai")
      expect(result.data.nodes[1].data.pluginMetadata).toEqual({ stable: true })
      expect(result.data.edges[0].data?.comment).toBe("Keep this note")
    }
  })

  it("rejects malformed errorHandling (negative retries / unknown onError)", () => {
    const wf = baseWorkflow()
    wf.nodes[1].data.errorHandling = {
      retry: { maxRetries: -1, retryIntervalMs: 0, backoff: "fixed" },
    } as unknown as VisualWorkflow["nodes"][number]["data"]["errorHandling"]
    expect(visualWorkflowSchema.safeParse(wf).success).toBe(false)

    const wf2 = baseWorkflow()
    wf2.nodes[1].data.errorHandling = {
      onError: "explode",
    } as unknown as VisualWorkflow["nodes"][number]["data"]["errorHandling"]
    expect(visualWorkflowSchema.safeParse(wf2).success).toBe(false)
  })

  it("accepts error-kind edges", () => {
    const wf = baseWorkflow()
    wf.edges = [
      { id: "e1", source: "n2", sourceHandle: "error", target: "n1", data: { kind: "error" } },
    ]
    expect(visualWorkflowSchema.safeParse(wf).success).toBe(true)
  })

  it("accepts schemaVersion 2 and nodes carrying a parentId", () => {
    const wf = baseWorkflow({ schemaVersion: 2 })
    wf.nodes[1] = { ...wf.nodes[1], parentId: "n1" }
    const result = visualWorkflowSchema.safeParse(wf)
    expect(result.success).toBe(true)
  })

  it("rejects an unknown schemaVersion", () => {
    const wf = baseWorkflow({ schemaVersion: 3 as unknown as VisualWorkflow["schemaVersion"] })
    const result = visualWorkflowSchema.safeParse(wf)
    expect(result.success).toBe(false)
  })

  describe("loop-body integrity (schemaVersion 2)", () => {
    function withLoop(extra: Partial<VisualWorkflow> = {}): VisualWorkflow {
      const wf = baseWorkflow({ schemaVersion: 2 })
      wf.nodes = [
        wf.nodes[0], // n1 trigger
        {
          id: "loop",
          type: "flow.loop",
          typeVersion: 2,
          position: { x: 100, y: 0 },
          data: { label: "Loop", params: { mode: "forEach", source: "{{ $trigger.payload.x }}" } },
        },
        {
          id: "child",
          type: "flow.set",
          typeVersion: 1,
          parentId: "loop",
          position: { x: 10, y: 10 },
          data: { label: "Body", params: { variable: "v", value: "1" } },
        },
      ]
      wf.edges = [{ id: "e1", source: "n1", target: "loop" }]
      return { ...wf, ...extra }
    }

    it("accepts a well-formed loop container with a body child", () => {
      const r = validateWorkflow(withLoop())
      expect(r.ok).toBe(true)
    })

    it("rejects a parentId referencing a missing node", () => {
      const wf = withLoop()
      wf.nodes[2] = { ...wf.nodes[2], parentId: "ghost" }
      const r = validateWorkflow(wf)
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.errors.join(" ")).toMatch(/parentId/i)
    })

    it("rejects a parentId pointing at a non-container node", () => {
      const wf = withLoop()
      wf.nodes[2] = { ...wf.nodes[2], parentId: "n1" }
      const r = validateWorkflow(wf)
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.errors.join(" ")).toMatch(/container/i)
    })

    it("rejects flow.break / flow.continue outside a loop body", () => {
      const wf = withLoop()
      wf.nodes.push({
        id: "stray",
        type: "flow.break",
        typeVersion: 1,
        position: { x: 300, y: 0 },
        data: { label: "Break", params: {} },
      })
      const r = validateWorkflow(wf)
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.errors.join(" ")).toMatch(/loop body/i)
    })

    it("accepts flow.break inside a loop body", () => {
      const wf = withLoop()
      wf.nodes.push({
        id: "brk",
        type: "flow.break",
        typeVersion: 1,
        parentId: "loop",
        position: { x: 20, y: 20 },
        data: { label: "Break", params: {} },
      })
      const r = validateWorkflow(wf)
      expect(r.ok).toBe(true)
    })

    it("accepts flow.break in a visual group inside a loop body", () => {
      const wf = withLoop()
      const at = { position: { x: 20, y: 20 } }
      wf.nodes.push(
        {
          id: "frame",
          type: "annotation.group",
          typeVersion: 2,
          parentId: "loop",
          ...at,
          data: { label: "Frame", params: {} },
        },
        {
          id: "brk",
          type: "flow.break",
          typeVersion: 1,
          parentId: "frame",
          ...at,
          data: { label: "Break", params: {} },
        }
      )
      expect(validateWorkflow(wf).ok).toBe(true)
    })

    it("rejects edges that cross the container boundary", () => {
      const wf = withLoop()
      wf.edges.push({ id: "e2", source: "n1", target: "child" })
      const r = validateWorkflow(wf)
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.errors.join(" ")).toMatch(/container boundary/i)
    })

    it("rejects a self-parented container", () => {
      const wf = withLoop()
      wf.nodes[1] = { ...wf.nodes[1], parentId: "loop" }
      const r = validateWorkflow(wf)
      expect(r.ok).toBe(false)
    })
  })

  it("accepts a plugin-namespaced node kind", () => {
    const wf = baseWorkflow()
    wf.nodes[1] = {
      ...wf.nodes[1],
      // Plugin namespace passes the regex; the registry decides if it actually
      // resolves at run time.
      type: "myplugin.action.foo" as VisualWorkflow["nodes"][number]["type"],
    }
    const result = visualWorkflowSchema.safeParse(wf)
    expect(result.success).toBe(true)
  })

  it("rejects an unknown / mis-formed node kind", () => {
    const wf = baseWorkflow()
    wf.nodes[1] = {
      ...wf.nodes[1],
      type: "INVALID" as VisualWorkflow["nodes"][number]["type"],
    }
    const result = visualWorkflowSchema.safeParse(wf)
    expect(result.success).toBe(false)
  })

  it("backfills maxConcurrency to the shared default when absent", () => {
    // baseWorkflow's settings carry no maxConcurrency — the schema must
    // backfill DEFAULT_MAX_CONCURRENCY so the orchestrator, editor, and seed
    // all execute legacy blobs at the same width.
    const result = visualWorkflowSchema.safeParse(baseWorkflow())
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.settings.maxConcurrency).toBe(DEFAULT_MAX_CONCURRENCY)
    }
  })

  it("keeps an explicit maxConcurrency untouched", () => {
    const wf = baseWorkflow()
    wf.settings = { ...wf.settings, maxConcurrency: 1 }
    const result = visualWorkflowSchema.safeParse(wf)
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.settings.maxConcurrency).toBe(1)
    }
  })

  it("rejects negative timeoutMs and zero concurrency", () => {
    expect(
      visualWorkflowSchema.safeParse(
        baseWorkflow({
          settings: {
            errorPolicy: "stop",
            timeoutMs: -1,
            concurrency: 0,
            retryDefaults: { attempts: 1, backoff: "fixed", baseMs: 0 },
          },
        })
      ).success
    ).toBe(false)
  })

  it("retains the split required for promotion", () => {
    const wf = baseWorkflow()
    const parsed = visualWorkflowSchema.parse({
      ...wf,
      settings: { ...wf.settings, promotionGate: { evalSplit: "test" } },
    })
    expect(parsed.settings.promotionGate?.evalSplit).toBe("test")
  })

  it("keeps a positive maxCostUsd budget and rejects a zero or negative one", () => {
    const settings = baseWorkflow().settings
    const parsed = visualWorkflowSchema.safeParse(
      baseWorkflow({ settings: { ...settings, maxCostUsd: 2.5 } })
    )
    expect(parsed.success && parsed.data.settings.maxCostUsd).toBe(2.5)
    for (const maxCostUsd of [0, -1, Number.POSITIVE_INFINITY]) {
      expect(
        visualWorkflowSchema.safeParse(baseWorkflow({ settings: { ...settings, maxCostUsd } }))
          .success
      ).toBe(false)
    }
  })

  it("keeps a playbook derivation and the read-only flag", () => {
    const derivedFrom = {
      kind: "playbook" as const,
      skillId: "skill-review",
      contentHash: "abc",
      compilerVersion: 1,
      compiledAt: 5,
    }
    const parsed = visualWorkflowSchema.safeParse(baseWorkflow({ derivedFrom, readOnly: true }))
    expect(parsed.success).toBe(true)
    if (!parsed.success) return
    expect(parsed.data.derivedFrom).toEqual(derivedFrom)
    expect(parsed.data.readOnly).toBe(true)
    expect(
      visualWorkflowSchema.safeParse(
        baseWorkflow({ derivedFrom: { ...derivedFrom, compilerVersion: 0 } })
      ).success
    ).toBe(false)
  })
})

describe("validateGraphIntegrity", () => {
  it("flags duplicate node ids", () => {
    const wf = baseWorkflow()
    wf.nodes.push({ ...wf.nodes[0] })
    const r = validateGraphIntegrity(wf)
    expect(r.errors.some((e) => e.includes("Duplicate node id"))).toBe(true)
  })

  it("flags dangling edge endpoints", () => {
    const wf = baseWorkflow()
    wf.edges.push({ id: "e2", source: "n1", target: "n_missing" })
    const r = validateGraphIntegrity(wf)
    expect(r.errors.some((e) => e.includes("unknown node"))).toBe(true)
  })

  it("rejects edges that omit or invent a required routing handle", () => {
    const wf = baseWorkflow()
    wf.nodes[1] = {
      ...wf.nodes[1],
      type: "flow.branch",
      typeVersion: 2,
      data: { label: "Branch", params: { conditions: [] } },
    }
    wf.nodes.push({
      id: "n3",
      type: "ai.prompt",
      typeVersion: 2,
      position: { x: 400, y: 0 },
      data: { label: "Prompt", params: {} },
    })

    wf.edges = [
      { id: "e1", source: "n1", target: "n2" },
      { id: "e2", source: "n2", target: "n3" },
      { id: "e3", source: "n2", sourceHandle: "maybe", target: "n3" },
    ]

    const result = validateGraphIntegrity(wf)
    expect(result.errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Pick one of this node's output handles"),
        expect.stringContaining("Unknown output handle on the source node"),
      ])
    )
  })

  it("accepts all declared routing handles", () => {
    const wf = baseWorkflow()
    wf.nodes[1] = {
      ...wf.nodes[1],
      type: "flow.branch",
      typeVersion: 2,
      data: { label: "Branch", params: { conditions: [] } },
    }
    wf.nodes.push({
      id: "n3",
      type: "ai.prompt",
      typeVersion: 2,
      position: { x: 400, y: 0 },
      data: { label: "Prompt", params: {} },
    })
    wf.edges = [
      { id: "e1", source: "n1", target: "n2" },
      { id: "e2", source: "n2", sourceHandle: "true", target: "n3" },
      { id: "e3", source: "n2", sourceHandle: "false", target: "n3" },
    ]

    expect(validateGraphIntegrity(wf).errors).toEqual([])
  })

  it("warns when no trigger is present", () => {
    const wf = baseWorkflow()
    wf.nodes = wf.nodes.filter((n) => !n.type.startsWith("trigger."))
    const r = validateGraphIntegrity(wf)
    expect(r.warnings.some((w) => w.includes("no trigger"))).toBe(true)
  })

  it("warns when a connector-triggered external sink has no explicit PII policy", () => {
    const wf = baseWorkflow()
    wf.nodes[0].type = "trigger.connector.inbound"
    wf.nodes[1].type = "action.agent.turn"
    wf.nodes[1].data.params = { prompt: "{{ $trigger.payload.text }}" }

    const result = validateGraphIntegrity(wf)

    expect(result.warnings).toEqual([
      expect.stringContaining("must explicitly choose piiGate=block or piiGate=redact"),
    ])
    wf.nodes[1].data.params.piiGate = "redact"
    expect(validateGraphIntegrity(wf).warnings).toEqual([])
  })

  it.each(["action.openapi.read", "action.openapi.write"] as const)(
    "counts %s as a way out for personal data a message brought in",
    (kind) => {
      const wf = baseWorkflow()
      wf.nodes[0].type = "trigger.connector.inbound"
      wf.nodes[1].type = kind
      wf.nodes[1].data.params = { connectionId: "c", operationId: "o" }

      expect(validateGraphIntegrity(wf).warnings).toEqual([
        expect.stringContaining("must explicitly choose piiGate=block or piiGate=redact"),
      ])
    }
  )

  it("rejects a generic cycle", () => {
    const wf = baseWorkflow()
    // Form a cycle n1 → n2 → n1 (no loop/wait node on the path).
    wf.edges.push({ id: "e2", source: "n2", target: "n1" })
    const r = validateGraphIntegrity(wf)
    expect(r.errors.some((e) => e.includes("Cycle"))).toBe(true)
  })

  it("rejects a cycle even when a flow.loop node sits on it (back-edges never iterate)", () => {
    // The scheduler drops back-edges, so this graph used to validate and then
    // silently run each node ONCE. It must now fail with guidance pointing at
    // the loop CONTAINER instead.
    const wf = baseWorkflow()
    wf.nodes.push({
      id: "n_loop",
      type: "flow.loop",
      typeVersion: 1,
      position: { x: 400, y: 0 },
      data: { label: "Loop", params: {} },
    })
    wf.edges.push({ id: "e2", source: "n2", target: "n_loop" })
    wf.edges.push({ id: "e3", source: "n_loop", target: "n2" })
    const r = validateGraphIntegrity(wf)
    const cycleError = r.errors.find((e) => e.includes("Cycle"))
    expect(cycleError).toBeDefined()
    expect(cycleError).toMatch(/flow\.loop container/)
  })

  it("rejects a cycle through a flow.wait node (event mode is not a back-edge)", () => {
    const wf = baseWorkflow()
    wf.nodes.push({
      id: "n_wait",
      type: "flow.wait",
      typeVersion: 1,
      position: { x: 400, y: 0 },
      data: { label: "Wait", params: { mode: "duration", durationMs: 10 } },
    })
    wf.edges.push({ id: "e2", source: "n2", target: "n_wait" })
    wf.edges.push({ id: "e3", source: "n_wait", target: "n2" })
    const r = validateGraphIntegrity(wf)
    expect(r.errors.some((e) => e.includes("Cycle"))).toBe(true)
  })
})

describe("validateWorkflow", () => {
  it("returns ok and surfaces warnings on a valid graph with no trigger", () => {
    const wf = baseWorkflow()
    wf.nodes = wf.nodes.filter((n) => !n.type.startsWith("trigger."))
    wf.edges = []
    const r = validateWorkflow(wf)
    if (!r.ok) throw new Error(`Expected ok, got errors: ${r.errors.join(", ")}`)
    expect(r.warnings.length).toBeGreaterThan(0)
  })

  it("collates zod errors into readable strings", () => {
    const r = validateWorkflow({ ...baseWorkflow(), name: "" })
    expect(r.ok).toBe(false)
    if (r.ok) throw new Error("Expected error")
    expect(r.errors.some((e) => e.includes("name"))).toBe(true)
  })
})

describe("collectUnauthorizedCycleNodes", () => {
  it("returns empty for a DAG", () => {
    expect(collectUnauthorizedCycleNodes(baseWorkflow()).size).toBe(0)
  })

  it("returns the cycle nodes for an unauthorized cycle", () => {
    const wf = baseWorkflow()
    wf.edges = [
      { id: "e1", source: "n1", target: "n2" },
      { id: "e2", source: "n2", target: "n1" },
    ]
    const cycle = collectUnauthorizedCycleNodes(wf)
    expect(cycle.has("n1")).toBe(true)
    expect(cycle.has("n2")).toBe(true)
  })

  it("returns the cycle nodes even when a flow.loop sits on the cycle (no authorization)", () => {
    const wf = baseWorkflow()
    wf.nodes[1] = { ...wf.nodes[1], type: "flow.loop", typeVersion: 2 }
    wf.edges = [
      { id: "e1", source: "n1", target: "n2" },
      { id: "e2", source: "n2", target: "n1" },
    ]
    const cycle = collectUnauthorizedCycleNodes(wf)
    expect(cycle.has("n1")).toBe(true)
    expect(cycle.has("n2")).toBe(true)
  })

  it("does not flag a loop@2 container graph (body nesting is not a cycle)", () => {
    const wf = baseWorkflow({ schemaVersion: 2 })
    wf.nodes = [
      wf.nodes[0],
      {
        id: "loop",
        type: "flow.loop",
        typeVersion: 2,
        position: { x: 100, y: 0 },
        data: { label: "Loop", params: { mode: "forEach", source: "{{ $trigger.payload.x }}" } },
      },
      {
        id: "child",
        type: "flow.set",
        typeVersion: 1,
        parentId: "loop",
        position: { x: 10, y: 10 },
        data: { label: "Body", params: { variable: "v", value: "1" } },
      },
    ]
    wf.edges = [{ id: "e1", source: "n1", target: "loop" }]
    expect(collectUnauthorizedCycleNodes(wf).size).toBe(0)
    expect(validateWorkflow(wf).ok).toBe(true)
  })
})

describe("collectGraphIntegrityIssues", () => {
  it("reads each edge a fixed number of times, however many edges there are", () => {
    const readsPerEdge = (edgeCount: number) => {
      let reads = 0
      const [trigger, step] = baseWorkflow().nodes
      const nodes = Array.from({ length: edgeCount + 1 }, (_, i) => ({
        ...(i === 0 ? trigger : step),
        id: `n${i}`,
      }))
      const edges = Array.from({ length: edgeCount }, (_, i) => ({
        id: `e${i}`,
        get source() {
          reads += 1
          return `n${i}`
        },
        target: `n${i + 1}`,
      }))
      expect(collectGraphIntegrityIssues(baseWorkflow({ nodes, edges }))).toEqual([])
      return reads / edgeCount
    }
    expect(readsPerEdge(200)).toBe(readsPerEdge(20))
  })

  it("returns no issues for a well-formed workflow", () => {
    expect(collectGraphIntegrityIssues(baseWorkflow())).toEqual([])
  })

  it("flags a dangling edge target with the edge id and ref", () => {
    const wf = baseWorkflow()
    wf.edges = [{ id: "e9", source: "n1", target: "ghost" }]
    const issues = collectGraphIntegrityIssues(wf)
    const dangling = issues.find((i) => i.code === "danglingTarget")
    expect(dangling).toMatchObject({ edgeId: "e9", params: { ref: "ghost" } })
  })

  it("warns when there is no trigger", () => {
    const wf = baseWorkflow()
    wf.nodes[0] = { ...wf.nodes[0], type: "ai.prompt" }
    const issues = collectGraphIntegrityIssues(wf)
    expect(issues.some((i) => i.code === "missingTrigger" && i.severity === "warning")).toBe(true)
  })

  it("emits one clickable graphCycle issue per node on an unauthorized cycle", () => {
    const wf = baseWorkflow()
    wf.edges = [
      { id: "e1", source: "n1", target: "n2" },
      { id: "e2", source: "n2", target: "n1" },
    ]
    const cycleIssues = collectGraphIntegrityIssues(wf).filter((i) => i.code === "graphCycle")
    expect(cycleIssues).toHaveLength(2)
    expect(cycleIssues.every((i) => typeof i.nodeId === "string")).toBe(true)
    // validateGraphIntegrity re-collapses them into a single string line.
    expect(
      validateGraphIntegrity(wf).errors.filter((e) => e.includes("Cycle detected"))
    ).toHaveLength(1)
  })
})
