import type { AgentEnvBinding, AgentExecutionPolicy, Character } from "@cognia/agent-config-types"
import {
  AgentEnvironmentError,
  isValidAgentEnvName,
  mergeAgentEnvBindings,
  resolveAgentEnvironment,
  resolveAgentExecutionPolicy,
} from "./agent-profile-policy"

function character(overrides: Partial<Character> = {}): Character {
  return {
    id: "agent-1",
    name: "Agent",
    avatarColor: "#000",
    systemPrompt: "Help",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

describe("Agent execution policy", () => {
  const agentPolicy: AgentExecutionPolicy = {
    effort: "medium",
    maxTurns: 20,
    envBindings: [
      { name: "PLAIN", kind: "plain", value: "agent" },
      { name: "SECRET", kind: "secret", secretRef: "agent-1:SECRET" },
    ],
  }

  it("applies session overrides without mutating either source", () => {
    const sessionPolicy: AgentExecutionPolicy = {
      effort: "high",
      maxTurns: 8,
      envBindings: [
        { name: "PLAIN", kind: "plain", value: "session" },
        { name: "SESSION_ONLY", kind: "plain", value: "yes" },
      ],
    }

    expect(resolveAgentExecutionPolicy(agentPolicy, sessionPolicy)).toEqual({
      effort: "high",
      maxTurns: 8,
      envBindings: [
        { name: "SECRET", kind: "secret", secretRef: "agent-1:SECRET" },
        { name: "PLAIN", kind: "plain", value: "session" },
        { name: "SESSION_ONLY", kind: "plain", value: "yes" },
      ],
    })
    expect(agentPolicy.envBindings?.[0]).toEqual({ name: "PLAIN", kind: "plain", value: "agent" })
  })

  it.each([0, 101, 1.5])("rejects invalid maxTurns %p", (maxTurns) => {
    expect(() => resolveAgentExecutionPolicy({ maxTurns }, undefined)).toThrow(
      "maxTurns must be an integer between 1 and 100"
    )
  })
})

describe("Agent environment bindings", () => {
  it.each([
    ["API_TOKEN", true],
    ["_PRIVATE", true],
    ["9INVALID", false],
    ["BAD-NAME", false],
  ])("validates environment name %s", (name, expected) => {
    expect(isValidAgentEnvName(name)).toBe(expected)
  })

  it("deduplicates by name with later bindings winning", () => {
    const merged = mergeAgentEnvBindings(
      [{ name: "A", kind: "plain", value: "agent" }],
      [
        { name: "A", kind: "plain", value: "session" },
        { name: "B", kind: "plain", value: "two" },
      ]
    )
    expect(merged).toEqual([
      { name: "A", kind: "plain", value: "session" },
      { name: "B", kind: "plain", value: "two" },
    ])
  })

  it("resolves secrets only through the injected keyring reader", async () => {
    const bindings: AgentEnvBinding[] = [
      { name: "PUBLIC", kind: "plain", value: "visible" },
      { name: "TOKEN", kind: "secret", secretRef: "agent-1:TOKEN" },
    ]
    const readSecret = jest.fn(async () => "hidden")

    await expect(resolveAgentEnvironment(bindings, readSecret)).resolves.toEqual({
      PUBLIC: "visible",
      TOKEN: "hidden",
    })
    expect(readSecret).toHaveBeenCalledWith("agent-1:TOKEN")
  })

  it("fails closed with the variable name when a secret is missing", async () => {
    const bindings: AgentEnvBinding[] = [
      { name: "API_TOKEN", kind: "secret", secretRef: "agent-1:API_TOKEN" },
    ]

    await expect(resolveAgentEnvironment(bindings, async () => null)).rejects.toEqual(
      expect.objectContaining<Partial<AgentEnvironmentError>>({
        name: "AgentEnvironmentError",
        code: "secret_missing",
        variableName: "API_TOKEN",
      })
    )
  })

  it("rejects invalid environment names before reading any secret", async () => {
    const readSecret = jest.fn(async () => "hidden")
    await expect(
      resolveAgentEnvironment([{ name: "BAD-NAME", kind: "secret", secretRef: "ref" }], readSecret)
    ).rejects.toMatchObject({ code: "invalid_name", variableName: "BAD-NAME" })
    expect(readSecret).not.toHaveBeenCalled()
  })

  it("merges layered env in ProjectEnv < Character < Session order, strips hijack vars, and preserves opaque project secret refs (F13/F14)", async () => {
    const { isBlockedAgentEnvName, resolveLayeredRuntimeEnv } =
      await import("./agent-profile-policy")
    expect(isBlockedAgentEnvName("COGNIA_ENGINE_PROFILE")).toBe(true)
    expect(isBlockedAgentEnvName("LD_PRELOAD")).toBe(true)
    expect(isBlockedAgentEnvName("APP_ENV")).toBe(false)

    const resolved = await resolveLayeredRuntimeEnv({
      projectEnvironment: {
        variables: {
          SHARED: "from-project",
          PROJ_ONLY: "p",
          LD_PRELOAD: "/evil.so",
          COGNIA_ENGINE_PROFILE: "hijack",
        },
        keyringReferences: [
          { variable: "DB_SECRET", keyringRef: "db_secret" },
          { variable: "OVERRIDDEN_SECRET", keyringRef: "proj_secret" },
          { variable: "COGNIA_GATEWAY_TOKEN", keyringRef: "blocked" },
        ],
      },
      characterBindings: [
        { name: "SHARED", kind: "plain", value: "from-character" },
        { name: "CHAR_ONLY", kind: "plain", value: "c" },
        { name: "OVERRIDDEN_SECRET", kind: "plain", value: "char-override" },
      ],
      sessionBindings: [
        { name: "SHARED", kind: "plain", value: "from-session" },
        { name: "SESS_SECRET", kind: "secret", secretRef: "s:key" },
      ],
      readSecret: async (ref) => (ref === "s:key" ? "session-secret-val" : null),
    })

    expect(resolved.env).toEqual({
      PROJ_ONLY: "p",
      CHAR_ONLY: "c",
      OVERRIDDEN_SECRET: "char-override",
      SHARED: "from-session",
      SESS_SECRET: "session-secret-val",
    })
    expect(resolved.projectSecretRefs).toEqual([{ variable: "DB_SECRET", keyringRef: "db_secret" }])
  })
})
