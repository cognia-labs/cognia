/**
 * Moved to `@cognia/plugin-contract`, which owns the plugin contract.
 * This re-export keeps host imports of `@/lib/perf/backend/types` working,
 * alongside additive host-side extensions to `SystemDetails` (S7).
 */
export * from "@cognia/plugin-contract/lib/perf/backend/types"

import type { SystemDetails as ContractSystemDetails } from "@cognia/plugin-contract/lib/perf/backend/types"

export interface SystemDiskInfo {
  mountPoint: string
  name?: string | null
  fsType?: string | null
  totalBytes: number
  availableBytes: number
  isDataDirDisk?: boolean
}

export interface SystemGpuInfo {
  name: string
  vendor?: string | null
  vramBytes?: number | null
  backend?: string | null
}

export interface SystemPowerInfo {
  onAcPower?: boolean | null
  batteryLevel?: number | null
  charging?: boolean | null
}

/**
 * Host-extended `SystemDetails` carrying additive S7 fields returned by the
 * upgraded Rust (`crash::system_info::gather_extended`) and Node
 * (`nodeSystemDetails`) collectors. Older hosts omit these fields safely.
 */
export interface SystemDetails extends ContractSystemDetails {
  swapTotalBytes?: number | null
  swapUsedBytes?: number | null
  uptimeSec?: number | null
  disks?: SystemDiskInfo[]
  gpus?: SystemGpuInfo[]
  power?: SystemPowerInfo | null
  loadAvg?: [number, number, number] | null
}
