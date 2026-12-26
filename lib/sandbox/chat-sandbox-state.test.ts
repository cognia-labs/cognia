import "fake-indexeddb/auto"

import type { ChatSession } from "@cognia/agent-config-types"
import type { ProjectEnvironment } from "@cognia/plugin-contract/types/project-environment"

import { putProjectEnvironment } from "@/lib/db/project-environments"
import { __enableDbRuntimeForTesting, __resetDbForTesting, getDb } from "@/lib/db/schema"

import { hostChatWork, resolveChatSandboxState } from "./chat-sandbox-state"

const session: ChatSession = { id: "s1", title: "x", createdAt: 0, updatedAt: 0 }

describe("resolveChatSandboxState", () => {
  it("follows session, then character, then app settings", () => {
    const appSettings = { sandboxDefaultEnabled: true, sandboxTier: "microvm" as const }
    expect(resolveChatSandboxState({ session: null })).toBe("off")
    expect(resolveChatSandboxState({ session, appSettings })).toBe("microvm")
    expect(resolveChatSandboxState({ session, appSettings: { sandboxDefaultEnabled: true } })).toBe(
      "os"
    )
    expect(
      resolveChatSandboxState({
        session,
        character: { sandboxEnabled: true, sandboxTier: "cua-desktop" },
        appSettings: { sandboxDefaultEnabled: false, sandboxTier: "os" },
      })
    ).toBe("cua-desktop")
    expect(
      resolveChatSandboxState({
        session: { ...session, sandboxEnabled: true, sandboxTier: "os" },
        character: { sandboxEnabled: false, sandboxTier: "microvm" },
      })
    ).toBe("os")
    expect(
      resolveChatSandboxState({
        session: { ...session, sandboxEnabled: false, sandboxTier: "microvm" },
        appSettings,
      })
    ).toBe("off")
  })

  it("does not apply the settings to an external agent or an SSH workspace", () => {
    const input = { externalRuntime: true, hostWork: "container" as const }
    expect(
      resolveChatSandboxState({ session: { ...session, sandboxEnabled: true }, ...input })
    ).toBe("external")
    expect(resolveChatSandboxState({ session, sshWorkspace: true, ...input })).toBe("ssh")
  })

  it("lets an always-on Host's rule win over the settings", () => {
    const off = { ...session, sandboxEnabled: false }
    expect(resolveChatSandboxState({ session: off, hostWork: "container" })).toBe("container")
    expect(resolveChatSandboxState({ session: off, hostWork: "unknown" })).toBe("host")
    // A project that opted out follows the settings again.
    expect(resolveChatSandboxState({ session: off, hostWork: "host-process" })).toBe("off")
  })
})

describe("hostChatWork", () => {
  const environment = (over: Partial<ProjectEnvironment> = {}): ProjectEnvironment => ({
    id: "env-1",
    projectId: "p1",
    name: "Tools",
    isEnabled: true,
    setupScript: { default: "" },
    actions: [],
    variables: {},
    keyringReferences: [],
    createdAt: 1,
    updatedAt: 1,
    ...over,
  })
  const hostProcess = { source: { kind: "auto" as const }, hostProcess: true, updatedAt: 1 }
  const chat = { id: "s1", projectId: "p1" }

  let disableDbRuntime: () => void
  beforeEach(() => {
    disableDbRuntime = __enableDbRuntimeForTesting()
    __resetDbForTesting()
  })
  afterEach(async () => {
    await getDb().delete()
    __resetDbForTesting()
    disableDbRuntime()
  })

  it("is a container unless the project opted out", async () => {
    expect(await hostChatWork(chat, undefined)).toBe("container")
    expect(await hostChatWork(null, undefined)).toBe("container")
    await putProjectEnvironment(environment())
    expect(await hostChatWork(chat, "env-1")).toBe("container")
    await putProjectEnvironment(environment({ runtime: hostProcess }))
    expect(await hostChatWork(chat, "env-1")).toBe("host-process")
  })

  it("cannot tell when the setting came from another device", async () => {
    expect(await hostChatWork(chat, "env-of-the-phone")).toBe("unknown")
    await putProjectEnvironment(environment())
    expect(await hostChatWork(chat, "env-of-the-phone")).toBe("unknown")
  })
})
