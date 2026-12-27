import type { MicrovmRequest } from "@cognia/plugin-sdk/api/sandbox"
import type { DockerSandboxConfig } from "@cognia/plugin-contract/types/sandbox/index"
import {
  attestDockerPolicy,
  attestManagedPolicy,
  containerPathFor,
  memoryBytesFor,
  nanoCpusFor,
} from "./docker-policy-attestation"

function config(overrides: Partial<DockerSandboxConfig> = {}): DockerSandboxConfig {
  return { image: "img", host: "127.0.0.1", port: 0, ...overrides }
}

/** A request asking for nothing the container has to provide. */
function request(overrides: Partial<MicrovmRequest> = {}): MicrovmRequest {
  return {
    writable: [],
    readable: [],
    targetFiles: [],
    maxCpuSeconds: 0,
    maxMemoryMb: 0,
    network: "on",
    networkHosts: [],
    ...overrides,
  }
}

describe("attestDockerPolicy", () => {
  it("attests a request that asks for nothing", () => {
    expect(attestDockerPolicy(config(), request())).toMatchObject({
      attested: true,
      failures: [],
    })
  })

  it("refuses a network-off request on a networked container", () => {
    // `docker exec` cannot detach a running container from its network, so
    // running this anyway would execute with network access the caller
    // believes it gave up.
    const result = attestDockerPolicy(config(), request({ network: "off" }))
    expect(result.attested).toBe(false)
    expect(result.failures).toContain("network-not-confined")
    expect(result.reason).toMatch(/network off/)
  })

  it("attests a network-off request on a container built with --network none", () => {
    expect(
      attestDockerPolicy(config({ networkMode: "none" }), request({ network: "off" })).attested
    ).toBe(true)
  })

  it("refuses an allowlist request rather than silently treating it as off or on", () => {
    // No container flag expresses an allowlist. Downgrading it to `off` would
    // break the call, and to `on` would quietly widen it.
    expect(attestDockerPolicy(config(), request({ network: "allowlist" })).attested).toBe(false)
    expect(
      attestDockerPolicy(config({ networkMode: "none" }), request({ network: "allowlist" }))
        .attested
    ).toBe(true)
  })

  it("refuses a cpu or memory ceiling the container was not built with", () => {
    const result = attestDockerPolicy(config(), request({ maxCpuSeconds: 30, maxMemoryMb: 512 }))
    expect(result.failures).toEqual(expect.arrayContaining(["cpu-not-capped", "memory-not-capped"]))
  })

  it("attests ceilings at or below the requested memory limit and refuses broader containers (X14)", () => {
    expect(
      attestDockerPolicy(
        config({ cpus: "1.5", memoryMb: 512 }),
        request({ maxCpuSeconds: 30, maxMemoryMb: 512 })
      ).attested
    ).toBe(true)
    const tooLarge = attestDockerPolicy(
      config({ cpus: "1.5", memoryMb: 2048 }),
      request({ maxCpuSeconds: 30, maxMemoryMb: 512 })
    )
    expect(tooLarge.attested).toBe(false)
    expect(tooLarge.failures).toEqual(["memory-exceeds-limit"])
  })

  it("treats a zero ceiling as no ceiling", () => {
    expect(
      attestDockerPolicy(config({ cpus: "0", memoryMb: 0 }), request({ maxCpuSeconds: 1 })).attested
    ).toBe(false)
  })

  it("refuses writable paths when nothing is mounted into the container", () => {
    // A host path means nothing inside a container. Accepting it would write
    // to a path that either does not exist or belongs to something else.
    const result = attestDockerPolicy(config(), request({ writable: ["/Users/me/project"] }))
    expect(result.failures).toContain("no-workspace-mount")
  })

  it("refuses a path outside the mounted directory", () => {
    const mounted = config({
      workspaceMount: { hostPath: "/Users/me/project", containerPath: "/workspace" },
    })
    expect(
      attestDockerPolicy(mounted, request({ targetFiles: ["/etc/passwd"] })).failures
    ).toContain("path-outside-workspace")
  })

  it("attests paths under the mounted directory", () => {
    const mounted = config({
      workspaceMount: { hostPath: "/Users/me/project", containerPath: "/workspace" },
    })
    expect(
      attestDockerPolicy(
        mounted,
        request({ writable: ["/Users/me/project/src"], targetFiles: ["/Users/me/project/a.ts"] })
      ).attested
    ).toBe(true)
  })

  it("reports every unmet part at once", () => {
    // One refusal should show the whole gap, not send the operator round the
    // loop discovering one missing flag at a time.
    const result = attestDockerPolicy(
      config(),
      request({
        network: "off",
        maxCpuSeconds: 1,
        maxMemoryMb: 1,
        writable: ["/Users/me/project"],
      })
    )
    expect(result.failures).toHaveLength(4)
  })
})

