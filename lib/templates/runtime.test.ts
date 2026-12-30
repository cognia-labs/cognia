import { useSettingsStore } from "@/stores/settings/settings-store"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { DexieTemplateRepository } from "@/lib/db/template-platform"
import { updateAuthoredWorkflow } from "@/lib/workflow/remote/host-writes"
import {
  clearActiveRuntimeTargetContext,
  setActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
import { TemplateCatalog } from "./catalog"
import { TEMPLATE_PACKAGE_SCHEMA_VERSION } from "./package"
import {
  TEMPLATE_API_VERSION,
  type TemplateDefinitionEnvelope,
  type TemplateJson,
} from "./contracts"
import { InMemoryTemplateRepository, type StoredTemplatePackage } from "./repository"
import { __resetPortsForTesting, __setPortForTesting } from "@/lib/modules/ports"
import { createProductionTemplatePorts, createTemplateRuntime } from "./runtime"
import type { FullDomainTemplatePorts } from "./adapters"

jest.mock("@/lib/workflow/remote/write-authority", () => ({ workflowWriteAuthority: () => "host" }))

describe("workflow approval defaults", () => {
  const db = createDbTestFixture()
  const language = useSettingsStore.getState().language
  beforeAll(db.initialize)
  beforeEach(async () => {
    await db.restore()
    setActiveRuntimeTargetContext("acct_phone", "host-desktop")
  })
  afterEach(() => {
    clearActiveRuntimeTargetContext()
    useSettingsStore.setState({ language })
  })
  afterAll(db.dispose)

  const en = { title: "Review?", message: "Patch {{ $node['summary'].output }}" }
  const zh = { title: "确认变更？", message: "补丁 {{ $node['summary'].output }}" }
  const approvalDefaults = { en, "zh-CN": zh }
  const params = { ...en, approvalDefaults, timeoutMs: 10_000 }
  const node = {
    id: "review",
    type: "action.approval.request",
    typeVersion: 1,
    position: { x: 0, y: 0 },
    data: { label: "Review", params },
  }
  const template = { name: "Review", nodes: [node] }

  const settings = {
    errorPolicy: "stop",
    concurrency: 1,
    timeoutMs: 93_600_000,
    retryDefaults: { attempts: 3, backoff: "exponential", baseMs: 1000, maxMs: 30_000 },
    onFailure: { runCatchNodes: true, notify: false },
  }

  async function releasedWorkflow() {
    useSettingsStore.setState({ language: "zh-CN" })
    const { service, repository } = createTemplateRuntime({
      catalog: new TemplateCatalog(),
      repository: new DexieTemplateRepository(),
      ports: createProductionTemplatePorts(),
      resolveWorkspaceId: async () => "project",
    })
    let draft: TemplateDefinitionEnvelope = await service.createDraft({
      id: "workflow.review",
      domain: "workflow",
      metadata: { name: "Review" },
      payload: { ...template, settings },
      inputs: [],
      dependencies: [],
      capabilities: [],
      compatibility: { platforms: ["desktop"] },
    })
    const first = await service.publish(draft.id, {
      expectedRevision: draft.revision,
      confirmedBump: "minor",
    })
    const plan = await service.preflight({
      definitionId: first.id,
      version: first.version!,
      platform: "desktop",
      bindings: {},
    })
    await service.instantiate({ plan, confirmed: true })
    const [instance] = await repository.listInstances()
    const id = instance.resources[0].id
    async function upgrade(patch: Record<string, TemplateJson>) {
      const payload = { ...template, settings, ...patch }
      draft = await service.saveDraft({ ...draft, payload }, draft.revision)
      const next = await service.publish(draft.id, {
        expectedRevision: draft.revision,
        confirmedBump: "patch",
      })
      return service.planUpdate(instance.id, next.version!)
    }
    return { service, id, upgrade, repository, instance }
  }

  it("keeps risk gating in the saved workflow and queued Host update for a name-only release", async () => {
    const { service, id, upgrade } = await releasedWorkflow()
    const plan = await upgrade({ name: "Next" })
    expect(plan.diff.conflicts).toEqual([])
    await service.applyUpdate(plan, { confirmed: true })
    const row = await getDb().workflows.get(id)
    expect(row?.settings).toEqual({ ...settings, riskGating: true })
    expect(row?.nodes[0].data.params).toEqual({ ...zh, timeoutMs: 10_000 })
    expect(plan.diff.changes.map(({ path }) => path)).toEqual(["$/name"])
    const jobs = await getDb().mobileOutboundQueue.toArray()
    expect(jobs.find((job) => job.command === "workflow_update")).toMatchObject({
      channel: `workflow:${id}`,
      payload: { id, patch: { name: "Next", settings: row?.settings, nodes: row?.nodes } },
    })
  })

  it("keeps customized approval text through successive name-only releases and a locale switch", async () => {
    const { service, id, upgrade } = await releasedWorkflow()
    const row = (await getDb().workflows.get(id))!
    const nodes = row.nodes.map((entry) => ({
      ...entry,
      data: { ...entry.data, params: { ...entry.data.params, title: "Local", message: "" } },
    }))
    await updateAuthoredWorkflow(id, { nodes })
    for (const name of ["Next", "Later"]) {
      const plan = await upgrade({ name })
      expect(plan.diff.conflicts).toEqual([])
      useSettingsStore.setState({ language: "en" })
      await service.applyUpdate(plan, { confirmed: true })
      expect(await getDb().workflows.get(id)).toMatchObject({ name, nodes })
    }
  })

  it("asks only about a real title conflict and respects an explicit upstream opt-out", async () => {
    const { service, id, upgrade } = await releasedWorkflow()
    await updateAuthoredWorkflow(id, { name: "Local" })
    const plan = await upgrade({ name: "Next", settings: { ...settings, riskGating: false } })
    expect(plan.diff.conflicts.map(({ path }) => path)).toEqual(["$/name"])
    await service.applyUpdate(plan, { confirmed: true, resolutions: { "$/name": "local" } })
    expect(await getDb().workflows.get(id)).toMatchObject({
      name: "Local",
      settings: { riskGating: false },
    })
  })

  it("keeps a local opt-out when a later release changes another setting and clears its description", async () => {
    const { service, id, upgrade } = await releasedWorkflow()
    const row = (await getDb().workflows.get(id))!
    await updateAuthoredWorkflow(id, { settings: { ...row.settings, riskGating: false } })
    await service.applyUpdate(await upgrade({ description: "Temporary" }), { confirmed: true })
    const next = { ...settings, concurrency: 2 }
    const plan = await upgrade({ settings: next })
    expect(plan.diff.conflicts).toEqual([])
    await service.applyUpdate(plan, { confirmed: true })
    const saved = await getDb().workflows.get(id)
    expect(saved?.settings).toEqual({ ...next, riskGating: false })
    expect(saved?.description).toBeUndefined()
    const jobs = await getDb().mobileOutboundQueue.toArray()
    expect(jobs.map((job) => job.payload)).toContainEqual(
      expect.objectContaining({
        id,
        patch: expect.objectContaining({ description: null, settings: saved?.settings }),
      })
    )
  })

  it("keeps workflow ownership fields outside the diff for a legacy row snapshot", async () => {
    const { service, repository, instance, id, upgrade } = await releasedWorkflow()
    const published = { at: 123, toolName: "review", versionId: "frozen" }
    await getDb().workflows.update(id, { published })
    const raw = (await getDb().workflows.get(id))!
    await repository.putInstance({ ...instance, baseline: JSON.parse(JSON.stringify(raw)) })
    await updateAuthoredWorkflow(id, { description: "Own description" })
    const plan = await upgrade({ name: "Version two" })
    expect(plan.diff).toEqual({
      changes: [{ path: "$/name", before: "Review", after: "Version two" }],
      conflicts: [],
    })
    await service.applyUpdate(plan, { confirmed: true })
    const saved = await getDb().workflows.get(id)
    expect(saved).toMatchObject({
      id,
      name: "Version two",
      description: "Own description",
      published,
    })
    const jobs = await getDb().mobileOutboundQueue.toArray()
    const { patch } = jobs.find((job) => job.label === "Version two")?.payload as {
      patch: Record<string, unknown>
    }
    expect(patch).not.toHaveProperty("id")
    expect(patch).not.toHaveProperty("published")
    expect(patch).not.toHaveProperty("updatedAt")
  })

  it("shows the localized upstream choice for a real approval conflict", async () => {
    const { service, id, upgrade } = await releasedWorkflow()
    const row = (await getDb().workflows.get(id))!
    const nodes = row.nodes.map((entry) => ({
      ...entry,
      data: { ...entry.data, params: { ...entry.data.params, title: "My title" } },
    }))
    await updateAuthoredWorkflow(id, { nodes })
    useSettingsStore.setState({ language: "en" })
    const updated = { ...zh, title: "确认此处的修改？" }
    const next = { ...params, approvalDefaults: { en, "zh-CN": updated } }
    const plan = await upgrade({ nodes: [{ ...node, data: { ...node.data, params: next } }] })
    const expected = [
      { ...node, data: { ...node.data, params: { ...updated, timeoutMs: 10_000 } } },
    ]
    expect(plan.diff.conflicts).toEqual([
      { path: "$/nodes", baseline: row.nodes, local: nodes, next: expected },
    ])
    await service.applyUpdate(plan, { confirmed: true, resolutions: { "$/nodes": "upstream" } })
    expect((await getDb().workflows.get(id))?.nodes).toEqual(expected)
  })

  it("requires a new decision when the conflicting text changes after planning", async () => {
    const { service, id, upgrade } = await releasedWorkflow()
    await updateAuthoredWorkflow(id, { name: "Mine" })
    const plan = await upgrade({ name: "Next" })
    await updateAuthoredWorkflow(id, { name: "Later local edit" })
    const jobs = await getDb().mobileOutboundQueue.count()
    await expect(
      service.applyUpdate(plan, { confirmed: true, resolutions: { "$/name": "upstream" } })
    ).rejects.toThrow(/changed after update planning/)
    expect((await getDb().workflows.get(id))?.name).toBe("Later local edit")
    expect(await getDb().mobileOutboundQueue.count()).toBe(jobs)
  })

  it("selects the locale at creation and saves just the editable approval text", async () => {
    const { workflow } = createProductionTemplatePorts()
    for (const locale of ["zh-CN", "en"] as const) {
      useSettingsStore.setState({ language: locale })
      const { id } = await workflow.create(template, {})
      expect(await getDb().workflows.get(id)).toMatchObject({
        name: "Review",
        nodes: [
          {
            type: node.type,
            data: {
              label: "Review",
              params: { ...approvalDefaults[locale], timeoutMs: 10_000 },
            },
          },
        ],
      })
      expect(template.nodes[0].data.params.approvalDefaults).toBe(approvalDefaults)
    }
  })

  it("queues template updates on the same Host channel as creation with the localized patch", async () => {
    useSettingsStore.setState({ language: "zh-CN" })
    const { workflow } = createProductionTemplatePorts()
    const { id } = await workflow.create({ name: "Before" }, {})
    await workflow.update!([{ domain: "workflow", id }], template, {})
    const saved = await getDb().workflows.get(id)
    expect(saved?.nodes[0].data.params).toEqual({ ...zh, timeoutMs: 10_000 })
    const queued = await getDb().mobileOutboundQueue.toArray()
    expect(queued.map((job) => job.command).sort()).toEqual(["workflow_create", "workflow_update"])
    expect(queued.find((job) => job.command === "workflow_update")).toMatchObject({
      channel: `workflow:${id}`,
      payload: { id, patch: { name: "Review", nodes: saved?.nodes } },
    })
  })

  it("keeps customized fields, including an explicitly cleared message", async () => {
    useSettingsStore.setState({ language: "zh-CN" })
    const custom = { title: "User review", message: "" }
    const { id } = await createProductionTemplatePorts().workflow.create(
      {
        name: "Edited",
        nodes: [
          { ...node, data: { params: { ...params, ...custom } } },
          { ...node, data: { params: { ...params, title: "Custom" } } },
          { type: "flow.set", data: { params } },
        ],
      },
      {}
    )
    expect(await getDb().workflows.get(id)).toMatchObject({
      name: "Edited",
      nodes: [
        { type: node.type, data: { params: { ...custom, timeoutMs: 10_000 } } },
        {
          type: node.type,
          data: { params: { title: "Custom", message: zh.message, timeoutMs: 10_000 } },
        },
        { type: "flow.set", data: { params } },
      ],
    })
  })
})

function ports(): FullDomainTemplatePorts {
  const crud = {
    create: async () => ({ id: "created" }),
    snapshot: async () => ({}),
  }
  return {
    agentTeam: {
      createTeam: async () => ({ id: "team" }),
      addTeammate: async () => ({ id: "teammate" }),
      createTask: async () => ({ id: "task" }),
      deleteTeam: async () => undefined,
      snapshot: async () => ({}),
    },
    workflow: crud,
    subagent: crud,
    customMode: crud,
    character: crud,
    skill: crud,
  }
}

describe("template runtime", () => {
  it("wires all six domain adapters into one service and catalog", async () => {
    const catalog = new TemplateCatalog()
    const runtime = createTemplateRuntime({
      repository: new InMemoryTemplateRepository(),
      catalog,
      ports: ports(),
    })

    const draft = await runtime.service.createDraft({
      id: "skill.runtime",
      domain: "skill",
      metadata: { name: "Runtime skill" },
      payload: { name: "Runtime skill", content: "content" },
      inputs: [],
      dependencies: [],
      capabilities: [],
      compatibility: { platforms: ["desktop"] },
    })

    expect(runtime.catalog.get(draft.id, null)).toEqual(draft)
  })

  it("passes the trusted-publisher resolver into catalog hydration", async () => {
    const repository = new InMemoryTemplateRepository()
    const isPublisherTrusted = jest.fn(async () => true)
    await repository.putPackage({
      key: "pack.runtime@1.0.0",
      // A complete manifest, not a four-field stand-in: `schemaVersion`,
      // `apiVersion`, `name`, `entrypoints` and `assets` are all required, and
      // the direct assertion had no overlap to lean on without them.
      manifest: {
        schemaVersion: TEMPLATE_PACKAGE_SCHEMA_VERSION,
        apiVersion: TEMPLATE_API_VERSION,
        id: "pack.runtime",
        version: "1.0.0",
        name: "Runtime pack",
        entrypoints: [],
        definitions: [],
        assets: [],
        signature: {
          algorithm: "ed25519",
          publisher: "publisher",
          publicKey: "publisher-public-key",
          signature: "signature",
        },
      } satisfies StoredTemplatePackage["manifest"],
      fingerprint: "fingerprint",
      trust: "signed-unknown",
      importedAt: 1,
      source: "marketplace",
    })
    const runtime = createTemplateRuntime({
      repository,
      catalog: new TemplateCatalog(),
      ports: ports(),
      isPublisherTrusted,
    })

    await runtime.service.hydrateCatalog()

    expect(isPublisherTrusted).toHaveBeenCalledWith("publisher-public-key")
    expect((await repository.listPackages())[0].trust).toBe("verified-publisher")
  })
})

describe("production agent-team port", () => {
  afterEach(() => __resetPortsForTesting())

  it("reaches the agent-team store through the squads module's squad-templates port", async () => {
    const createTeam = jest.fn(async () => ({ id: "team-1", leadId: "lead-1" }))
    const isActive = jest.fn(() => true)
    __setPortForTesting("squad-templates", {
      agentTeam: {
        createTeam,
        addTeammate: async () => ({ id: "mate" }),
        createTask: async () => ({ id: "task" }),
        deleteTeam: async () => undefined,
        snapshot: async () => ({ team: { id: "team-1" } }),
        isActive,
      },
      legacyTemplates: () => [],
    })
    const { agentTeam } = createProductionTemplatePorts()
    expect(await agentTeam.createTeam({ name: "A" })).toEqual({ id: "team-1", leadId: "lead-1" })
    expect(createTeam).toHaveBeenCalledWith({ name: "A" })
    expect(await agentTeam.snapshot([{ domain: "agentTeam", id: "team-1" }])).toEqual({
      team: { id: "team-1" },
    })
    expect(await agentTeam.isActive!([{ domain: "agentTeam", id: "team-1" }])).toBe(true)
    // What the provider does not offer fails or reads as inactive, never silently succeeds.
    await expect(agentTeam.update!([], {})).rejects.toThrow("cannot be updated")
    await expect(agentTeam.updateTeammate!("mate", {})).rejects.toThrow("cannot be updated")
  })

  it("fails a squad template plainly when no module provides the port", async () => {
    __setPortForTesting("squad-templates", null)
    const { agentTeam } = createProductionTemplatePorts()
    await expect(agentTeam.createTeam({})).rejects.toThrow("No module provides squad templates")
  })
})
