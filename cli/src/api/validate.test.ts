import { API_COMMANDS, findCommand } from "./catalog"
import {
  buildRequestBody,
  optionalFields,
  outputCoverage,
  parseDataFlag,
  requestTemplate,
  validateContract,
} from "./validate"
import { commandForWire, type ApiCommandEntry } from "./types"

function entry(overrides: Partial<ApiCommandEntry> = {}): ApiCommandEntry {
  return {
    name: "demo_command",
    group: "demo",
    action: "command",
    target: "execution",
    capability: "client.write",
    risk: "low",
    approval: "none",
    idempotency: "required",
    wires: ["internal"],
    bodyKind: "fields",
    flags: [
      { name: "id", flag: "id", type: "string", required: true },
      { name: "count", flag: "count", type: "integer" },
      { name: "ratio", flag: "ratio", type: "number" },
      { name: "muted", flag: "muted", type: "boolean" },
      { name: "options", flag: "options", type: "json" },
      { name: "mode", flag: "mode", type: "string", enum: ["auto", "manual"] },
      { name: "clearable", flag: "clearable", type: "string", nullable: true },
    ],
    ...overrides,
  }
}

it.each([undefined, null, "source-1", 42])(
  "validates the Host's delivery sourceId: %p",
  (sourceId) => {
    const command = commandForWire(findCommand("environment_delivery_list")!, "internal")
    const invalid = validateContract(
      command,
      {
        items: [
          {
            id: "delivery",
            agentId: "agent",
            providerId: "docker",
            instanceId: "instance",
            branch: "main",
            publishState: "running",
            cleanupState: "pending",
            publish: { pushed: false },
            createdAt: 100,
            updatedAt: 100,
            revision: 1,
            ...(sourceId !== undefined ? { sourceId } : {}),
          },
        ],
      },
      "output"
    )
    if (sourceId === 42) expect(invalid).toMatchObject({ ok: false })
    else expect(invalid).toBeUndefined()
  }
)

describe("parseDataFlag", () => {
  it("parses inline JSON", () => {
    expect(parseDataFlag('{"a":1}')).toEqual({ ok: true, value: { a: 1 } })
  })

  it("reads a file behind @", () => {
    expect(parseDataFlag("@body.json", { readFile: () => '{"a":2}' })).toEqual({
      ok: true,
      value: { a: 2 },
    })
  })

  it("reads stdin behind -", () => {
    expect(parseDataFlag("-", { readStdin: () => '{"a":3}' })).toEqual({
      ok: true,
      value: { a: 3 },
    })
  })

  it("refuses unreadable JSON with a fix rather than a stack trace", () => {
    const result = parseDataFlag("{oops")
    expect(result).toMatchObject({ ok: false, error: "--data is not valid JSON" })
    expect((result as { fix: string[] }).fix[0]).toContain("JSON object")
  })

  it("names the file it could not read", () => {
    const result = parseDataFlag("@missing.json", {
      readFile: () => {
        throw new Error("ENOENT")
      },
    })
    expect(result).toMatchObject({ ok: false })
    expect((result as { error: string }).error).toContain("@missing.json")
  })
})

