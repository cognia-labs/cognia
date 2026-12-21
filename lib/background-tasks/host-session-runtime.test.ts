/** @jest-environment jsdom */
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import {
  createExternalAgentConfig,
  deleteExternalAgentConfig,
} from "@/lib/db/external-agent-configs"
import type { ChatSession } from "@cognia/agent-config-types"
import { resolveHostSessionRuntime, type HostSessionRuntimeDeps } from "./host-session-runtime"

function makeDeps(patch: Partial<HostSessionRuntimeDeps> = {}): HostSessionRuntimeDeps {
  return {
    sessionRuntimeRef: () => ({ kind: "builtin", engine: "claude-agent-sdk" }),
    hasLocalExternalAgent: () => false,
    getHostConfig: async () => undefined,
    latestBuiltinAssistantTimestamp: async () => undefined,
    ...patch,
  }
}

describe("resolveHostSessionRuntime", () => {
  describe("stored Host configurations", () => {
    beforeEach(setupDbTestFixture({ seeded: false }))

    it.each(["deleted", "disabled", "needs-credentials", "blocked"] as const)(
      "refuses a %s configuration for direct and paired sessions",
      async (state) => {
        const { configId, revision, lifecycleGeneration } = await createExternalAgentConfig({
          config: {
            id: "ignored",
            name: "Codex",
            protocol: "codex-app-server",
            transport: "stdio",
            enabled: state !== "disabled",
            lifecycleStatus: state === "blocked" || state === "needs-credentials" ? state : "ready",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        })
        if (state === "deleted") await deleteExternalAgentConfig(configId)
        const session = {
          id: "paired",
          remoteExternalOwners: { [`${configId}:thread`]: { revision, updatedAt: 100 } },
        } as unknown as ChatSession
        const unavailable = { kind: "unreachable", reason: "host_external_config_unavailable" }
        await expect(
          resolveHostSessionRuntime(session, {
            sessionRuntimeRef: () => ({ kind: "host", configId, revision, lifecycleGeneration }),
          })
        ).resolves.toEqual(unavailable)
        await expect(
          resolveHostSessionRuntime(session, {
            sessionRuntimeRef: () => ({ kind: "builtin", engine: "claude-agent-sdk" }),
          })
        ).resolves.toEqual(unavailable)
      }
    )
  })

  it("resolves builtin sessions when no remote external owner exists", async () => {
    const session = { id: "s1" } as ChatSession
    await expect(resolveHostSessionRuntime(session, makeDeps())).resolves.toEqual({
      kind: "builtin",
    })
  })

  it("resolves locally configured external sessions and fails closed when unavailable", async () => {
    const session = {
      id: "s-ext",
      engineSession: {
        engine: "external",
        agentId: "codex-1",
        nativeId: "thread-9",
        storage: "native",
        generation: 1,
      },
    } as unknown as ChatSession

    await expect(
      resolveHostSessionRuntime(
        session,
        makeDeps({
          sessionRuntimeRef: () => ({ kind: "external", agentId: "codex-1" }),
          hasLocalExternalAgent: (id) => id === "codex-1",
        })
      )
    ).resolves.toEqual({
      kind: "external",
      agentId: "codex-1",
      externalSessionId: "thread-9",
    })

    await expect(
      resolveHostSessionRuntime(
        session,
        makeDeps({
          sessionRuntimeRef: () => ({ kind: "external", agentId: "codex-1" }),
          hasLocalExternalAgent: () => false,
        })
      )
    ).resolves.toEqual({
      kind: "unreachable",
      reason: "external_agent_unavailable",
    })
  })

  it("prevents deviceLane split-brain by routing paired host-owned external sessions to their Host config", async () => {
    const session = {
      id: "s-paired",
      remoteExternalOwners: {
        "eac_old:sess-old": { revision: "rev-1", updatedAt: 100 },
        "eac_codex:sess-new": { revision: "rev-2", updatedAt: 500 },
      },
    } as unknown as ChatSession

    await expect(
      resolveHostSessionRuntime(
        session,
        makeDeps({
          getHostConfig: async (id) =>
            id === "eac_codex"
              ? { id, revision: "rev-3", lifecycleGeneration: 2, enabled: true }
              : undefined,
          latestBuiltinAssistantTimestamp: async () => 200,
        })
      )
    ).resolves.toEqual({
      kind: "host",
      configId: "eac_codex",
      revision: "rev-3",
      lifecycleGeneration: 2,
      externalSessionId: "sess-new",
    })
  })

  it("fails closed instead of falling back to builtin when the owning Host config was removed or disabled", async () => {
    const session = {
      id: "s-paired-gone",
      remoteExternalOwners: {
        "eac_deleted:sess-1": { revision: "rev-1", updatedAt: 500 },
      },
    } as unknown as ChatSession

    await expect(
      resolveHostSessionRuntime(
        session,
        makeDeps({
          getHostConfig: async () => undefined,
        })
      )
    ).resolves.toEqual({
      kind: "unreachable",
      reason: "host_external_config_unavailable",
    })
  })

  it("returns builtin if the user later resumed the conversation on the builtin lane", async () => {
    const session = {
      id: "s-switched-back",
      remoteExternalOwners: {
        "eac_codex:sess-1": { revision: "rev-1", updatedAt: 500 },
      },
    } as unknown as ChatSession

    await expect(
      resolveHostSessionRuntime(
        session,
        makeDeps({
          latestBuiltinAssistantTimestamp: async () => 900,
        })
      )
    ).resolves.toEqual({ kind: "builtin" })
  })
})
