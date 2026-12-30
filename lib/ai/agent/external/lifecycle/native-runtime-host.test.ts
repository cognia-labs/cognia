import { buildDshChannelManifest, DSH_UPSTREAM_VERSION } from "@cognia/agent-dsh/install"

import { agentInvoke, supportsExternalAgents } from "../agent-transport"
import { findRuntimeById } from "../config/install-catalog"
import {
  PROBE_COMMAND,
  createHostRuntimeHost,
  createNativeProbe,
  createNativeRuntimeHost,
  type NativeRuntimeHostDependencies,
  type NativeVersionProbe,
} from "./native-runtime-host"

jest.mock("../agent-transport", () => ({
  ...jest.requireActual("../agent-transport"),
  supportsExternalAgents: jest.fn(),
  agentInvoke: jest.fn(),
}))

function deps(overrides: Partial<NativeRuntimeHostDependencies> = {}) {
  return {
    invoke: jest.fn(async () => ({}) as never),
    now: () => new Date("2026-02-02T00:00:00.000Z"),
    ...overrides,
  } satisfies NativeRuntimeHostDependencies
}

// --- probe -----------------------------------------------------------------

describe("createNativeProbe", () => {
  const entry = findRuntimeById("codex-app-server")!

  it("sends only the runtime id, never a command line", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = []
    const invoke = async <T>(name: string, args: Record<string, unknown>): Promise<T> => {
      calls.push({ name, args })
      return { output: "codex 1.2.3" } as T
    }

    await createNativeProbe({ invoke })(entry)

    // The whole point of the host-side catalog lookup: nothing executable
    // crosses the boundary, so this can never widen into arbitrary exec.
    expect(calls).toEqual([{ name: PROBE_COMMAND, args: { runtimeId: "codex-app-server" } }])
  })

  it("maps the host's observation onto the probe contract", async () => {
    const probe: NativeVersionProbe = {
      output: "codex 1.2.3",
      executablePath: "/usr/local/bin/codex",
      executableDigest: "b".repeat(64),
      exitCode: 0,
    }
    const invoke = jest.fn(async () => probe as never)

    expect(await createNativeProbe({ invoke })(entry)).toEqual({
      output: "codex 1.2.3",
      executablePath: "/usr/local/bin/codex",
      executableDigest: "b".repeat(64),
    })
  })

  it("turns a null output into an absent one, so it reads as missing", async () => {
    const invoke = jest.fn(async () => ({ output: null, detail: "not on PATH" }) as never)
    expect(await createNativeProbe({ invoke })(entry)).toEqual({
      output: undefined,
      executablePath: undefined,
      executableDigest: undefined,
    })
  })

  it("claims nothing when the call fails", async () => {
    // An older host without the command, or a dropped transport, says nothing
    // about whether the runtime is installed. `output: undefined` would assert
    // that it is not.
    const invoke = jest.fn(async () => {
      throw new Error("unsupported external-agent command")
    })
    expect(await createNativeProbe({ invoke })(entry)).toBeNull()
  })
})

// --- assembly --------------------------------------------------------------

