import { crushManifest, CRUSH_CAPABILITIES } from "./manifest"
it("declares its real protocol and unsupported MCP without a runtime import", () => {
  expect(crushManifest.protocols?.[0]?.protocol).toBe("crush-http")
  expect(crushManifest.runtimes?.[0]).toMatchObject({
    supportedRange: ">=0.98.2 <1.1.0",
    certifiedVersions: [],
  })
  expect(CRUSH_CAPABILITIES.protocols?.["crush-http"]?.capabilities.mcp?.level).toBe("unsupported")
})
