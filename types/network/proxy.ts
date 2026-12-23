/**
 * Moved to `@cognia/plugin-contract`, which owns the plugin contract types.
 * This re-export keeps host imports of `@/types/network/proxy` working.
 */
export * from "@cognia/plugin-contract/types/network/proxy"

import type {
  ProxyCandidate,
  ProxyCandidateSource,
  ProxyClientId,
  ProxyRuntimeStatus,
  ProxyTestResult,
} from "@cognia/plugin-contract/types/network/proxy"

/** Host-extended proxy client ids beyond the frozen plugin-contract union (N2). */
export type ExtendedProxyClientId =
  ProxyClientId | "clashx" | "surge" | "sing-box" | "hiddify" | "nekoray" | "proxyman"

/** Host-extended evidence layer union including OS system proxy & boot ENV (N2). */
export type ExtendedProxyCandidateSource = ProxyCandidateSource | "system" | "env"

export interface ExtendedProxyCandidate extends Omit<ProxyCandidate, "client" | "source"> {
  client?: ExtendedProxyClientId
  source?: ExtendedProxyCandidateSource
}

export interface SystemProxyEndpoint {
  host: string
  port: number
}

export type SystemProxySource =
  "macos-scutil" | "windows-registry" | "linux-gsettings" | "env" | "none"

export interface SystemProxySnapshot {
  source: SystemProxySource
  enabled: boolean
  http?: SystemProxyEndpoint
  https?: SystemProxyEndpoint
  socks?: SystemProxyEndpoint
  pacUrl?: string
  bypass: string[]
}

export type ProxyTestReachability =
  "reachable" | "auth-required" | "proxy-auth-required" | "http-error" | "transport-failed"

export interface ExtendedProxyTestResult extends ProxyTestResult {
  reachability?: ProxyTestReachability
  /** Stages of a separate connection to the target, not parts of `latencyMs`. */
  dnsMs?: number
  tcpMs?: number
  tlsMs?: number
}

/**
 * A long-lived process that carries the proxy policy in its environment
 * (`cognia_net::proxy_config::application::OwnerKind`). Host-only: plugins do
 * not see `proxy_get_active`, so this stays out of the plugin contract.
 */
export type ProxyOwnerKind = "agent-runtime" | "background-job" | "plugin-process"

/** One live owner and whether it runs on the published policy revision. */
export interface ProxyOwnerApplication {
  owner: ProxyOwnerKind
  /**
   * How a new policy reaches it. Always through a new process: one the Host can
   * start in its place, or the next one somebody starts.
   */
  update: "process-restart" | "next-start"
  /** Opaque revision label it was started with. */
  appliedRevision: string
  state: "current" | "restart-pending"
}

/**
 * `proxy_get_active`. Every field past {@link ProxyRuntimeStatus} is absent
 * on an older Host; absent means unknown, never "all current".
 */
export interface ProxyActiveStatus extends ProxyRuntimeStatus {
  /** Opaque label of the published policy, bound to this Host process. */
  revision?: string
  downloadPolicyVersion?: number
  requestAdmissionVersion?: number
  applications?: ProxyOwnerApplication[]
}
