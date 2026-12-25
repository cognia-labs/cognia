import {
  buildLocalHostFeatureManifest,
  type HostFeatureManifest,
} from "@/lib/platform/host-feature-manifest"

import { hostOffersDiscovery } from "./host-support"

const manifest = (change: object = {}): HostFeatureManifest => ({
  ...buildLocalHostFeatureManifest({ platform: "tauri", deviceGrants: ["process.spawn"] }),
  ...change,
})

it("asks a Host that knows the command", () => {
  expect(hostOffersDiscovery(manifest())).toBe(true)
})

it("does not ask a Host that would refuse or not know it", () => {
  expect(hostOffersDiscovery(undefined)).toBe(false)
  const { "discovery.sources": _gone, ...features } = manifest().features
  expect(hostOffersDiscovery(manifest({ features }))).toBe(false)
  expect(hostOffersDiscovery(manifest({ personPartition: true }))).toBe(false)
  expect(hostOffersDiscovery(manifest({ deviceGrants: ["workspace.read"] }))).toBe(false)
})
