import "fake-indexeddb/auto"

import type { ChatSession } from "@cognia/agent-config-types"
import type { ProjectEnvironment } from "@cognia/plugin-contract/types/project-environment"

const headless = jest.fn(() => false)
jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  isHeadlessHost: () => headless(),
}))

import { putProjectEnvironment } from "@/lib/db/project-environments"
import { __enableDbRuntimeForTesting, __resetDbForTesting, getDb } from "@/lib/db/schema"
import {
  applyProjectMutate,
  handoffProject,
  transferredEnvironments,
} from "@/lib/workspace/project-transfer"
import { useProjectStore } from "@/stores/project/project-store"

import { hostChatWork, resolveChatSandboxState } from "./chat-sandbox-state"
import { resolveHostTaskPlacement } from "./host-task-placement"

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

  it("does not take another environment's answer for the one the chat names", async () => {
    await putProjectEnvironment(environment({ runtime: hostProcess }))
    await putProjectEnvironment(environment({ id: "off", isEnabled: false, runtime: hostProcess }))
    const naming = (environmentId: string) =>
      ({ ...chat, executionContext: { projectId: "p1", environmentId } }) as never
    expect(await hostChatWork(naming("off"), "env-1")).toBe("container")
    expect(await hostChatWork(naming("gone"), "env-1")).toBe("unknown")
  })

  describe("next to the Host", () => {
    const initial = useProjectStore.getState()
    afterEach(() => {
      headless.mockReturnValue(false)
      useProjectStore.setState(initial, true)
    })

    const optedOut = environment({ id: "tools", runtime: hostProcess })
    const boxed = environment({
      id: "box",
      runtime: { source: { kind: "auto" }, updatedAt: 1 },
      updatedAt: 2,
    })
    const plain = environment({ id: "plain", updatedAt: 3 })

    // Each device setup, and what a chat gets that names nothing, then one per environment.
    it.each([
      ["a default that opts out", [optedOut, boxed, plain], "tools", "host-process"],
      ["a default that does not", [optedOut, boxed, plain], "box", "container"],
      ["a default that asks for nothing", [optedOut, boxed, plain], "plain", "container"],
      ["no default", [optedOut, boxed], undefined, "container"],
      ["no default and one environment", [optedOut], undefined, "host-process"],
      [
        "a default that is off",
        [
          { ...optedOut, isEnabled: false },
          { ...boxed, runtime: hostProcess },
        ],
        "tools",
        "container",
      ],
    ] as const)("says what the Host does: %s", async (_what, rows, defaultId, unnamed) => {
      const project = {
        id: "p1",
        name: "App",
        roots: [{ id: "r", path: "/srv/app", isPrimary: true }],
        defaultEnvironmentId: defaultId,
      } as never
      const chats = [undefined, ...rows.map((row) => row.id)].map(
        (environmentId) =>
          ({
            id: "s1",
            projectId: "p1",
            executionContext: { projectId: "p1", environmentId },
          }) as never
      )

      for (const row of rows) await putProjectEnvironment(row)
      const labels = []
      for (const session of chats) labels.push(await hostChatWork(session, defaultId))
      const sent = JSON.parse(
        JSON.stringify(handoffProject(project, await transferredEnvironments(project)))
      )

      // The Host has its own database, and nothing fills its store at start.
      await getDb().projectEnvironments.clear()
      headless.mockReturnValue(true)
      useProjectStore.setState({ projects: [], loaded: false })
      await applyProjectMutate({ operation: "upsert", operationId: "op", project: sent })
      useProjectStore.setState({ projects: [], loaded: false })
      const work = []
      for (const session of chats) work.push((await resolveHostTaskPlacement(session)).kind)

      expect(work).toEqual(labels)
      expect(work[0]).toBe(unnamed)
    })
  })
})
