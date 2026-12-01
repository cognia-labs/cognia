/**
 * Persisted SSH host metadata and the secret-free request passed to Rust.
 *
 * Passwords and private-key passphrases never belong in this shape. The
 * optional `credentialRef` points at the `cognia-ssh` OS-keyring namespace.
 */

/**
 * `agent` delegates the signature to a running `ssh-agent`, so it needs neither
 * a `credentialRef` nor a `privateKeyPath` — the agent holds the key material
 * and never surrenders it.
 */
export type SshAuthMethod = "password" | "privateKey" | "agent"

/**
 * Which Host owns and dials an SSH profile (D1.4).
 *
 * - `"local"` (or omitted): owned by this desktop's local terminal host and
 *   keyring; never misrouted to an active remote Cognia Host.
 * - Any other non-empty string: explicit remote Cognia Host id that owns the
 *   profile and dials outbound from that Host (e.g. intranet bastion scenarios).
 */
export type SshHostScope = "local" | (string & {})

export function isLocalSshHostScope(scope?: string | null): boolean {
  const trimmed = scope?.trim()
  return !trimmed || trimmed === "local"
}

export function sshHostScopeOf(profile?: Pick<SshHostProfile, "hostScope"> | null): SshHostScope {
  const trimmed = profile?.hostScope?.trim()
  return trimmed && trimmed.length > 0 ? trimmed : "local"
}

/**
 * Every tunnel this app opens binds the loopback interface, on both ends.
 *
 * A forward reachable from the LAN turns one trusted machine into an open relay
 * for the other, so the address is a constant rather than a setting: there is no
 * shape a user could persist that would widen it. See ADR-0082 §8 (SSH
 * forwarding amendment).
 */
export const FORWARD_BIND_ADDRESS = "127.0.0.1"

/**
 * A local forward (`-L`): this machine listens, the server dials out.
 *
 * `enabled` is required and read as a plain boolean, so a rule persisted before
 * the field existed (or truncated by a partial write) reads as `false` and stays
 * shut. Both directions fail closed the same way.
 */
export interface LocalForward {
  id: string
  localPort: number
  /** Resolved by the SSH server, not by this machine. */
  remoteHost: string
  remotePort: number
  enabled: boolean
}

/** A remote forward (`-R`): the server listens, this machine dials out. */
export interface RemoteForward {
  id: string
  remotePort: number
  localHost: string
  localPort: number
  enabled: boolean
}

/** A dynamic SOCKS5 forward (`-D`): loopback-only `127.0.0.1` listener (D1.3). */
export interface DynamicForward {
  id: string
  localPort: number
  enabled: boolean
}

/** Built-in `russh` engine (default) or opt-in Desktop System OpenSSH (D1.3). */
export type SshTransportKind = "russh" | "openssh"

/**
 * One hop of a resolved jump chain, ordered outermost first.
 *
 * The renderer resolves profile ids into hops because ids are a renderer-side
 * concept; the native side only ever sees addresses and the keyring references
 * that unlock them. Each hop authenticates and is TOFU-verified in its own
 * right — a bastion is a server you trust separately, not a transparent pipe.
 */
export interface SshJumpHop {
  host: string
  port: number
  username: string
  authMethod: SshAuthMethod
  credentialRef?: string
  privateKeyPath?: string
}

export interface SshHostProfile {
  id: string
  name: string
  host: string
  port: number
  username: string
  authMethod: SshAuthMethod
  privateKeyPath?: string
  credentialRef?: string
  /** Which Host owns and dials this profile (`"local"` by default). */
  hostScope?: SshHostScope
  /** Id of another profile to reach this host through. */
  jumpHostId?: string | null
  localForwards?: LocalForward[]
  remoteForwards?: RemoteForward[]
  /** Dynamic SOCKS5 forwards (`-D`, loopback-only `127.0.0.1`, D1.3). */
  dynamicForwards?: DynamicForward[]
  /** Optional OpenSSH `ProxyCommand` supporting `%h`, `%p`, `%%` (D1.3). */
  proxyCommand?: string
  /** Transport engine: `"russh"` (default) or opt-in Desktop `"openssh"` (D1.3). */
  transport?: SshTransportKind
}

export type SshHostKeyTrustPolicy = "strict" | "autoLearn"

export interface SshConnectRequest {
  host: string
  port: number
  username: string
  authMethod: SshAuthMethod
  credentialRef?: string
  privateKeyPath?: string
  rows: number
  cols: number
  projectId?: string
  profileId: string
  displayName: string
  jumpChain?: SshJumpHop[]
  localForwards?: LocalForward[]
  remoteForwards?: RemoteForward[]
  dynamicForwards?: DynamicForward[]
  proxyCommand?: string
  transport?: SshTransportKind
  /** Transient 2FA/OTP response for `keyboard-interactive` (never persisted). */
  otpCode?: string
  /**
   * Pre-auth TOFU policy. Defaults to `"strict"` on desktop interactive
   * launches so unknown server keys prompt the user before credentials leave
   * the machine.
   */
  hostKeyTrustPolicy?: SshHostKeyTrustPolicy
  /** Exact SHA-256 fingerprint the user explicitly approved for first-time trust. */
  acceptHostKeyFingerprint?: string
  /** Opt-in remote OSC 633 shell integration (disabled by default to avoid blind PTY stdin eval). */
  enableShellIntegration?: boolean
}

export type SshHostValidationField = "name" | "host" | "port" | "username" | "privateKeyPath"

export function validateSshHostProfile(profile: SshHostProfile): SshHostValidationField | null {
  if (!profile.name.trim()) return "name"
  if (!profile.host.trim() || /\s/.test(profile.host)) return "host"
  if (!Number.isInteger(profile.port) || profile.port < 1 || profile.port > 65_535) return "port"
  if (!profile.username.trim() || /\s/.test(profile.username)) return "username"
  if (profile.authMethod === "privateKey" && !profile.privateKeyPath?.trim()) {
    return "privateKeyPath"
  }
  return null
}

export function sshHostToConnectRequest(
  profile: SshHostProfile,
  rows: number,
  cols: number,
  projectId?: string
): SshConnectRequest | null {
  if (validateSshHostProfile(profile)) return null
  return {
    host: profile.host.trim(),
    port: profile.port,
    username: profile.username.trim(),
    authMethod: profile.authMethod,
    credentialRef: profile.credentialRef,
    privateKeyPath: profile.privateKeyPath?.trim() || undefined,
    rows: Math.max(1, Math.floor(rows)),
    cols: Math.max(1, Math.floor(cols)),
    projectId,
    profileId: profile.id,
    displayName: profile.name.trim(),
  }
}

export function nextSshHostId(existing: readonly SshHostProfile[] | undefined): string {
  const used = new Set((existing ?? []).map((profile) => profile.id))
  let next = (existing?.length ?? 0) + 1
  while (used.has(`ssh-${next}`)) next += 1
  return `ssh-${next}`
}