describe("createNativeRuntimeHost", () => {
  it("assesses the version the host reports", async () => {
    const host = createNativeRuntimeHost(
      deps({ invoke: jest.fn(async () => ({ output: "codex-cli 1.2.3" }) as never) })
    )

    const assessment = await host.inspect("codex-app-server")
    // `codex-app-server` catalogues `supportedRange: ">=0.149.0"`, which 1.2.3
    // satisfies, but only the versions in `certifiedVersions` were tested.
    expect(assessment.detectedVersion).toBe("1.2.3")
    expect(assessment.verdict).toBe("supported-uncertified")
    expect(assessment.checkedAt).toBe("2026-02-02T00:00:00.000Z")
  })

  it("certifies the Codex version the adapter was actually verified against", async () => {
    const host = createNativeRuntimeHost(
      deps({ invoke: jest.fn(async () => ({ output: "codex-cli 0.150.1" }) as never) })
    )

    const assessment = await host.inspect("codex-app-server")
    expect(assessment.detectedVersion).toBe("0.150.1")
    expect(assessment.verdict).toBe("certified")
  })

  it("reports a Codex older than the wire contract the adapter speaks", async () => {
    // Below 0.149 there is no `permissions` profile field, `thread/resume` does
    // not restore the thread's own policy, and `thread/fork` takes none of it —
    // so the adapter's resume/fork semantics silently do not apply.
    const host = createNativeRuntimeHost(
      deps({ invoke: jest.fn(async () => ({ output: "codex-cli 0.144.4" }) as never) })
    )

    const assessment = await host.inspect("codex-app-server")
    expect(assessment.verdict).toBe("unsupported")
    expect(assessment.blockingCode).toBe("version_unsupported")
  })

  it("reports a runtime that is not installed as missing", async () => {
    const host = createNativeRuntimeHost(
      deps({ invoke: jest.fn(async () => ({ output: null }) as never) })
    )

    const assessment = await host.inspect("droid")
    expect(assessment.verdict).toBe("missing")
    expect(assessment.blockingCode).toBe("runtime_missing")
  })

  it("reports unreadable output as unparseable, not as missing", async () => {
    const host = createNativeRuntimeHost(
      deps({ invoke: jest.fn(async () => ({ output: "usage: droid …" }) as never) })
    )

    const assessment = await host.inspect("droid")
    expect(assessment.verdict).toBe("unparseable")
  })

  it("does not probe a remote runtime at all", async () => {
    const invoke = jest.fn(async () => ({}) as never)
    const host = createNativeRuntimeHost(deps({ invoke }))

    const assessment = await host.inspect("opencode-remote")
    expect(assessment.verdict).toBe("not-checked")
    expect(invoke).not.toHaveBeenCalled()
  })
})

describe("createHostRuntimeHost", () => {
  const digests = { lockfileDigest: "1".repeat(64), compositionDigest: "2".repeat(64) }
  const installedFacts = {
    ...digests,
    manifestJson: JSON.stringify(buildDshChannelManifest(digests)),
    nodeVersion: "v26.3.1",
    platform: "darwin-arm64",
    strayPatchPaths: [],
  }

  /** DeepSeek Harness on a host that answers `dsh_runtime_facts` with `facts`. */
  async function inspectDsh(facts: () => unknown) {
    jest.mocked(supportsExternalAgents).mockReturnValue(true)
    jest.mocked(agentInvoke).mockImplementation(async (name: string) => {
      // The catalog names no program for it, so a version probe finds none.
      if (name === PROBE_COMMAND) return { output: null } as never
      return facts() as never
    })
    const host = await createHostRuntimeHost()
    return host!.inspect("deepseek-harness")
  }

  it("reports the DeepSeek Harness that its own installer put there", async () => {
    await expect(inspectDsh(() => installedFacts)).resolves.toMatchObject({
      verdict: "certified",
      detectedVersion: DSH_UPSTREAM_VERSION,
    })
  })

  it("tells a DeepSeek Harness that is gone from one that was altered", async () => {
    await expect(
      inspectDsh(() => ({ ...installedFacts, manifestJson: null }))
    ).resolves.toMatchObject({ verdict: "missing" })
    await expect(
      inspectDsh(() => ({ ...installedFacts, compositionDigest: "9".repeat(64) }))
    ).resolves.toMatchObject({ verdict: "unsupported", blockingCode: "integrity_failed" })
  })

  it("offers no runtime host where nothing can run", async () => {
    jest.mocked(supportsExternalAgents).mockReturnValue(false)
    await expect(createHostRuntimeHost()).resolves.toBeUndefined()
  })

  it("claims nothing about a DeepSeek Harness it could not ask about", async () => {
    await expect(
      inspectDsh(() => {
        throw new Error("transport dropped")
      })
    ).resolves.toMatchObject({ verdict: "not-checked" })
  })
})
