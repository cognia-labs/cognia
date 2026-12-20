import { hasExplicitRuntimeCapabilityOverride } from "@cognia/plugin-contract/types/connectors/runtime-capability"
import { CONNECTOR_METADATA } from "./adapter-metadata"

describe("connector metadata against the runtime capability matrix", () => {
  it("every shipped (non-planned) platform has an explicit override entry", () => {
    for (const meta of CONNECTOR_METADATA) {
      if (meta.status === "planned") continue
      expect({
        platform: meta.type,
        explicit: hasExplicitRuntimeCapabilityOverride(meta.type),
      }).toEqual({ platform: meta.type, explicit: true })
    }
  })
})
