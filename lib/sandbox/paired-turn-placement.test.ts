import type { AppSettings, Character } from "@cognia/agent-config-types"

const settings = jest.fn(async (): Promise<Partial<AppSettings>> => ({}))
const character = jest.fn(async (_id: string): Promise<Partial<Character> | undefined> => undefined)
jest.mock("@/lib/db/settings", () => ({ getSettings: () => settings() }))
jest.mock("@/lib/db/characters", () => ({ resolveCharacterById: (id: string) => character(id) }))

import { placePairedTurnTools } from "./paired-turn-placement"
import {
  __resetSandboxSessionRuntimeForTesting,
  sandboxSessionRuntime as runtime,
} from "./session-runtime"

const session = { id: "s1", characterId: "c1" }
const open = { cwd: "/workspace", personalEgressFenced: false }
const here = { container: false }
const inContainer = { container: true }

beforeEach(() => {
  __resetSandboxSessionRuntimeForTesting()
  settings.mockReset().mockResolvedValue({})
  character.mockReset().mockResolvedValue(undefined)
})
afterEach(() => jest.restoreAllMocks())

describe("placePairedTurnTools", () => {
  it("places the tools on this machine when nothing asked for a sandbox", async () => {
    const plain = jest.spyOn(runtime, "bindUnsandboxedSession")
    await expect(
      placePairedTurnTools(session, open, { ...here, executionRunId: "paired:r1" })
    ).resolves.toBe(false)
    expect(plain).toHaveBeenCalledWith({ sessionId: "s1", executionRunId: "paired:r1" })
    expect(runtime.toolPlacementForSession("s1")).toEqual(expect.any(String))
    expect(runtime.activeRefForSession("s1")).toBeUndefined()
  })

  it.each([
    ["the conversation", { ...session, sandboxEnabled: true }, {}, undefined],
    ["the character", session, {}, { id: "c1", sandboxEnabled: true }],
    ["the app", session, { sandboxDefaultEnabled: true }, undefined],
  ])("uses the sandbox %s chose, with no Computer Use", async (_name, from, app, who) => {
    settings.mockResolvedValue(app)
    character.mockResolvedValue(who)
    const bind = jest.spyOn(runtime, "bindSession").mockResolvedValue("sandbox-runtime:1")
    await placePairedTurnTools(from, open, here)
    expect(bind).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "s1",
        binding: { shellTier: "os", computerTarget: "local" },
        policy: null,
        sandboxEnabled: true,
        computerUseEnabled: false,
        workspaceRoot: "/workspace",
      })
    )
  })

  it("runs them in a container where the Host says so, whatever the settings say", async () => {
    settings.mockResolvedValue({ sandboxDefaultEnabled: false, sandboxTier: "os" })
    const bind = jest.spyOn(runtime, "bindSession").mockResolvedValue("sandbox-runtime:1")
    await placePairedTurnTools(session, open, inContainer)
    expect(bind).toHaveBeenCalledWith(
      expect.objectContaining({
        binding: { shellTier: "container", computerTarget: "local" },
        sandboxEnabled: true,
      })
    )
  })

  it("takes the network from a turn that may hold private content", async () => {
    settings.mockResolvedValue({ sandboxDefaultEnabled: true, sandboxPolicy: { network: "on" } })
    const bind = jest.spyOn(runtime, "bindSession").mockResolvedValue("sandbox-runtime:1")
    await placePairedTurnTools(session, { cwd: "/workspace", personalEgressFenced: true }, here)
    expect(bind.mock.calls[0]![0]).toMatchObject({
      policy: { network: "off" },
      confine: { network: "off" },
    })
  })

  it("answers whether the container is proven to have no network", async () => {
    jest.spyOn(runtime, "bindSession").mockResolvedValue("sandbox-runtime:1")
    const offline = jest.spyOn(runtime, "enforcesNetworkOff").mockReturnValue(true)
    await expect(placePairedTurnTools(session, open, inContainer)).resolves.toBe(true)
    expect(offline).toHaveBeenCalledWith("sandbox-runtime:1")
  })

  it("keeps the turn, and refuses sandboxed commands, when the Host has no container to give", async () => {
    // The real runtime: no sandbox pool is registered here.
    await expect(placePairedTurnTools(session, open, inContainer)).resolves.toBe(false)
    const ref = runtime.toolPlacementForSession("s1")!
    await expect(
      runtime.executeSandbox(ref, { command: { argv: ["true"] }, request: {} } as never)
    ).rejects.toMatchObject({ code: "placement-unavailable" })
  })

  it("does not fail the turn when an earlier sandbox cannot be given back", async () => {
    jest
      .spyOn(runtime, "bindUnsandboxedSession")
      .mockRejectedValueOnce(new Error("provider did not close"))
    await expect(placePairedTurnTools(session, open, here)).resolves.toBe(false)
  })
})
