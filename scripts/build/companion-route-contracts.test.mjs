import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import Ajv2020 from "ajv/dist/2020.js"
import { parse as parseYaml } from "yaml"

import { undescribedSuccesses } from "./companion-route-contracts.mjs"
import { inspectCommittedContract, validateRouteContract } from "./gen-companion-api.mjs"

const inspected = inspectCommittedContract()
const device = inspected.desiredPublicSpec
const headless = inspected.desiredHeadlessSpec
const success = (operation, status = 200, mediaType = "application/json") =>
  operation.responses[status].content[mediaType].schema

const ajv = new Ajv2020({ strict: false, validateFormats: false })
ajv.addSchema(device, "device")
/** A validator for one documented answer, with the document's own components in reach. */
const answerValidator = (path, method = "post", status = 200, mediaType = "application/json") => {
  const pointer = ["paths", path, method, "responses", String(status), "content", mediaType, "schema"]
    .map((part) => encodeURIComponent(part.replaceAll("~", "~0").replaceAll("/", "~1")))
    .join("/")
  return ajv.compile({ $ref: `device#/${pointer}` })
}

/** `schema` with every component reference replaced by what it names. */
function dereference(schema) {
  if (Array.isArray(schema)) return schema.map(dereference)
  if (!schema || typeof schema !== "object") return schema
  const { $ref, ...own } = schema
  const siblings = Object.fromEntries(
    Object.entries(own).map(([key, value]) => [key, dereference(value)]),
  )
  if ($ref === undefined) return siblings
  const name = $ref.replace("#/components/schemas/", "")
  assert.ok(device.components.schemas[name], `${$ref} resolves`)
  return { ...dereference(device.components.schemas[name]), ...siblings }
}

test("every device command documents the result contract the Host enforces", () => {
  const commands = Object.keys(device.paths).filter(
    (path) => path.startsWith("/api/_rpc/") && !path.includes("{"),
  )
  assert.ok(commands.length > 800)
  for (const path of commands) {
    const operation = device.paths[path].post
    const service = success(headless.paths[path.replace("/api/", "/internal/")].post)
    const { "x-cognia-schema-owner": owner, ...contract } = service
    const envelope = success(operation)
    assert.deepEqual(envelope.required, ["requestId", "result"], path)
    assert.deepEqual(dereference(envelope.properties.result), contract, path)
    // An opaque result names who can describe it, as on the service plane.
    assert.equal(operation["x-cognia-schema-owner"], owner, path)
  }
})

test("a client built from the device contract reads real answers of every kind", () => {
  const requestId = "00000000-0000-4000-8000-000000000000"
  const samples = {
    // One page of a list.
    remote_desktop_target_list: [
      [{ items: [], nextPageToken: "bzo1MA" }, { items: [] }],
      [{}, { items: "none" }, []],
    ],
    // No result at all.
    remote_desktop_target_delete: [[null], [{}, "ok"]],
    // A plain value.
    codeserver_supported: [[true, false], ["true", null]],
    // Whatever the renderer's store holds: the contract says it cannot be described.
    app_settings_update: [[{ theme: "dark" }, {}], [null, "dark"]],
  }
  for (const [name, [accepted, refused]] of Object.entries(samples)) {
    const validate = answerValidator(`/api/_rpc/${name}`)
    for (const result of accepted) {
      assert.ok(validate({ requestId, result }), `${name} ${JSON.stringify(result)}: ${JSON.stringify(validate.errors)}`)
      assert.ok(validate({ requestId, operationId: requestId, result }))
    }
    for (const result of refused) {
      assert.equal(validate({ requestId, result }), false, `${name} ${JSON.stringify(result)}`)
    }
    assert.equal(validate({ requestId }), false, `${name} without a result`)
  }
})

