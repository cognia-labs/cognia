/**
 * @jest-environment node
 */

import { PERF_WIRE_VERSION, type SystemDetails } from "./types"

describe("lib/perf/backend/types", () => {
  it("re-exports contract constants and accepts host-extended SystemDetails fields (S7)", () => {
    expect(PERF_WIRE_VERSION).toBe(1)
    const sample: SystemDetails = {
      os: "macOS",
      osVersion: "15.3.1",
      kernelVersion: "24.3.0",
      arch: "aarch64",
      family: "unix",
      hostname: "host",
      cpu: "Apple M3 Max",
      cpuCount: 14,
      totalMemoryBytes: 36 * 1024 ** 3,
      usedMemoryBytes: 24 * 1024 ** 3,
      swapTotalBytes: 2 * 1024 ** 3,
      swapUsedBytes: 512 * 1024 ** 2,
      uptimeSec: 3600,
      disks: [{ mountPoint: "/", totalBytes: 1000, availableBytes: 200, isDataDirDisk: true }],
      gpus: [{ name: "Apple M3 Max", backend: "metal" }],
      power: { onAcPower: true, batteryLevel: 0.9, charging: true },
      loadAvg: [1.1, 0.9, 0.8],
      appVersion: "0.2.0",
      tauriVersion: "2.5.1",
      profile: "release",
      enabledFeatures: [],
    }
    expect(sample.disks?.[0]?.isDataDirDisk).toBe(true)
    expect(sample.gpus?.[0]?.backend).toBe("metal")
    expect(sample.power?.onAcPower).toBe(true)
  })
})
