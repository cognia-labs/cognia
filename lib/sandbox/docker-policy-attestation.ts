/**
 * Attest a per-call policy request against the container a machine actually
 * got (ADR-0020 remote-target).
 *
 * Docker fixes network mode, the cpu ceiling, the memory ceiling and the set
 * of visible host paths when the container is created. `docker exec` cannot
 * tighten any of them for a single command. So a request that asks for
 * something stricter than the container was built with has exactly two honest
 * outcomes, and running it anyway is not one of them: it would execute under a
 * weaker confinement than the caller believes it obtained, which is precisely
 * the failure the sandbox exists to prevent.
 *
 * This module therefore only ever answers "the container already satisfies
 * this" or "it does not, and here is which part". The caller refuses on the
 * second answer. The same shape as the e2b microvm tier, which stamps a
 * ceiling onto the payload and lets its adapter raise `policy-not-attested`.
 */

import type { MicrovmRequest } from "@cognia/plugin-sdk/api/sandbox"
import type {
  DockerSandboxConfig,
  E2bSandboxConfig,
} from "@cognia/plugin-contract/types/sandbox/index"
import { isPathUnderRoot } from "./policy-bridge"

export type SandboxAttestationFailure =
  | "network-not-confined"
  | "cpu-not-capped"
  | "memory-not-capped"
  | "memory-exceeds-limit"
  | "no-workspace-mount"
  | "path-outside-workspace"

export interface SandboxAttestation {
  attested: boolean
  /** Every unmet part, so the operator sees the whole gap in one refusal. */
  failures: SandboxAttestationFailure[]
  /** Operator-facing explanation. Empty when attested. */
  reason: string
}

const ATTESTED: SandboxAttestation = Object.freeze({
  attested: true,
  failures: [],
  reason: "",
})

/** One nano-cpu is a billionth of a cpu. Docker's `--cpus` unit on the wire. */
const NANO_CPUS_PER_CPU = 1_000_000_000
const BYTES_PER_MIB = 1024 * 1024

function explanations(subject: string, root: string): Record<SandboxAttestationFailure, string> {
  return {
    "network-not-confined": `the request needs network off or allowlist confinement the ${subject} cannot attest`,
    "cpu-not-capped": `the request needs a cpu ceiling the ${subject} was not created with`,
    "memory-not-capped": `the request needs a memory ceiling the ${subject} was not created with`,
    "memory-exceeds-limit": `the ${subject} memory limit is higher than the request allows`,
    "no-workspace-mount": `the request names writable paths, but no host directory is mounted into the ${subject}`,
    "path-outside-workspace": `the request names a path outside ${root}`,
  }
}

/** Shared report construction keeps both fixed-confinement tiers honest. */
function attestFixedPolicy(
  request: Partial<MicrovmRequest>,
  confinement: {
    subject: string
    network: boolean
    cpu: boolean
    memory: boolean
    /** Actual fixed memory cap in MiB, used to refuse a container/VM larger than requested (X14). */
    memoryMb?: number
    root?: string
    paths: string[]
    platform?: string
  }
): SandboxAttestation {
  const failures: SandboxAttestationFailure[] = []
  if (request.network !== "on" && !confinement.network) failures.push("network-not-confined")
  if ((request.maxCpuSeconds ?? 0) > 0 && !confinement.cpu) failures.push("cpu-not-capped")
  if ((request.maxMemoryMb ?? 0) > 0) {
    if (!confinement.memory) {
      failures.push("memory-not-capped")
    } else if (confinement.memoryMb !== undefined && confinement.memoryMb > request.maxMemoryMb!) {
      failures.push("memory-exceeds-limit")
    }
  }
  if (confinement.paths.length) {
    if (!confinement.root) failures.push("no-workspace-mount")
    else if (
      !confinement.paths.every((path) =>
        isPathUnderRoot(path, confinement.root!, confinement.platform)
      )
    )
      failures.push("path-outside-workspace")
  }
  if (!failures.length) return ATTESTED
  const reasons = explanations(
    confinement.subject,
    confinement.subject === "container"
      ? "the directory mounted into the container"
      : "the workload home /home/cua"
  )
  return Object.freeze({
    attested: false,
    failures,
    reason: `The ${confinement.subject} cannot attest this request: ${failures
      .map((failure) => reasons[failure])
      .join("; ")}.`,
  })
}

