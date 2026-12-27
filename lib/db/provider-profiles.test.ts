// Provider Profile Store accessors — derived-set replacement, CAS version
// bumps, legacy lookups, and redacted export/import against real Dexie over
// fake-indexeddb.

import type { DerivedProfiles } from "@cognia/provider-types/profile-migration"

import {
  exportStoredProfilesRedacted,
  getProfileMeta,
  listDeploymentProfiles,
  listProviderProfiles,
  listTransportProfiles,
  putDerivedProfiles,
} from "./provider-profiles"
import { createDbTestFixture } from "./test-fixture"

function derivedFixture(suffix = ""): DerivedProfiles {
  return {
    providerProfiles: [
      { id: "zhipu", displayName: `Zhipu${suffix}`, deploymentRefs: ["glm-anthropic"] },
    ],
    deploymentProfiles: [
      {
        id: "glm-anthropic",
        providerRef: "zhipu",
        endpoint: "https://open.bigmodel.cn/api/anthropic",
        transportProfileRef: "tp-anthropic-x-api-key",
        credentialProfileRef: { kind: "legacy-provider-settings", providerId: "glm-anthropic" },
        models: [{ id: "glm-4.6" }],
        legacyProviderId: "glm-anthropic",
        enabled: true,
      },
    ],
    transportProfiles: [
      { id: "tp-anthropic-x-api-key", protocol: "anthropic", auth: { scheme: "x-api-key" } },
    ],
    legacyAliases: { "glm-anthropic": "glm-anthropic" },
  }
}

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
})
afterAll(dbFixture.dispose)

describe("putDerivedProfiles", () => {
  it("replaces the document set wholesale and bumps profileVersion monotonically", async () => {
    // Fresh installs skip Dexie upgrade hooks, so meta is absent until the
    // first derived write (missing row reads as version 0).
    expect(await getProfileMeta()).toBeUndefined()

    const v1 = await putDerivedProfiles(derivedFixture())
    expect(v1).toBe(1)
    expect((await listProviderProfiles()).map((p) => p.id)).toEqual(["zhipu"])
    expect((await listDeploymentProfiles()).map((p) => p.providerRef)).toEqual(["zhipu"])

    // A second write with fewer rows CLEARS what the derivation dropped.
    const next = derivedFixture(" v2")
    next.transportProfiles = []
    const v2 = await putDerivedProfiles(next)
    expect(v2).toBe(2)
    expect(await listTransportProfiles()).toEqual([])
    expect((await listProviderProfiles())[0].displayName).toBe("Zhipu v2")
    expect((await getProfileMeta())?.profileVersion).toBe(2)
  })
})

describe("export", () => {
  it("exports a redacted payload", async () => {
    await putDerivedProfiles(derivedFixture())
    const exported = await exportStoredProfilesRedacted()
    expect(exported.profileVersion).toBe(1)
    expect(exported.legacyAliases).toEqual({ "glm-anthropic": "glm-anthropic" })
    expect(JSON.stringify(exported).toLowerCase()).not.toContain('"apikey"')
  })
})