describe("buildRequestBody", () => {
  it("coerces each flag to the type the schema declares", () => {
    const result = buildRequestBody({
      entry: entry(),
      flags: {
        id: "abc",
        count: "3",
        ratio: "1.5",
        muted: true,
        options: '{"x":1}',
        mode: "manual",
      },
    })
    expect(result).toEqual({
      ok: true,
      body: { id: "abc", count: 3, ratio: 1.5, muted: true, options: { x: 1 }, mode: "manual" },
    })
  })

  it("sends the wire property name, not the flag spelling", () => {
    const command = entry({
      flags: [{ name: "defaultMode", flag: "default-mode", type: "string" }],
    })
    const result = buildRequestBody({ entry: command, flags: { "default-mode": "auto" } })
    expect(result).toEqual({ ok: true, body: { defaultMode: "auto" } })
  })

  it("lets a flag override the same field from --data", () => {
    const result = buildRequestBody({ entry: entry(), flags: { id: "flag" }, data: { id: "data" } })
    expect(result).toMatchObject({ ok: true, body: { id: "flag" } })
  })

  it("keeps fields that only --data supplies", () => {
    const result = buildRequestBody({ entry: entry(), flags: {}, data: { id: "x", count: 9 } })
    expect(result).toMatchObject({ ok: true, body: { id: "x", count: 9 } })
  })

  it("refuses an unknown flag locally, because the host answers 422 for one", () => {
    const result = buildRequestBody({ entry: entry(), flags: { id: "x", nope: "1" } })
    expect(result).toMatchObject({ ok: false })
    expect((result as { error: string }).error).toContain("--nope")
    expect((result as { fix: string[] }).fix.join(" ")).toContain("rejects unknown fields")
  })

  it("suggests the nearest field for a near miss", () => {
    const result = buildRequestBody({ entry: entry(), flags: { id: "x", coun: "1" } })
    expect((result as { details: string[] }).details.join(" ")).toContain("--count")
  })

  it("ignores the CLI's own global flags", () => {
    const result = buildRequestBody({
      entry: entry(),
      flags: { id: "x", format: "json", debug: true, output: "./out", wait: true },
    })
    expect(result).toEqual({ ok: true, body: { id: "x" } })
  })

  it("names the missing required field and how to pass it", () => {
    const result = buildRequestBody({ entry: entry(), flags: { count: "1" } })
    expect((result as { error: string }).error).toContain("missing id")
    expect((result as { fix: string[] }).fix[0]).toBe("pass --id <string>")
  })

  it("tells the caller to use --data for a required field with no flag", () => {
    const command = entry({
      flags: [{ name: "sessionId", flag: "", type: "string", required: true }],
    })
    const result = buildRequestBody({ entry: command, flags: {} })
    expect((result as { fix: string[] }).fix[0]).toContain('include "sessionId" in --data')
  })

  it("refuses a value outside an enum and lists the allowed ones", () => {
    const result = buildRequestBody({ entry: entry(), flags: { id: "x", mode: "sideways" } })
    expect((result as { error: string }).error).toContain("sideways")
    expect(result as { details: string[] }).toBeTruthy()
  })

  it("checks an enum that arrived through --data too", () => {
    const result = buildRequestBody({ entry: entry(), flags: {}, data: { id: "x", mode: "wrong" } })
    expect(result).toMatchObject({ ok: false })
  })

  it("refuses a non-numeric number and a fractional integer", () => {
    expect(buildRequestBody({ entry: entry(), flags: { id: "x", count: "abc" } })).toMatchObject({
      ok: false,
    })
    expect(buildRequestBody({ entry: entry(), flags: { id: "x", count: "1.5" } })).toMatchObject({
      ok: false,
    })
    expect(buildRequestBody({ entry: entry(), flags: { id: "x", ratio: "1.5" } })).toMatchObject({
      ok: true,
    })
  })

  it("refuses a json field that is not JSON", () => {
    const result = buildRequestBody({ entry: entry(), flags: { id: "x", options: "not json" } })
    expect((result as { error: string }).error).toContain("takes JSON")
  })

  it("reads the literal null only where the schema allows it", () => {
    expect(
      buildRequestBody({ entry: entry(), flags: { id: "x", clearable: "null" } })
    ).toMatchObject({ ok: true, body: { clearable: null } })
    expect(buildRequestBody({ entry: entry(), flags: { id: "null" } })).toMatchObject({
      ok: true,
      body: { id: "null" },
    })
  })

  it("accepts true and false spellings for a boolean", () => {
    expect(buildRequestBody({ entry: entry(), flags: { id: "x", muted: "false" } })).toMatchObject({
      ok: true,
      body: { muted: false },
    })
    expect(buildRequestBody({ entry: entry(), flags: { id: "x", muted: "maybe" } })).toMatchObject({
      ok: false,
    })
  })

  it("refuses a value flag that was given no value", () => {
    const result = buildRequestBody({ entry: entry(), flags: { id: true } })
    expect((result as { error: string }).error).toContain("needs a value")
  })

  it("refuses a --data that is not an object", () => {
    expect(buildRequestBody({ entry: entry(), flags: {}, data: [1, 2] })).toMatchObject({
      ok: false,
    })
    expect(buildRequestBody({ entry: entry(), flags: {}, data: "text" })).toMatchObject({
      ok: false,
    })
  })

  it("satisfies an alias requirement group with either spelling", () => {
    const command = entry({
      flags: [
        { name: "session_id", flag: "session-id", type: "string" },
        { name: "sessionId", flag: "", type: "string" },
      ],
      requireOneOf: [["session_id", "sessionId"]],
    })
    expect(buildRequestBody({ entry: command, flags: { "session-id": "s1" } })).toMatchObject({
      ok: true,
    })
    expect(
      buildRequestBody({ entry: command, flags: {}, data: { sessionId: "s1" } })
    ).toMatchObject({ ok: true })
    const missing = buildRequestBody({ entry: command, flags: {} })
    expect((missing as { error: string }).error).toContain("session_id or sessionId")
  })

  it("makes a composed body require --data and refuse stray flags", () => {
    const command = entry({ bodyKind: "composed", flags: [] })
    const noData = buildRequestBody({ entry: command, flags: {} })
    expect((noData as { error: string }).error).toContain("needs --data")

    const withFlags = buildRequestBody({ entry: command, flags: { id: "x" }, data: {} })
    expect((withFlags as { error: string }).error).toContain("alternative request shapes")

    expect(buildRequestBody({ entry: command, flags: {}, data: { a: 1 } })).toMatchObject({
      ok: true,
      body: { a: 1 },
    })
  })
})