describe("attestManagedPolicy", () => {
  it("admits nested workload paths and cwd", () => {
    expect(
      attestManagedPolicy(
        {},
        request({
          network: "off",
          writable: ["/home/cua/project"],
          readable: ["/home/cua/project/src"],
          targetFiles: ["/home/cua/project/a.ts"],
        }),
        "/home/cua/project/nested"
      )
    ).toMatchObject({ attested: true, failures: [] })
  })

  it.each(["writable", "readable", "targetFiles"] as const)("refuses outside %s", (field) => {
    for (const path of [
      "/etc/passwd",
      "/home/cua-other/a",
      "/home/cua/../../etc/passwd",
      "/HOME/CUA/a",
    ]) {
      expect(attestManagedPolicy({}, request({ [field]: [path] })).failures).toEqual([
        "path-outside-workspace",
      ])
    }
  })

  it("checks cwd even without a policy and never attests an allowlist", () => {
    expect(attestManagedPolicy({}, {}, "/tmp").failures).toEqual(["path-outside-workspace"])
    expect(attestManagedPolicy({}, request({ network: "allowlist" })).failures).toEqual([
      "network-not-confined",
    ])
    expect(attestManagedPolicy({}, request({ network: "on" })).attested).toBe(true)
  })

  it("attests requested caps only when the corresponding fixed VM ceiling is known and within limit (X14)", () => {
    const caps = request({ maxCpuSeconds: 1, maxMemoryMb: 2048 })
    expect(attestManagedPolicy({ cpuCount: 2, memoryMb: 2048 }, caps).attested).toBe(true)
    expect(
      attestManagedPolicy(
        { cpuCount: 2, memoryMb: 4096 },
        request({ maxCpuSeconds: 1, maxMemoryMb: 2048 })
      ).failures
    ).toEqual(["memory-exceeds-limit"])
    expect(attestManagedPolicy({ cpuCount: 2 }, caps).failures).toEqual(["memory-not-capped"])
    expect(attestManagedPolicy({ memoryMb: 2048 }, caps).failures).toEqual(["cpu-not-capped"])
    for (const value of [undefined, 0, -1, NaN, Infinity]) {
      expect(attestManagedPolicy({ cpuCount: value, memoryMb: value }, caps).failures).toEqual([
        "cpu-not-capped",
        "memory-not-capped",
      ])
    }
  })

  it("reports every unmet part together", () => {
    const result = attestManagedPolicy(
      {},
      request({
        network: "allowlist",
        maxCpuSeconds: 1,
        maxMemoryMb: 1,
        readable: ["/etc/passwd"],
      }),
      "/tmp"
    )
    expect(result.failures).toEqual([
      "network-not-confined",
      "cpu-not-capped",
      "memory-not-capped",
      "path-outside-workspace",
    ])
    expect(result.reason).toMatch(/managed desktop/)
  })
})

describe("containerPathFor", () => {
  const mounted = config({
    workspaceMount: { hostPath: "/Users/me/project", containerPath: "/workspace" },
  })

  it("rebases a host path onto the mount", () => {
    expect(containerPathFor(mounted, "/Users/me/project/src/a.ts")).toBe("/workspace/src/a.ts")
  })

  it("maps the mount root itself", () => {
    expect(containerPathFor(mounted, "/Users/me/project")).toBe("/workspace")
  })

  it("returns null outside the mount rather than guessing", () => {
    // Guessing a container path for an unmounted host path would write
    // somewhere the caller never named.
    expect(containerPathFor(mounted, "/etc/passwd")).toBeNull()
    expect(containerPathFor(config(), "/Users/me/project/a.ts")).toBeNull()
  })

  it("does not treat a sibling directory as inside the mount", () => {
    expect(containerPathFor(mounted, "/Users/me/project-other/a.ts")).toBeNull()
  })

  it("refuses readable paths and cwd outside the workspace mount (SC08)", () => {
    const mounted: DockerSandboxConfig = {
      image: "alpine:3.20",
      host: "127.0.0.1",
      port: 2375,
      containerId: "cid-1",
      networkMode: "none",
      cpus: "1.5",
      memoryMb: 512,
      workspaceMount: { hostPath: "/Users/me/project", containerPath: "/workspace" },
    }
    const baseReq = {
      cwd: "/Users/me/project",
      readable: ["/Users/me/project"],
      writable: ["/Users/me/project"],
      targetFiles: [],
      network: "off" as const,
      networkHosts: [],
      maxCpuSeconds: 10,
      maxMemoryMb: 512,
    }
    expect(attestDockerPolicy(mounted, baseReq, "/Users/me/project/sub").attested).toBe(true)
    expect(
      attestDockerPolicy(mounted, { ...baseReq, readable: ["/etc/passwd"] }, "/Users/me/project")
        .attested
    ).toBe(false)
    expect(attestDockerPolicy(mounted, baseReq, "/Users/me/other").attested).toBe(false)
  })
})

describe("docker unit conversions", () => {
  it("converts cpus to the nano-cpus docker reports", () => {
    // Verified against a real container: `--cpus 1.5` inspects as 1500000000.
    expect(nanoCpusFor("1.5")).toBe(1_500_000_000)
    expect(nanoCpusFor(undefined)).toBe(0)
    expect(nanoCpusFor("0")).toBe(0)
    expect(nanoCpusFor("not-a-number")).toBe(0)
  })

  it("converts MiB to the bytes docker reports", () => {
    // Verified against a real container: `--memory 512m` inspects as 536870912.
    expect(memoryBytesFor(512)).toBe(536_870_912)
    expect(memoryBytesFor(undefined)).toBe(0)
    expect(memoryBytesFor(0)).toBe(0)
  })
})
