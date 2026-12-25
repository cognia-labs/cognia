/** One Host with three kinds of source, for the tests and the stories of this folder. */

import type { DeviceRow } from "@/lib/devices/types"
import type {
  DiscoveryOverview,
  DiscoveryRead,
  DiscoveryRecords,
  DiscoveryRecordView,
  DiscoverySource,
} from "@/lib/plugin/discovery/protocol"

const read = (change: Partial<DiscoveryRead> = {}): DiscoveryRead => ({
  sourceId: "found",
  readId: "all",
  label: "Worktrees",
  records: ["worktree"],
  contactsOtherMachines: false,
  ...change,
})

export const programSource: DiscoverySource = {
  pluginId: "demo.orca",
  pluginName: "Orca",
  declarationId: "orca",
  endpointId: "orca-1",
  kind: "program",
  label: "Orca",
  target: "/usr/local/bin/orca",
  state: "ready",
  isThisHost: true,
  reads: [
    read(),
    read({ readId: "far", label: "Check saved servers", contactsOtherMachines: true }),
  ],
  actions: [
    {
      sourceId: "found",
      actionId: "archive",
      label: "Archive",
      records: ["worktree"],
      risk: "destructive",
    },
  ],
}

export const httpSource: DiscoverySource = {
  pluginId: "demo.models",
  pluginName: "Local model servers",
  declarationId: "ollama",
  endpointId: "models-1",
  kind: "http",
  label: "Local model servers",
  target: "http://127.0.0.1:11434",
  state: "ready",
  isThisHost: true,
  reads: [read({ label: "Models", records: ["service"] })],
  actions: [],
}

export const mcpSource: DiscoverySource = {
  pluginId: "demo.t3",
  pluginName: "T3 Code",
  declarationId: "t3",
  endpointId: "t3-1",
  kind: "mcp",
  label: "T3 Code",
  target: "http://127.0.0.1:3773/mcp",
  state: "sign-in-required",
  isThisHost: true,
  reads: [read({ label: "Projects", records: ["project"] })],
  actions: [],
}

export const demoOverview: DiscoveryOverview = {
  platform: "macos",
  supported: true,
  kinds: [programSource, httpSource, mcpSource].map(
    ({ pluginId, pluginName, declarationId, kind, label }) => ({
      pluginId,
      pluginName,
      declarationId,
      kind,
      label,
    })
  ),
  sources: [programSource, httpSource, mcpSource],
}

export const programRecords: DiscoveryRecordView[] = [
  {
    id: "w1",
    name: "payments-retry",
    kind: "worktree",
    path: "/work/payments-retry",
    place: "this-host",
    branch: "fix/retry-window",
  },
  {
    id: "w2",
    name: "checkout",
    kind: "worktree",
    path: "/work/checkout",
    place: "this-host",
    branch: "main",
    workspaceId: "ws-1",
  },
  { id: "h1", name: "build-mac", kind: "host", sshAlias: "build-mac", detail: "saved" },
  { id: "e1", name: "Studio", kind: "environment", platform: "linux" },
]

export const httpRecords: DiscoveryRecordView[] = [
  {
    id: "m1",
    name: "Ollama",
    kind: "service",
    engine: "ollama",
    models: ["qwen3:8b", "/models/llama-3.gguf"],
  },
]

export const answered = (
  records: DiscoveryRecordView[],
  change: object = {}
): DiscoveryRecords => ({
  records,
  complete: true,
  readAt: Date.now() - 60_000,
  ...change,
})

export function demoRow(change: Partial<DeviceRow> = {}): DeviceRow {
  return {
    ref: "local",
    kind: "local",
    label: "Studio Mac",
    isSelf: true,
    adminState: "active",
    reachability: "online",
    liveness: { online: true, lastSeenAt: 1, source: "request" },
    capabilities: [],
    capabilityReportMissing: false,
    grants: [],
    placement: { provides: [], activeUnits: 0, maxUnits: Number.POSITIVE_INFINITY },
    runtime: {
      sandbox: { support: "unsupported", reasonKey: "sandboxNotHosted", connections: [] },
      shellTiers: [],
      workspaces: { support: "unsupported", reasonKey: "workspaceNotHosted" },
      isRoutingTarget: true,
    },
    ...change,
  }
}