describe("buildRequestBody against real commands", () => {
  it("accepts a well-formed adapter_update_policy call", () => {
    const command = findCommand("adapter_update_policy")!
    expect(
      buildRequestBody({
        entry: command,
        flags: { id: "bot_1", "default-mode": "auto", "quiet-hours": '{"from":"22:00"}' },
      })
    ).toMatchObject({
      ok: true,
      body: { id: "bot_1", defaultMode: "auto", quietHours: { from: "22:00" } },
    })
  })

  it("refuses agent_send with neither session spelling", () => {
    const command = findCommand("agent_send")!
    const result = buildRequestBody({ entry: command, flags: { prompt: '"hi"' } })
    expect((result as { error: string }).error).toContain("session_id or sessionId")
  })
})

describe("requestTemplate", () => {
  const template = (inputSchema: Record<string, unknown>) => requestTemplate(entry({ inputSchema }))

  it("fills each field the call needs with an empty value of its type", () => {
    expect(
      template({
        type: "object",
        required: [
          "id",
          "count",
          "ttl",
          "tags",
          "muted",
          "mode",
          "kind",
          "retries",
          "target",
          "any",
        ],
        properties: {
          id: { type: "string", minLength: 1 },
          count: { type: "integer" },
          ttl: { type: "integer", minimum: 1 },
          tags: { type: "array", items: { type: "string" } },
          muted: { type: ["boolean", "null"] },
          mode: { type: "string", enum: ["auto", "off"] },
          kind: { const: "job" },
          retries: { type: "integer", default: 3 },
          target: {
            $ref: "#/$defs/Target",
          },
          any: {},
        },
        $defs: {
          Target: {
            type: "object",
            required: ["paths", "parent"],
            properties: {
              paths: { type: "array" },
              parent: { anyOf: [{ type: "null" }, { type: "string" }] },
              note: { type: "string" },
            },
          },
        },
      })
    ).toEqual({
      id: "",
      count: 0,
      ttl: 1,
      tags: [],
      muted: false,
      mode: "auto",
      kind: "job",
      retries: 3,
      target: { paths: [], parent: "" },
      any: {},
    })
  })

  it("leaves out what the call can do without, and names it instead", () => {
    const command = commandForWire(findCommand("adapter_update_policy")!, "internal")
    // `activationTtlMs: 0` is refused and `muted: false` would unmute: an
    // optional field is only sent when the caller chose a value for it.
    expect(requestTemplate(command)).toEqual({ id: "" })
    const optional = optionalFields(command)
    expect(optional).toEqual(expect.arrayContaining(["defaultMode", "muted", "activationTtlMs"]))
    expect(optional).not.toContain("id")
  })

  it.each([[["session_id", "sessionId"]], [["sessionId", "session_id"]]])(
    "includes one spelling of an alias pair, whatever the order (%j)",
    (names) => {
      const inputSchema = {
        type: "object",
        properties: Object.fromEntries(names.map((name) => [name, { type: "string" }])),
        allOf: [{ anyOf: names.map((name) => ({ required: [name] })) }],
      }
      const command = entry({
        inputSchema,
        flags: names.map((name) => ({ name, flag: "", type: "string" })),
        requireOneOf: [names],
      })
      expect(requestTemplate(command)).toEqual({ sessionId: "" })
      expect(optionalFields(command)).toEqual([])
    }
  )

  it("fills the first shape of a body that has alternatives", () => {
    expect(
      template({
        oneOf: [
          {
            type: "object",
            required: ["op", "id"],
            properties: { op: { const: "start" }, id: { type: "string" } },
          },
          { type: "object", required: ["op"], properties: { op: { const: "stop" } } },
        ],
      })
    ).toEqual({ op: "start", id: "" })
  })

  it("stops at an empty object inside a shape that contains itself", () => {
    const node = {
      type: "object",
      required: ["child"],
      properties: { child: { $ref: "#/$defs/Node" } },
    }
    expect(() => template({ $ref: "#/$defs/Node", $defs: { Node: node } })).not.toThrow()
  })
})