test("the operation and problem documents admit what the host really sends", () => {
  const rust = readFileSync(
    new URL("../../crates/cognia-companion-security/src/operations.rs", import.meta.url),
    "utf8",
  )
  const released = rust.match(/RELEASED_STATUS: &str = "(\w+)"/)[1]
  const terminal = [...rust.match(/TERMINAL_STATUSES: &\[&str\] = &\[(.+)\]/)[1].matchAll(/"(\w+)"/g)]
  const validate = ajv.compile({ $ref: "device#/components/schemas/Operation" })
  const id = "00000000-0000-4000-8000-000000000000"
  const metadata = { createdAt: 1, updatedAt: 2 }
  for (const status of [released, "running", ...terminal.map(([, name]) => name)]) {
    assert.ok(validate({ id, done: true, status, metadata }), status)
  }
  assert.equal(validate({ id, done: true, status: "unknown", metadata }), false)
  // What a released operation carries: the refusal keeps the brain's own code.
  const error = {
    type: "https://cognia.dev/problems/HOST_UNAVAILABLE",
    title: "Service Unavailable",
    status: 503,
    detail: "the host's brain is not connected; nothing was written",
    code: "HOST_UNAVAILABLE",
    requestId: "",
    retryable: true,
    details: {},
    operationId: id,
  }
  assert.ok(validate({ id, done: true, status: released, error, metadata }), JSON.stringify(validate.errors))
})

test("a new route or command with only a generic success is refused", () => {
  const spec = (path, answer, method = "get") => ({
    paths: { [path]: { [method]: { responses: { 200: answer } } } },
    components: { schemas: { Anything: {}, Bag: { type: "object", additionalProperties: true } } },
  })
  const json = (schema) => ({ description: "ok", content: { "application/json": { schema } } })
  const envelope = (result) =>
    json({ type: "object", required: ["requestId", "result"], properties: { requestId: {}, result } })

  assert.match(
    undescribedSuccesses(spec("/api/new", { description: "Successful response." }))[0],
    /GET \/api\/new answers 200 with no described body/,
  )
  for (const schema of [
    {},
    { description: "Something." },
    { type: "object" },
    { $ref: "#/components/schemas/Anything" },
    { $ref: "#/components/schemas/Bag" },
    { $ref: "#/components/schemas/Missing" },
  ]) {
    assert.match(
      undescribedSuccesses(spec("/api/new", json(schema)))[0],
      /accepts anything/,
      JSON.stringify(schema),
    )
    // The envelope around a command's result must not hide an empty result.
    assert.match(
      undescribedSuccesses(spec("/api/_rpc/new_command", envelope(schema), "post"))[0],
      /POST \/api\/_rpc\/new_command .* accepts anything/,
      JSON.stringify(schema),
    )
  }
  for (const answer of [
    json({ type: "object", properties: { id: { type: "string" } } }),
    json({ type: "null" }),
    json({ "x-cognia-opaque-reason": "The plugin decides." }),
    { description: "Nothing to say.", "x-cognia-empty-body": "A notification has no answer." },
  ]) {
    assert.deepEqual(undescribedSuccesses(spec("/api/new", answer)), [])
  }
  assert.deepEqual(undescribedSuccesses(device), [])
  assert.deepEqual(undescribedSuccesses(headless), [])
})

test("a registration and a socket authenticate without a bearer token", () => {
  for (const path of [
    "/api/auth/worker/register",
    "/api/auth/browser/register",
    "/ws/worker",
    "/ws/browser-companion",
  ]) {
    const [operation] = Object.values(device.paths[path])
    assert.deepEqual(operation.security, [], path)
    assert.ok(
      !operation.parameters?.some((parameter) => parameter.$ref?.endsWith("/DpopProof")),
      `${path} takes no proof header`,
    )
  }
  for (const path of ["/ws/worker", "/ws/browser-companion"]) {
    const ticket = device.paths[path].get.parameters.find((parameter) => parameter.name === "ticket")
    assert.equal(ticket.required, true, path)
  }
})

