"use client"

/**
 * Owner-managed SSH profiles stored on a remote/headless Cognia Host (D1.4).
 *
 * Strictly separates remote Host SSH profile namespaces (`host:<hostId>:<id>`)
 * from this desktop's local `ssh-N` profile namespace so driving a remote Host
 * can inspect and manage its intranet SSH profiles without ever colliding with
 * or overwriting desktop profiles.
 */

import { openRemoteHostTarget, type RemoteHostTargetDeps } from "@/lib/remote-host/target-transport"
import type { SshAuthMethod, SshHostProfile } from "./ssh-profiles"

export interface HostSshJumpHopRecord {
  host: string
  port: number
  username: string
  authMethod: SshAuthMethod
  credentialRef?: string
  privateKeyPath?: string
}

export interface HostSshProfileRecord {
  id: string
  name: string
  host: string
  port: number
  username: string
  authMethod: SshAuthMethod
  privateKeyPath?: string
  credentialRef?: string
  jumpChain?: HostSshJumpHopRecord[]
  proxyCommand?: string
  updatedAt?: number
}

/**
 * Build a collision-free identifier for an SSH profile stored on a specific
 * remote Cognia Host (D1.4).
 */
export function hostScopedSshProfileId(hostId: string, localId: string): string {
  const cleanHost = hostId.trim().replace(/[^a-zA-Z0-9._-]/g, "_")
  const cleanLocal = localId.trim().replace(/[^a-zA-Z0-9._:-]/g, "_")
  if (!cleanHost || !cleanLocal) {
    throw new Error("Both hostId and profile id are required")
  }
  const prefix = `host:${cleanHost}:`
  return cleanLocal.startsWith(prefix) ? cleanLocal : `${prefix}${cleanLocal}`
}

/** Convert a remote Host record into a read/dial-ready `SshHostProfile` carrying its explicit `hostScope`. */
export function hostRecordToSshProfile(
  hostId: string,
  record: HostSshProfileRecord
): SshHostProfile {
  return {
    id: record.id,
    name: record.name,
    host: record.host,
    port: record.port,
    username: record.username,
    authMethod: record.authMethod,
    ...(record.privateKeyPath ? { privateKeyPath: record.privateKeyPath } : {}),
    ...(record.credentialRef ? { credentialRef: record.credentialRef } : {}),
    ...(record.proxyCommand ? { proxyCommand: record.proxyCommand } : {}),
    hostScope: hostId,
  }
}

export async function listRemoteHostSshProfiles(
  hostRef: string,
  deps?: RemoteHostTargetDeps
): Promise<HostSshProfileRecord[]> {
  const target = await openRemoteHostTarget(hostRef, deps)
  try {
    return await target.transport.call<HostSshProfileRecord[]>("ssh_host_profiles_list", {})
  } finally {
    target.close()
  }
}

export async function upsertRemoteHostSshProfile(
  hostRef: string,
  profile: HostSshProfileRecord,
  deps?: RemoteHostTargetDeps
): Promise<HostSshProfileRecord> {
  const target = await openRemoteHostTarget(hostRef, deps)
  try {
    return await target.transport.call<HostSshProfileRecord>("ssh_host_profiles_upsert", {
      profile,
    })
  } finally {
    target.close()
  }
}

export async function deleteRemoteHostSshProfile(
  hostRef: string,
  id: string,
  deps?: RemoteHostTargetDeps
): Promise<boolean> {
  const target = await openRemoteHostTarget(hostRef, deps)
  try {
    const res = await target.transport.call<{ removed: boolean }>("ssh_host_profiles_delete", {
      id,
    })
    return res.removed === true
  } finally {
    target.close()
  }
}