describe("outputCoverage", () => {
  const coverage = (outputSchema?: Record<string, unknown>) =>
    outputCoverage(entry({ outputSchema }))

  it("says how much of a result --strict-output can check, and why not the rest", () => {
    expect(coverage({ type: "object", properties: { ok: { type: "boolean" } } })).toEqual({
      level: "fields",
      reasons: [],
    })
    expect(
      coverage({
        type: "object",
        properties: { row: { type: "object", "x-cognia-opaque-reason": "owned elsewhere" } },
      })
    ).toEqual({ level: "partial", reasons: ["owned elsewhere"] })
    expect(coverage({ type: ["object"], "x-cognia-opaque-reason": "plugin result" })).toEqual({
      level: "open",
      reasons: ["plugin result"],
    })
    expect(coverage()).toEqual({ level: "open", reasons: [] })
  })
})

describe("the generated contract", () => {
  const projections = API_COMMANDS.flatMap((command) =>
    command.wires.map(
      (wire) => [`${command.name} (${wire})`, commandForWire(command, wire)] as const
    )
  )

  it("compiles every input and output schema on its own", () => {
    const broken = projections.flatMap(([label, command]) =>
      (["input", "output"] as const).flatMap((direction) => {
        try {
          validateContract(command, null, direction)
          return []
        } catch (error) {
          return [`${label} ${direction}: ${(error as Error).message}`]
        }
      })
    )
    expect(broken).toEqual([])
  })

  it("makes a template of the right types for every command, with one key per alias group", () => {
    const wrong = projections.flatMap(([label, command]) => {
      const template = requestTemplate(command)
      const refusal = validateContract(command, template)
      const types = (refusal?.details ?? []).filter((line) => /must be (array|object)$/.test(line))
      const groups = (command.requireOneOf ?? []).filter(
        (group) => group.filter((name) => name in template).length !== 1
      )
      // A command that needs nothing gets a template that says so.
      const needless = !validateContract(command, {}) && Boolean(refusal)
      return types.length > 0 || groups.length > 0 || needless
        ? [`${label}: ${JSON.stringify({ template, types, groups, needless })}`]
        : []
    })
    expect(wrong).toEqual([])
  })
})

describe("complete schema validation", () => {
  it("validates nested definitions, patterns and additional properties", () => {
    const command = entry({
      inputSchema: {
        type: "object",
        required: ["options"],
        properties: { options: { $ref: "#/$defs/options" } },
        additionalProperties: false,
        $defs: {
          options: {
            type: "object",
            required: ["id"],
            properties: { id: { type: "string", pattern: "^ok-" } },
            additionalProperties: false,
          },
        },
      },
    })
    expect(validateContract(command, { options: { id: "ok-a" } })).toBeUndefined()
    expect(validateContract(command, { options: { id: "bad", extra: true } })).toMatchObject({
      ok: false,
    })
    expect(validateContract(command, { options: { id: "ok-a" }, extra: true })).toMatchObject({
      ok: false,
    })
  })
  it("validates the output direction independently", () => {
    const command = entry({ outputSchema: { type: "null" } })
    expect(validateContract(command, null, "output")).toBeUndefined()
    expect(validateContract(command, {}, "output")).toMatchObject({ ok: false })
  })
})
