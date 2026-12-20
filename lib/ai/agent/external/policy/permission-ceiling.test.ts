import {
  buildDeclaredCapabilityProfile,
  negotiateCapabilityProfile,
} from "../capability/capability-profile"
import {
  attestsExternalPermissionMode,
  enforceExternalPermissionCeiling,
} from "./permission-ceiling"
import type { ExternalAgentProtocol } from "@cognia/plugin-contract/types/agent/external-agent"

describe("external hard permission ceilings", () => {
  it("meets a workflow MCP id with a named session ceiling without dropping github", () => {
    const result = enforceExternalPermissionCeiling(
      {
        permissionMode: "default",
        inheritedRunAuthority: { schemaVersion: 1, mcpServers: { only: ["mcp_x"] } },
        nativePolicy: { mcpServers: { only: ["github"] } },
        permissionCeiling: { permissionMode: "default", mcpServers: [{ name: "github" }] },
      },
      "pi-rpc",
      { permissionModes: ["default"] }
    )
    expect(result?.inheritedRunAuthority?.mcpServers?.only).toEqual(["mcp_x"])
    expect(result?.nativePolicy?.mcpServers?.only).toEqual(["github"])
  })
  it("accepts advertised plan mode but never assumes unknown capabilities support it", () => {
    expect(attestsExternalPermissionMode("acp", { permissionModes: ["plan"] }, "plan")).toBe(true)
    expect(attestsExternalPermissionMode("acp", undefined, "plan")).toBe(false)
    expect(attestsExternalPermissionMode("http", { permissionModes: ["plan"] }, "plan")).toBe(false)
    expect(attestsExternalPermissionMode("custom", { permissionModes: ["plan"] }, "plan")).toBe(
      false
    )
  })

  // A contributed adapter reports its own protocol id at runtime, outside the
  // shipped union, which is exactly the case this branch must refuse to trust.
  it.each(["custom", "plugin:agent"] as ExternalAgentProtocol[])(
    "accepts %s only with a live mode list and negotiated setter",
    (protocol) => {
      const profile = negotiateCapabilityProfile({
        protocol,
        adapter: { setSessionMode: () => undefined },
        liveFacts: {},
      })
      expect(
        attestsExternalPermissionMode(protocol, { permissionModes: ["plan"] }, "plan", profile)
      ).toBe(true)
      expect(attestsExternalPermissionMode(protocol, undefined, "plan", profile)).toBe(false)
      const noSetter = negotiateCapabilityProfile({ protocol, adapter: {}, liveFacts: {} })
      expect(
        attestsExternalPermissionMode(protocol, { permissionModes: ["plan"] }, "plan", noSetter)
      ).toBe(false)
    }
  )

  it("uses shipped adapter evidence for cold Codex and Pi without trusting user claims", () => {
    for (const protocol of ["codex-app-server", "pi-rpc"] as const) {
      const profile = buildDeclaredCapabilityProfile({ protocol })
      expect(attestsExternalPermissionMode(protocol, undefined, "plan", profile)).toBe(true)
      expect(
        attestsExternalPermissionMode(protocol, { permissionModes: ["default"] }, "plan", profile)
      ).toBe(false)
      const denied = buildDeclaredCapabilityProfile({
        protocol,
        userDeclared: { "permissions.set-mode": "unsupported" },
      })
      expect(attestsExternalPermissionMode(protocol, undefined, "plan", denied)).toBe(false)
    }
  })

  it("clamps both caller and configured permissions to the hard ceiling", () => {
    const caps = { permissionModes: ["plan", "default", "bypassPermissions"] as const }
    expect(
      enforceExternalPermissionCeiling(
        {
          permissionMode: "bypassPermissions",
          permissionCeiling: { permissionMode: "plan" },
        },
        "acp",
        { permissionModes: [...caps.permissionModes] },
        "bypassPermissions"
      )?.permissionMode
    ).toBe("plan")
    expect(
      enforceExternalPermissionCeiling(
        {
          permissionCeiling: { permissionMode: "default" },
        },
        "acp",
        { permissionModes: [...caps.permissionModes] },
        "bypassPermissions"
      )?.permissionMode
    ).toBe("default")
  })

  it.each([{ allowedTools: [] }, { disallowedTools: ["Write"] }, { mcpServers: [] }])(
    "refuses unsupported hard dimensions rather than treating them as preapprovals: %j",
    (restriction) => {
      expect(() =>
        enforceExternalPermissionCeiling(
          {
            permissionCeiling: { permissionMode: "plan", ...restriction },
          },
          "acp",
          { permissionModes: ["plan"] }
        )
      ).toThrow("unsupported_authority: acp:")
    }
  )

  it("leaves ordinary executions unchanged and rejects unattested hard plans", () => {
    const options = { permissionMode: "default" as const }
    expect(enforceExternalPermissionCeiling(options, "http", undefined)).toBe(options)
    expect(() =>
      enforceExternalPermissionCeiling(
        {
          permissionCeiling: { permissionMode: "plan" },
        },
        "http",
        undefined
      )
    ).toThrow("cannot enforce")
  })
})

it("translates an inherited Pi tool ceiling instead of treating it as preapproval", () => {
  const out = enforceExternalPermissionCeiling(
    {
      permissionMode: "bypassPermissions",
      permissionCeiling: {
        permissionMode: "plan",
        allowedTools: ["read"],
        disallowedTools: ["bash"],
      },
    },
    "pi-rpc",
    { permissionModes: ["plan"] }
  )
  expect(out).toMatchObject({
    permissionMode: "plan",
    nativePolicy: { tools: { allow: ["read"], deny: ["bash"] } },
  })
})

it("keeps projected-only denies for broker visibility withholding", () => {
  const deny = ["mcp__cognia-tools__*", "mcp__cognia-plugin-tools__*"]
  const result = enforceExternalPermissionCeiling(
    {
      permissionMode: "plan",
      permissionCeiling: { permissionMode: "plan", disallowedTools: deny },
    },
    "acp",
    { permissionModes: ["plan"] }
  )
  expect(result?.permissionCeiling?.disallowedTools).toEqual(deny)
})

it("enforces maxTurnsCeiling on countable protocols and refuses uncountable protocols (F05)", () => {
  const ok = enforceExternalPermissionCeiling({ maxSteps: 10, maxTurnsCeiling: 3 }, "acp", {
    permissionModes: ["default"],
  })
  expect(ok?.inheritedRunAuthority?.maxTurns).toBe(3)
  expect(ok?.maxSteps).toBe(3)

  expect(() => enforceExternalPermissionCeiling({ maxTurnsCeiling: 3 }, "a2a", undefined)).toThrow(
    "unsupported_authority: a2a: maxTurns"
  )
})

it("enforces deny-all allowedTools:[] without an explicit mode on pi-rpc and refuses acp (F04)", () => {
  const ok = enforceExternalPermissionCeiling(
    { permissionCeiling: { allowedTools: [] } },
    "pi-rpc",
    undefined
  )
  expect(ok?.nativePolicy?.tools?.allow).toEqual([])
  expect(() =>
    enforceExternalPermissionCeiling({ permissionCeiling: { allowedTools: [] } }, "acp", undefined)
  ).toThrow("unsupported_authority: acp: tools.native")
})