/** Safe Host configuration summary fields carried by a managed binding. */
export interface ManagedDesktopPolicyShape {
  cpuCount?: number
  memoryMb?: number
}

/** Recipe-8 qualification proves the workload home boundary and network off.
 * VM shape is fixed at template creation; as for Docker, any known cap meets
 * a request for a cap. An absent legacy projection never attests one.
 */
export function attestManagedPolicy(
  config: ManagedDesktopPolicyShape & Partial<Pick<E2bSandboxConfig, "providerConfigId">>,
  request: Partial<MicrovmRequest>,
  cwd = "/home/cua"
): SandboxAttestation {
  return attestFixedPolicy(request, {
    subject: "managed desktop",
    network: request.network !== "allowlist",
    cpu: Number.isFinite(config.cpuCount) && (config.cpuCount ?? 0) > 0,
    memory: Number.isFinite(config.memoryMb) && (config.memoryMb ?? 0) > 0,
    memoryMb: config.memoryMb,
    root: "/home/cua",
    platform: "linux",
    paths: [
      ...(request.writable ?? []),
      ...(request.readable ?? []),
      ...(request.targetFiles ?? []),
      cwd,
    ],
  })
}

/**
 * Does the container this row describes already satisfy `request`?
 *
 * `cpus` is the string Docker was given (`"1.5"`). It is compared against the
 * request's `maxCpuSeconds`, which is a ceiling on cpu-seconds rather than on
 * parallelism, so any positive CPU cap attests `maxCpuSeconds`. Memory is
 * directly comparable in MiB and refuses a container whose fixed ceiling
 * exceeds `request.maxMemoryMb` (X14).
 */
export function attestDockerPolicy(
  config: DockerSandboxConfig,
  request: MicrovmRequest,
  cwd?: string
): SandboxAttestation {
  // "off" is the only network setting a container can be built to guarantee.
  // "allowlist" cannot be honoured by a container flag at all, so it is
  // treated as a confinement the container does not provide rather than
  // silently downgraded to "off" or to "on".
  return attestFixedPolicy(request, {
    subject: "container",
    network: networkIsConfined(config.networkMode),
    cpu: hasCpuCeiling(config),
    memory: hasMemoryCeiling(config),
    memoryMb: config.memoryMb,
    root: config.workspaceMount?.hostPath,
    paths: [
      ...request.readable,
      ...request.writable,
      ...request.targetFiles,
      ...(cwd ? [cwd] : []),
    ],
  })
}

/** Only `none` isolates the container from the network. */
function networkIsConfined(networkMode: string | undefined): boolean {
  return networkMode === "none"
}

function hasCpuCeiling(config: DockerSandboxConfig): boolean {
  const parsed = Number.parseFloat(config.cpus ?? "")
  return Number.isFinite(parsed) && parsed > 0
}

function hasMemoryCeiling(config: DockerSandboxConfig): boolean {
  return typeof config.memoryMb === "number" && config.memoryMb > 0
}

/**
 * Translate a host path to its path inside the container.
 *
 * Returns null when the path is not under the mount, which is a refusal rather
 * than a fallback: guessing a container path for an unmounted host path would
 * write somewhere the caller never named.
 */
export function containerPathFor(config: DockerSandboxConfig, hostPath: string): string | null {
  const mount = config.workspaceMount
  if (!mount || !isPathUnderRoot(hostPath, mount.hostPath)) return null
  const suffix = hostPath.slice(mount.hostPath.replace(/[\\/]+$/, "").length)
  const normalized = suffix.replace(/\\/g, "/")
  const base = mount.containerPath.replace(/\/+$/, "")
  if (normalized === "") return base
  return `${base}${normalized.startsWith("/") ? "" : "/"}${normalized}`
}

/** What Docker reports for a cpu ceiling, so an inspect result can be compared. */
export function nanoCpusFor(cpus: string | undefined): number {
  const parsed = Number.parseFloat(cpus ?? "")
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed * NANO_CPUS_PER_CPU) : 0
}

/** What Docker reports for a memory ceiling, in bytes. */
export function memoryBytesFor(memoryMb: number | undefined): number {
  return typeof memoryMb === "number" && memoryMb > 0 ? memoryMb * BYTES_PER_MIB : 0
}
