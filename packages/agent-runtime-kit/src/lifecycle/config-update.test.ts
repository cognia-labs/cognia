import type {
  ExternalAgentConfig,
  UpdateExternalAgentInput,
} from "@cognia/agent-contracts/external-agent"

import { mergeConfigUpdate, positiveInteger, runtimeConfigChanged } from "./config-update"

const base: ExternalAgentConfig = {
  id: "a",
  name: "Codex",
  protocol: "codex-app-server",
  transport: "stdio",
  enabled: true,
  process: { command: "codex", args: ["app-server"] },
  timeout: 300_000,
  retryConfig: {
    maxRetries: 3,
    retryDelay: 1000,
    exponentialBackoff: true,
    maxRetryDelay: 30_000,
    retryOnErrors: [],
  },
  metadata: { preset: "codex", ecosystemAdapterId: "codex" },
}

/** The editor sends its whole form whatever the user touched (EA55). */
const wholeForm = (over: UpdateExternalAgentInput = {}): UpdateExternalAgentInput => ({
  name: "Codex",
  description: "",
  protocol: "codex-app-server",
  transport: "stdio",
  cogniaModel: null,
  modelRoles: null,
  stateIsolation: "shared",
  subscriptionAccountId: null,
  defaultPermissionMode: "default",
  requireApprovalFor: [],
  autoApprovePatterns: [],
  timeout: 300_000,
  retryConfig: { ...base.retryConfig },
  process: { command: "codex", args: ["app-server"], cwd: undefined, env: {} },
  codexOptions: { sandboxMode: "workspaceWrite", networkAccess: false },
  declaredCapabilities: {},
  metadata: { preset: "codex", ecosystemAdapterId: "codex" },
  ...over,
})

const changed = (updates: UpdateExternalAgentInput, saved: ExternalAgentConfig = base) =>
  runtimeConfigChanged(saved, mergeConfigUpdate(saved, updates))

describe("runtimeConfigChanged", () => {
  it("sees no change in a rename sent as the complete form", () => {
    const updates = wholeForm({ name: "Work", description: "For work", tags: ["x"] })
    expect(changed(updates)).toBe(false)
    expect(mergeConfigUpdate(base, updates)).toMatchObject({
      name: "Work",
      description: "For work",
      tags: ["x"],
    })
  })

  it("sees no change in a new spelling of the same launch", () => {
    expect(changed({ process: { args: ["app-server"], command: "codex" } })).toBe(false)
    expect(changed({ metadata: { displayName: "x", notes: "y", lastSeenAt: 1 } })).toBe(false)
    expect(changed({ enabled: false })).toBe(false)
  })

  it.each<[string, UpdateExternalAgentInput]>([
    ["protocol", { protocol: "acp" }],
    ["command", { process: { command: "/opt/codex" } }],
    ["arguments", { process: { args: ["app-server", "--x"] } }],
    ["argument order", { process: { args: ["--x", "app-server"] } }],
    ["environment", { process: { env: { A: "1" } } }],
    ["sandbox", { sandboxPolicy: { network: "off", readableScope: "workspace" } }],
    ["Codex network access", { codexOptions: { networkAccess: true } }],
    [
      "Codex step switching, which adds a launch flag",
      { codexOptions: { stepModelSwitching: false } },
    ],
    ["state root", { stateIsolation: "isolated" }],
    ["account", { subscriptionAccountId: "acct" }],
    ["permission mode", { defaultPermissionMode: "plan" }],
    ["approval rules", { requireApprovalFor: ["Bash"] }],
    ["session limit", { maxConcurrentSessions: 2 }],
    ["timeout", { timeout: 1 }],
    ["adapter metadata", { metadata: { piExtensionPolicy: "all" } }],
    ["declared capability", { declaredCapabilities: { "web.search": "native" } }],
  ])("sees a new %s", (_label, updates) => {
    expect(changed(updates)).toBe(true)
  })

  it("sees a cleared field", () => {
    const limited = { ...base, maxConcurrentSessions: 2, metadata: { ...base.metadata, port: 1 } }
    expect(changed({ maxConcurrentSessions: null }, limited)).toBe(true)
    expect(changed({ metadata: { port: null } }, limited)).toBe(true)
  })
})

it("accepts only whole numbers above zero", () => {
  expect([1, 0, -1, 1.5, "2", undefined].map(positiveInteger)).toEqual([
    1,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
  ])
})
