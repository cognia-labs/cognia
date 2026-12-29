import assert from "node:assert/strict"
import { test } from "node:test"

import { executionHash, schemaWithoutAnnotations } from "./companion-execution-hash.mjs"

function payload() {
  return {
    schemaVersion: 4,
    categories: [
      { id: "sessions", title: "Sessions", description: "Chat sessions.", skill: "cognia-host-sessions" },
    ],
    resources: [{ id: "session", title: "Session", category: "sessions" }],
    commands: [
      {
        name: "session_list",
        category: "sessions",
        resource: "session",
        target: "execution",
        operation: "read",
        capability: "sessions.read",
        risk: "low",
        approval: "none",
        idempotency: "structural",
        summary: "List sessions",
        description: "Lists every session.",
        inputSchemaSource: "contract",
        inputSchema: {
          type: "object",
          title: "SessionListArgs",
          description: "What to list.",
          properties: {
            title: { type: "string", description: "A title to match.", examples: ["Plan"] },
            limit: { type: "integer", maximum: 100, example: 20 },
          },
          required: ["title"],
          additionalProperties: false,
        },
        outputSchemaSource: "contract",
        outputSchema: { type: "array", items: { type: "string", description: "A session id." } },
        outputTyped: true,
      },
    ],
  }
}

/** The hash after `edit` has changed the payload in place. */
function hashAfter(edit) {
  const edited = payload()
  edit(edited, edited.commands[0])
  return executionHash(edited)
}

const HASH = executionHash(payload())

test("text for readers does not change the hash", () => {
  assert.match(HASH, /^[0-9a-f]{64}$/)
  for (const [what, edit] of Object.entries({
    "category title": (p) => (p.categories[0].title = "Sessions."),
    "category description": (p) => (p.categories[0].description = "Other words."),
    "resource title": (p) => (p.resources[0].title = "Sessions"),
    "command summary": (_p, c) => (c.summary = "List the sessions"),
    "command description": (_p, c) => (c.description = "Other words."),
    "no command description": (_p, c) => delete c.description,
    "schema title": (_p, c) => (c.inputSchema.title = "Args"),
    "schema description": (_p, c) => delete c.inputSchema.description,
    "property description": (_p, c) => (c.inputSchema.properties.title.description = "Other words."),
    "property examples": (_p, c) => (c.inputSchema.properties.title.examples = ["Trip"]),
    "property example": (_p, c) => (c.inputSchema.properties.limit.example = 50),
    "output description": (_p, c) => (c.outputSchema.items.description = "Other words."),
  })) {
    assert.equal(hashAfter(edit), HASH, what)
  }
})

test("everything else changes the hash", () => {
  const hashes = Object.entries({
    "contract version": (p) => (p.schemaVersion = 5),
    "category id": (p) => (p.categories[0].id = "chat"),
    "category skill": (p) => (p.categories[0].skill = "cognia-host-chat"),
    "resource id": (p) => (p.resources[0].id = "chat"),
    "resource category": (p) => (p.resources[0].category = "chat"),
    "a new command": (p, c) => p.commands.push({ ...c, name: "session_get" }),
    "a removed command": (p) => p.commands.pop(),
    name: (_p, c) => (c.name = "session_get"),
    category: (_p, c) => (c.category = "chat"),
    resource: (_p, c) => (c.resource = "chat"),
    target: (_p, c) => (c.target = "service"),
    operation: (_p, c) => (c.operation = "write"),
    capability: (_p, c) => (c.capability = "sessions.write"),
    risk: (_p, c) => (c.risk = "high"),
    approval: (_p, c) => (c.approval = "signed-policy"),
    idempotency: (_p, c) => (c.idempotency = "none"),
    inputSchemaSource: (_p, c) => (c.inputSchemaSource = "runtime-inferred"),
    outputSchemaSource: (_p, c) => (c.outputSchemaSource = null),
    outputTyped: (_p, c) => (c.outputTyped = false),
    "a field added to commands": (_p, c) => (c.timeoutMs = 5),
    "input type": (_p, c) => (c.inputSchema.properties.limit.type = "number"),
    "input bound": (_p, c) => (c.inputSchema.properties.limit.maximum = 50),
    "required input": (_p, c) => c.inputSchema.required.push("limit"),
    "extra input": (_p, c) => (c.inputSchema.additionalProperties = true),
    "a property named like an annotation": (_p, c) => delete c.inputSchema.properties.title,
    "a new property named like an annotation": (_p, c) =>
      (c.inputSchema.properties.description = { type: "string" }),
    "output type": (_p, c) => (c.outputSchema.items.type = "integer"),
  }).map(([what, edit]) => {
    const hash = hashAfter(edit)
    assert.notEqual(hash, HASH, what)
    return hash
  })
  assert.equal(new Set(hashes).size, hashes.length)
})

test("annotations go from every subschema and nothing else does", () => {
  const text = { title: "T", description: "D", example: 1, examples: [1] }
  const schema = {
    ...text,
    $defs: { title: { ...text, type: "string" } },
    allOf: [{ ...text, required: ["title"] }],
    if: { ...text, properties: { examples: { ...text, const: { title: "kept" } } } },
    not: { ...text, enum: [{ description: "kept" }] },
    items: { ...text, default: { title: "kept" } },
    additionalProperties: { ...text, patternProperties: { "^x": { ...text, type: "null" } } },
    unevaluatedProperties: false,
    "x-cognia-note": { description: "kept" },
  }
  assert.deepEqual(schemaWithoutAnnotations(schema), {
    $defs: { title: { type: "string" } },
    allOf: [{ required: ["title"] }],
    if: { properties: { examples: { const: { title: "kept" } } } },
    not: { enum: [{ description: "kept" }] },
    items: { default: { title: "kept" } },
    additionalProperties: { patternProperties: { "^x": { type: "null" } } },
    unevaluatedProperties: false,
    "x-cognia-note": { description: "kept" },
  })
  assert.equal(schema.title, "T")
})
