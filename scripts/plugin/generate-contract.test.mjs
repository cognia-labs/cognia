import {
  readCatalog,
  renderPythonContract,
  renderApiReference,
  renderRustContract,
  renderTypeScriptContract,
  validateAgainstSchema,
  validateApiSurfaceCompatibility,
  validatePluginPointCatalog,
  validateInterfaceCatalog,
  verifySdkVersion,
  parseArgs,
} from "./generate-contract.mjs"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, test } from "node:test"
import assert from "node:assert/strict"

describe("plugin contract generator", () => {
  const catalog = readCatalog()

  test("documents runtime availability and delivery decision expiry", () => {
    const docs = renderApiReference(catalog)
    assert.match(docs, /shell\.spawn.*frontend, hybrid.*shellSpawn/)
    assert.match(docs, /services\.describeExposedMethods.*ipc:call/)
    for (const method of ["events.ipc.callStream", "services.callStream", "libraries.callStream"]) {
      assert.ok(docs.split("\n").some((line) => line.includes(method) && line.includes("python")))
    }
    assert.match(docs, /deliveryDecisions\.expire.*agent:control/)
    const row = (id) => docs.split("\n").find((line) => line.startsWith(`| \`${id}\` |`))
    // A function crosses no JSON boundary in either direction.
    for (const id of ["agent.context.registerProvider", "decisions.registerProvider", "chat.use"]) {
      assert.doesNotMatch(row(id), /python/)
    }
    for (const id of ["agent.registerMcpServerPreset", "i18n.registerTranslations"]) {
      assert.match(row(id), /python/)
    }
  })

  test("refuses an SDK version that the packages do not carry", (t) => {
    const root = mkdtempSync(join(tmpdir(), "sdk-version-"))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const packages = (npm, python) => {
      mkdirSync(join(root, "packages/plugin-sdk"), { recursive: true })
      mkdirSync(join(root, "plugin-sdk/python"), { recursive: true })
      writeFileSync(
        join(root, "packages/plugin-sdk/package.json"),
        JSON.stringify({ version: npm })
      )
      writeFileSync(
        join(root, "plugin-sdk/python/pyproject.toml"),
        `[project]\nname = "sdk"\nversion = "${python}"\n`
      )
    }
    const named = { protocol: { sdkVersion: "0.4.0" } }
    packages("0.4.0", "0.4.0")
    verifySdkVersion(root, named)
    packages("0.4.0", "0.3.0")
    assert.throws(() => verifySdkVersion(root, named), /pyproject\.toml is 0\.3\.0/)
    packages("0.5.0", "0.3.0")
    assert.throws(() => verifySdkVersion(root, named), /package\.json is 0\.5\.0 and /)
  })

  test("parseArgs supports check mode and rejects unknown options", () => {
    assert.deepEqual(parseArgs([]), { check: false })
    assert.deepEqual(parseArgs(["--check"]), { check: true })
    assert.throws(() => parseArgs(["--unknown"]), /unknown option/i)
  })

  test("projects every canonical plugin point into the authoring catalog", () => {
    assert.equal(catalog.pluginPointSchemaVersion, 1)
    assert.ok(catalog.pluginPoints.some((point) => point.id === "subscription.provider"))
    assert.equal(
      new Set(catalog.pluginPoints.map((point) => point.id)).size,
      catalog.pluginPoints.length
    )
    assert.deepEqual(
      catalog.pluginPoints.find((point) => point.id === "chat.input.actions"),
      {
        id: "chat.input.actions",
        kind: "ui-slot",
        stability: "stable",
        status: "implemented",
        introducedIn: "0.1.0",
        permission: "extension:ui",
        formFactor: "row",
      }
    )
    assert.equal(
      catalog.pluginPoints.find((point) => point.id === "onAgentTool:*")?.replacementId,
      "onTool:*"
    )
    assert.equal(
      catalog.pluginPoints.find((point) => point.id === "provider.routing-strategy")?.permission,
      "network:fetch"
    )
  })

  test("renders the newly added contract values into both language mirrors", () => {
    const rust = renderRustContract(catalog)
    const python = renderPythonContract(catalog)
    const typescript = renderTypeScriptContract(catalog)

    // The version authors are told to write is the WIT's own (X08).
    const wit = readFileSync(
      new URL("../../src-tauri/wit/cognia-plugin.wit", import.meta.url),
      "utf8"
    )
    const wasmVersion = /PLUGIN_WASM_API_VERSION = "([^"]+)"/.exec(typescript)?.[1]
    assert.ok(wit.includes(`package cognia:plugin@${wasmVersion};`))
    assert.match(rust, /"context-panel"/)
    assert.match(rust, /"artifact:read"/)
    assert.match(rust, /"ipc:call"/)
    assert.match(rust, /"vscodeGrammars\[\]\.path"/)
    assert.match(rust, /\("context-panel", &\["contextPanels"\]\)/)
    assert.match(rust, /CAPABILITY_MINIMUM_HOST_VERSIONS/)
    assert.match(rust, /MANIFEST_CONTRIBUTIONS/)
    assert.match(rust, /RUNTIME_ENTRY_CONTRACTS/)
    assert.match(rust, /AUTHORING_CATALOG_JSON/)
    assert.match(rust, /chat\.input\.actions/)
    assert.match(rust, /vscodeExtension\.contributes\.chatInstructions/)
    assert.match(python, /"context-panel"/)
    assert.match(python, /"sessionImporters\[\]\.entry"/)
    assert.match(python, /"vscodeSnippets\[\]\.path"/)
    assert.match(python, /CAPABILITY_MINIMUM_HOST_VERSIONS/)
    assert.match(python, /MANIFEST_CONTRIBUTIONS/)
    assert.match(python, /RUNTIME_ENTRY_CONTRACTS/)
    assert.match(python, /PLUGIN_POINT_CONTRACTS/)
    assert.match(python, /"formFactor": "row"/)
    assert.match(python, /"javascriptEntry": None/)
    assert.match(rust, /PROTOCOL_VERSION/)
    assert.match(rust, /GATEWAY_CLIENT_VERSION/)
    assert.match(python, /API_NAMESPACE_CONTRACTS/)
    assert.match(python, /MINIMUM_GATEWAY_CLIENT_VERSION/)
    assert.match(typescript, /CanonicalPluginPermission/)
    assert.match(typescript, /PLUGIN_GATEWAY_CLIENT_VERSION/)
    assert.doesNotMatch(python, /:\s*(?:null|true|false)\b/)
  })

  test("projects every callable API into generated author documentation", () => {
    const docs = renderApiReference(catalog)
    const methods = catalog.apiNamespaces.flatMap((namespace) => namespace.methods)
    assert.ok(catalog.apiNamespaces.length > 0)
    for (const namespace of catalog.apiNamespaces) {
      assert.ok(docs.includes(`\`ctx.${namespace.id}\``), `missing namespace ${namespace.id}`)
    }
    for (const method of methods) {
      assert.ok(docs.includes(`\`${method.id}\``), `missing method ${method.id}`)
    }
    assert.match(docs, /`ctx\.session`/)
    assert.match(docs, /`session\.listSessions`/)
    assert.match(docs, /`templates\.instantiate`/)
    assert.match(docs, /`media\.video\.export`/)
    assert.doesNotMatch(docs, /ctx\.api\./)
  })

  test("requires canonical lifecycle ownership metadata for every API method", () => {
    const methods = new Map(
      catalog.apiNamespaces
        .flatMap((namespace) => namespace.methods)
        .map((method) => [method.id, method.resourceEffect])
    )

    assert.equal(
      methods.size,
      catalog.apiNamespaces.reduce((count, namespace) => count + namespace.methods.length, 0)
    )
    assert.deepEqual(methods.get("webview.create"), {
      kind: "returned-handle",
      disposeMethod: "dispose",
    })
    assert.deepEqual(methods.get("events.on"), { kind: "returned-disposer" })
    assert.deepEqual(methods.get("lifecycle.onDispose"), { kind: "host-owned" })

    const invalid = structuredClone(catalog)
    invalid.apiNamespaces[0].methods[0].resourceEffect = {
      kind: "returned-handle",
    }
    assert.throws(() => validateInterfaceCatalog(invalid), /requires disposeMethod/)
  })

  test("pins representative sensitive API governance", () => {
    const methods = new Map(
      catalog.apiNamespaces
        .flatMap((namespace) => namespace.methods)
        .map((method) => [method.id, method])
    )
    assert.deepEqual(methods.get("auth.registerProvider")?.requiredPermissions, ["auth:provide"])
    assert.deepEqual(methods.get("share.listSummaries")?.requiredPermissions, ["share:read"])
    assert.deepEqual(methods.get("share.forgetLocal")?.requiredPermissions, ["share:create"])
    assert.deepEqual(methods.get("share.renew")?.requiredPermissions, ["share:create"])
    assert.deepEqual(methods.get("templates.instantiate")?.requiredPermissions, [
      "templates:instantiate",
    ])
    assert.equal(methods.get("templates.instantiate")?.consentTier, "confirm")
    assert.deepEqual(methods.get("media.video.export")?.requiredPermissions, ["media:video:export"])
    assert.equal(methods.get("media.ai.generateImage")?.risk, "high")
  })

  test("rejects duplicate methods and permissions outside the canonical catalog", () => {
    const invalidPermission = structuredClone(catalog)
    invalidPermission.apiNamespaces[0].methods[0].requiredPermissions = ["not:declared"]
    assert.throws(() => validateInterfaceCatalog(invalidPermission), /unknown permission/)

    const duplicate = structuredClone(catalog)
    duplicate.apiNamespaces[0].methods.push(duplicate.apiNamespaces[0].methods[0])
    assert.throws(() => validateInterfaceCatalog(duplicate), /duplicate API method/)

    const empty = structuredClone(catalog)
    empty.apiNamespaces.find((namespace) => namespace.id === "templates").methods = []
    assert.throws(() => validateInterfaceCatalog(empty), /must declare its methods/)
  })

  test("allows additive API changes but rejects removals and runtime support shrinkage", () => {
    const baseline = {
      namespaces: [
        {
          id: "session",
          authorPath: "ctx.session",
          runtimes: ["frontend"],
          platforms: ["desktop"],
          methods: ["session.listSessions"],
        },
      ],
    }
    const additive = structuredClone(catalog)
    additive.apiNamespaces
      .find((namespace) => namespace.id === "session")
      .methods.push({
        id: "session.futureMethod",
        name: "futureMethod",
        requiredPermissions: [],
        consentTier: "none",
        risk: "low",
        idempotent: true,
        cancellable: false,
      })
    assert.doesNotThrow(() => validateApiSurfaceCompatibility(additive, baseline))

    const removed = structuredClone(catalog)
    removed.apiNamespaces.find((namespace) => namespace.id === "session").methods = []
    assert.throws(() => validateApiSurfaceCompatibility(removed, baseline), /removed method/)

    const shrunk = structuredClone(catalog)
    shrunk.apiNamespaces.find((namespace) => namespace.id === "session").runtimes = []
    assert.throws(() => validateApiSurfaceCompatibility(shrunk, baseline), /removed runtime/)
  })

  test("limits method platforms to a nonempty subset of the namespace", () => {
    const changed = structuredClone(catalog)
    const shell = changed.apiNamespaces.find((entry) => entry.id === "shell")
    const open = shell.methods.find((entry) => entry.name === "open")
    open.platforms = []
    assert.throws(() => validateInterfaceCatalog(changed), /nonempty subset/)
    open.platforms = ["desktop"]
    assert.throws(
      () =>
        validateApiSurfaceCompatibility(changed, {
          namespaces: [{ ...shell, platforms: ["desktop", "web", "mobile"], methods: [open.id] }],
        }),
      /removed platform web from method shell.open/
    )
    open.platforms = ["other"]
    assert.throws(() => validateInterfaceCatalog(changed), /nonempty subset/)
  })

  test("enforces effective method runtimes and documents inherited availability", () => {
    const changed = structuredClone(catalog)
    const events = changed.apiNamespaces.find((entry) => entry.id === "events")
    const call = events.methods.find((entry) => entry.name === "ipc.call")
    assert.ok(events.runtimes.includes("python"))
    assert.equal(call.runtimes, undefined)
    assert.deepEqual(events.methods.find((entry) => entry.name === "ipc.expose").runtimes, [
      "frontend",
      "hybrid",
    ])
    assert.doesNotThrow(() => validateInterfaceCatalog(changed))
    call.runtimes = ["wasm"]
    assert.throws(() => validateInterfaceCatalog(changed), /nonempty subset/)
    call.runtimes = []
    assert.throws(() => validateInterfaceCatalog(changed), /nonempty subset/)
    call.runtimes = ["frontend"]
    assert.throws(
      () =>
        validateApiSurfaceCompatibility(changed, {
          namespaces: [
            {
              id: "events",
              authorPath: "ctx.events",
              runtimes: ["frontend", "hybrid"],
              platforms: [],
              methods: ["events.ipc.call"],
            },
          ],
        }),
      /removed runtime hybrid from method events.ipc.call/
    )
    const docs = renderApiReference(catalog)
    assert.match(docs, /events\.ipc\.call`[^\n]+frontend, hybrid, python/)
    assert.match(docs, /events\.ipc\.expose`[^\n]+frontend, hybrid \|/)
  })

  test("is deterministic", () => {
    assert.equal(renderRustContract(catalog), renderRustContract(catalog))
    assert.equal(renderPythonContract(catalog), renderPythonContract(catalog))
  })

  test("embeds future catalog entries without a second hand-maintained list", () => {
    const extended = structuredClone(catalog)
    extended.capabilities.push({
      id: "future-authoring-capability",
      support: "experimental",
      manifestFields: ["futureAuthoringEntries"],
      introducedIn: "9.9.9",
      minimumHostVersion: "9.9.9",
    })
    extended.manifestContributions.push({
      field: "futureAuthoringEntries",
      capabilities: ["future-authoring-capability"],
      execution: "host",
    })
    extended.pluginPoints.push({
      id: "future.authoring-point",
      kind: "runtime",
      stability: "experimental",
      status: "implemented",
      introducedIn: "9.9.9",
      permission: "future:permission",
    })

    const rust = renderRustContract(extended)
    assert.match(rust, /AUTHORING_CATALOG_JSON/)
    assert.match(rust, /future-authoring-capability/)
    assert.match(rust, /futureAuthoringEntries/)
    assert.match(rust, /future\.authoring-point/)
  })

  test("rejects schema-invalid catalogs before rendering", () => {
    const schema = {
      type: "object",
      required: ["requiredValue"],
      properties: { requiredValue: { type: "string" } },
      additionalProperties: false,
    }
    assert.throws(
      () => validateAgainstSchema({ requiredValue: 1 }, schema),
      /requiredValue must be string/
    )
    assert.throws(
      () => validateAgainstSchema({ requiredValue: "ok", unexpected: true }, schema),
      /unexpected is not allowed/
    )
  })

  test("rejects ambiguous, malformed, or undeclared plugin point records", () => {
    const point = {
      id: "chat.input.actions",
      kind: "ui-slot",
      stability: "stable",
      status: "implemented",
      introducedIn: "0.1.0",
      permission: "extension:ui",
      formFactor: "row",
    }
    assert.throws(
      () =>
        validatePluginPointCatalog({ schemaVersion: 1, pluginPoints: [point, { ...point }] }, [
          "extension:ui",
        ]),
      /duplicate plugin point/
    )
    assert.throws(
      () =>
        validatePluginPointCatalog(
          { schemaVersion: 1, pluginPoints: [{ ...point, formFactor: undefined }] },
          ["extension:ui"]
        ),
      /formFactor/
    )
    assert.throws(
      () =>
        validatePluginPointCatalog(
          { schemaVersion: 1, pluginPoints: [{ ...point, permission: "missing:permission" }] },
          ["extension:ui"]
        ),
      /unknown permission/
    )
  })
  test("detects removed capabilities, permissions, pluginPoints, pathFields, and enforcement tightening", () => {
    const baseline = {
      namespaces: [
        {
          id: "team",
          authorPath: "ctx.team",
          runtimes: ["frontend"],
          platforms: ["desktop"],
          methods: ["team.start"],
          methodEnforcement: { "team.start": "shadow" },
          methodPermissions: { "team.start": ["session:read"] },
        },
      ],
      capabilities: ["tools", "compaction-strategy"],
      permissions: ["session:read", "removed:perm"],
      pluginPoints: ["chat.input.actions", "chat.compaction-strategy"],
      manifestContributions: ["commands", "compactionStrategies"],
      pathFields: ["extensions[].entry", "removedField"],
    }
    const mutated = {
      apiNamespaces: [
        {
          id: "team",
          authorPath: "ctx.team",
          runtimes: ["frontend"],
          platforms: ["desktop"],
          methods: [
            {
              id: "team.start",
              enforcement: "active",
              requiredPermissions: ["session:read", "session:write"],
            },
          ],
        },
      ],
      capabilities: [{ id: "tools" }],
      permissions: ["session:read"],
      pluginPoints: [{ id: "chat.input.actions" }],
      manifestContributions: [{ field: "commands" }],
      pathFields: [{ path: "extensions[].entry" }],
    }
    assert.throws(
      () => validateApiSurfaceCompatibility(mutated, baseline),
      (err) =>
        /tightened enforcement on method team\.start/.test(err.message) &&
        /added required permission session:write/.test(err.message) &&
        /removed capability compaction-strategy/.test(err.message) &&
        /removed permission removed:perm/.test(err.message) &&
        /removed plugin point chat\.compaction-strategy/.test(err.message) &&
        /removed manifest contribution compactionStrategies/.test(err.message) &&
        /removed pathField removedField/.test(err.message)
    )
  })
})
