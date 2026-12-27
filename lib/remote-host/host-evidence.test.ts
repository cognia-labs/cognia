import { isPlaceable } from "@/lib/placement/liveness"

import {
  HOST_BACKGROUND_LIVENESS_INTERVAL_MS,
  HOST_LIVENESS_INTERVAL_MS,
  hostEvidence,
  type HostEvidenceInput,
} from "./host-evidence"

const NOW = 10_000_000
const host = (overrides: Partial<HostEvidenceInput> = {}): HostEvidenceInput => ({
  id: "h1",
  connectionState: "disconnected",
  lastConnectedAt: NOW,
  lastProbe: { at: NOW, ok: true },
  ...overrides,
})

it("keeps a healthy host online between two probes, at either cadence", () => {
  const cases = [
    { evidence: hostEvidence(host(), null), every: HOST_BACKGROUND_LIVENESS_INTERVAL_MS },
    { evidence: hostEvidence(host(), "h1"), every: HOST_LIVENESS_INTERVAL_MS },
    { evidence: hostEvidence(host({ alwaysOn: true }), null), every: HOST_LIVENESS_INTERVAL_MS },
  ]
  for (const { evidence, every } of cases) {
    // A probe leaves up to one tick late and takes a moment to answer.
    expect(isPlaceable(evidence, NOW + every + 20_000)).toBe(true)
    expect(isPlaceable(evidence, NOW + 2 * every)).toBe(false)
  }
})

it("reports a miss only while nothing newer was heard", () => {
  const missed = { at: NOW + 5, ok: false }
  expect(hostEvidence(host({ lastProbe: missed }), null)).toMatchObject({
    online: false,
    missedAt: NOW + 5,
  })
  const since = hostEvidence(
    host({ connectionState: "ready", lastConnectedAt: NOW + 6, lastProbe: missed }),
    "h1"
  )
  expect(since).toMatchObject({ online: true, lastSeenAt: NOW + 6 })
  expect(since.missedAt).toBeUndefined()
})

it.each(["revoked", "versionMismatch"])("does not count on a host that is %s", (state) => {
  expect(hostEvidence(host({ connectionState: state }), null)).toMatchObject({
    online: false,
    refused: true,
  })
})

it("does not read a timestamp kept from an earlier session as presence", () => {
  expect(hostEvidence(host({ lastProbe: undefined }), null).online).toBe(false)
})