test("application routes state their bodies, keys, streams and empty answers", () => {
  const app = (path) => device.paths[`/api/apps/{app_slug}/${path}`]
  const headerOf = (operation, name) =>
    operation.parameters.find((parameter) => parameter.in === "header" && parameter.name === name)

  const run = app("runs").post
  assert.equal(headerOf(run, "Idempotency-Key").required, true)
  assert.equal(headerOf(run, "x-cognia-challenge-proof").required, false)
  const accepted = ajv.compile({ $ref: "device#/components/schemas/WorkflowAppRunRequest" })
  assert.ok(accepted({ input: { q: 1 }, responseMode: "streaming" }))
  assert.equal(accepted({ inputs: {} }), false, "the host refuses an unknown field")
  assert.ok(answerValidator("/api/apps/{app_slug}/runs", "post", 202)({
    runId: "r1",
    releaseId: "rel1",
    status: "accepted",
  }))
  const view = answerValidator("/api/apps/{app_slug}/runs")
  assert.ok(view({ runId: "r1", workflowId: "w1", status: "succeeded", startedAt: 1, output: [] }))
  assert.equal(view({ runId: "r1", status: "succeeded" }), false)

  const events = app("runs/{run_id}/events").get
  assert.ok(events.responses[200].content["text/event-stream"])
  // Both planes' run streams end a failed read with an event, in the run's envelope.
  const event = ajv.compile({ $ref: "device#/components/schemas/WorkflowRunEvent" })
  const payload = { code: "scope_denied", message: "no", status: 403, requestId: "r" }
  assert.ok(event({ runId: "r1", sequence: 3, type: "error", timestamp: "t", payload }))
  assert.deepEqual(
    device.paths["/api/workflow-runs/{run_id}/events"].get.responses[200],
    events.responses[200],
  )
  assert.equal(headerOf(events, "Last-Event-ID").required, false)

  assert.ok(app("batch-template").get.responses[200].content["text/csv"])
  assert.ok(app("human-input/{request_id}/files").post.requestBody.content["multipart/form-data"])
  assert.equal(app("batches/{job_id}/pause").post.requestBody, undefined)

  const removed = device.paths["/v1/conversations/{conversation_id}"].delete
  assert.equal(removed.responses[204].content, undefined)
  const chat = device.paths["/v1/chat-messages"].post.responses[200].content
  assert.deepEqual(Object.keys(chat), ["application/json", "text/event-stream"])
})

test("readiness answers the same report whether or not the host is ready", () => {
  const body = {
    status: "not_ready",
    bootId: "00",
    configRevision: null,
    checks: {
      draining: false,
      acceptingWrites: true,
      storage: true,
      brain: false,
      sidecar: true,
      gateway: true,
      configRevision: true,
      headlessContract: true,
      bootstrapped: false,
      requiredRuntimes: true,
      failedRequiredRuntimes: [],
      restartingRequiredRuntimes: [],
    },
  }
  for (const status of [200, 503]) {
    const validate = answerValidator("/readyz", "get", status)
    assert.ok(validate(body), JSON.stringify(validate.errors))
  }
})

test("a route outside the specifications says who calls it and where its contract is", () => {
  const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8")
  const excluded = inspected.contract.routes.filter((route) => route.document === "none")
  const classes = new Set(excluded.map((route) => route.exclusion))
  const readme = read("docs/api/README.md")
  for (const name of classes) assert.ok(readme.includes(`| \`${name}\``), `README.md explains ${name}`)

  const verdict = (route) =>
    validateRouteContract({
      contract: { schemaVersion: 1, routes: [{ path: "/x", method: "get", ...route }] },
      runtimeRoutes: new Set(["GET /x"]),
      publicPaths: { "/x": { get: {} } },
      internalPaths: {},
    })
  assert.match(verdict({ document: "none", reason: "private" })[0], /must say why/)
  assert.match(verdict({ document: "none", exclusion: "operator" })[0], /must say why/)
  assert.match(verdict({ document: "public", exclusion: "operator" })[0], /has no exclusion/)
  assert.deepEqual(verdict({ document: "none", exclusion: "operator", reason: "private" }), [])

  // The connector class points at a document, so that document must hold the route.
  const connectors = parseYaml(read("docs/api/connectors-webhook.openapi.yaml"))
  const anonymous = (path) => path.replace(/\{[^}]+\}/g, "{}")
  const described = new Set(
    Object.entries(connectors.paths).flatMap(([path, item]) =>
      Object.keys(item).map((method) => `${method} ${anonymous(path)}`),
    ),
  )
  for (const route of excluded.filter((entry) => entry.exclusion === "connector")) {
    const mounted = `${route.method} ${anonymous(route.path.replace(/^\/connectors/, ""))}`
    assert.ok(described.has(mounted), `connectors-webhook.openapi.yaml describes ${mounted}`)
  }
})
