import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { classifyCiImpact } from "../test/coverage-changed.mjs"
import {
  checkBrowserCompanionContract,
  HOST_CONTRACT_INPUTS,
  recordHostContract,
} from "./check-browser-companion-contract.mjs"

const API = `use axum::Json;

pub fn router() -> Router {
    Router::new()
        .route("/api/auth/browser/register", post(browser_register_handler))
        .route("/api/auth/socket-ticket", post(socket_ticket_handler))
}

/// What a browser sends once.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BrowserRegisterRequest {
    tenant_id: Option<String>,
    enrollment: String,
    /// Bound to the device.
    device_id: String,
    #[serde(default)]
    app_version: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct BrowserRegisterResponse {
    device_id: String,
    server_version: &'static str,
}

async fn browser_register_handler(
    State(state): State<SharedState>,
    body: Result<Json<BrowserRegisterRequest>, JsonRejection>,
) -> ApiResult<BrowserRegisterResponse> {
    api_error("enrollment_spent")
}

#[derive(Debug, Deserialize)]
struct SocketTicketRequest {
    channel: SocketChannel,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
enum SocketChannel {
    Terminal,
    #[serde(rename = "browser-companion")]
    BrowserCompanion,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SocketTicketResponse {
    ticket: String,
    expires_in: i64,
}

async fn socket_ticket_handler(
    body: Result<Json<SocketTicketRequest>, JsonRejection>,
) -> ApiResult<SocketTicketResponse> {
    todo!()
}

#[cfg(test)]
mod tests {
    const ONLY_IN_TESTS: &str = "device_revoked";
}
`

const CLIENT = `// Not a call: "/api/auth/device/register".
const submit = (request: Request) => call<Receipt>("browser_context_submit", request)
const list = () =>
  call<Page>(
    "browser_context_list",
    {}
  )
async function call<T>(command: string, args: unknown) {
  return post(\`/api/_rpc/\${command}\`, args)
}
const register = { path: "/api/auth/browser/register", enrollment, deviceId, tenantId }
const ticket = { path: "/api/auth/socket-ticket", channel: "browser-companion" }
const socket = new URL("/ws/browser-companion", baseUrl)
const example = "/api/orders"
type Request = { submissionId: string; captureMode: "page" | "selection" }
type Read = { ticket: string; expiresIn: number; items: unknown[]; status: string }
`

const command = (name, extra = {}) => ({
  name,
  capability: "browser.submit",
  approval: "none",
  idempotency: "required",
  transports: ["http"],
  ...extra,
})

const host = () => ({
  "protocol/companion-api-routes.json": {
    routes: [
      { path: "/api/auth/browser/register", method: "post" },
      { path: "/api/auth/socket-ticket", method: "post" },
      { path: "/ws/browser-companion", method: "get" },
    ],
  },
  "protocol/companion-commands.json": {
    contractVersion: 1,
    commands: [
      command("browser_context_submit"),
      command("browser_context_list", { capability: "browser.read-own" }),
      command("ocr_run"),
    ],
  },
  "protocol/companion-request-schemas.json": {
    commands: {
      browser_context_submit: {
        type: "object",
        description: "Starts a task.",
        required: ["submissionId"],
        properties: {
          submissionId: { type: "string", minLength: 1 },
          captureMode: { type: "string", enum: ["page", "selection", "article"] },
        },
      },
      browser_context_list: { type: "object", properties: {} },
      ocr_run: { type: "object" },
    },
  },
  "protocol/companion-response-schemas.json": {
    $defs: {
      Status: { type: "string", enum: ["queued", "failed"] },
      Page: {
        type: "object",
        "x-cognia-wire-source": "lib/browser-companion/service.ts",
        required: ["items"],
        properties: {
          items: {
            type: "array",
            items: {
              type: "object",
              required: ["status"],
              properties: { status: { $ref: "#/$defs/Status" } },
            },
          },
          capabilityRevision: { type: "string" },
        },
      },
    },
    commands: {
      browser_context_submit: { $ref: "#/$defs/Status" },
      browser_context_list: { $ref: "#/$defs/Page" },
      ocr_run: { type: "object" },
    },
  },
})

async function fixture(run) {
  const root = await mkdtemp(join(tmpdir(), "cognia-companion-contract-"))
  const product = join(root, "product")
  const extension = join(root, "extension")
  const put = async (base, name, content) => {
    await mkdir(dirname(join(base, name)), { recursive: true })
    await writeFile(
      join(base, name),
      typeof content === "string" ? content : JSON.stringify(content, null, 2)
    )
  }
  const files = host()
  for (const [name, content] of Object.entries(files)) await put(product, name, content)
  await put(product, "crates/cognia-companion/src/api.rs", API)
  await put(product, "crates/cognia-problem/src/lib.rs", 'pub const LARGE: &str = "too_large";')
  await put(product, "lib/browser-companion/service.ts", 'throw refuse("unknown_target")')
  await put(product, "lib/browser-companion/service.test.ts", 'expect("target_gone")')
  for (const [shared, vendored, content] of [
    ["packages/companion-client/src/session.ts", "vendor/companion-client/src/session.ts", "1"],
    [
      "packages/companion-client/src/browser-agent-protocol.json",
      "vendor/companion-client/src/browser-agent-protocol.json",
      '{"agentProfile":"agent-safe-v1"}',
    ],
    ["lib/browser/overlay.injected.js", "vendor/overlay/overlay.injected.js", "window.overlay = 1"],
    [
      "lib/browser/automation-core.injected.js",
      "vendor/overlay/automation-core.injected.js",
      "window.core = 1",
    ],
  ]) {
    await put(product, shared, content)
    await put(extension, vendored, content)
  }
  await put(extension, "provenance/source.json", "{}")
  await put(extension, "src/lib/client.ts", CLIENT)
  const codes = (...names) =>
    put(
      extension,
      "src/lib/host-error-codes.ts",
      `export const HOST_ERROR_CODES = [\n${names.map((name) => `  "${name}",`).join("\n")}\n] as const`
    )
  await codes("unknown_target", "too_large", "enrollment_spent")
  await recordHostContract(product, extension, "0".repeat(40))
  /** Changes one Host JSON file. */
  const change = async (name, edit) => {
    edit(files[name])
    await put(product, name, files[name])
  }
  const check = () => checkBrowserCompanionContract(product, extension)
  try {
    await run({ product, extension, put, codes, change, check })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test("an adopted Host passes, and the record holds only what the extension uses", async () => {
  await fixture(async ({ extension, check }) => {
    assert.equal(await check(), 3 + 2 + 3)
    const record = JSON.parse(
      await readFile(join(extension, "provenance/host-contract.json"), "utf8")
    )
    assert.deepEqual(Object.keys(record.routes), [
      "/api/auth/browser/register",
      "/api/auth/socket-ticket",
      "/ws/browser-companion",
    ])
    assert.deepEqual(record.routes["/ws/browser-companion"], { method: "get" })
    assert.deepEqual(Object.keys(record.commands), [
      "browser_context_list",
      "browser_context_submit",
    ])
    // A channel, capture mode or property that is never sent or read is left out.
    const channel = record.routes["/api/auth/socket-ticket"].request.properties.channel
    assert.deepEqual(channel.enum, ["browser-companion"])
    const submit = record.commands.browser_context_submit
    assert.deepEqual(submit.request.properties.captureMode.enum, ["page", "selection"])
    assert.deepEqual(Object.keys(record.commands.browser_context_list.response.properties), [
      "items",
    ])
  })
})

test("Host changes the extension never sees pass", async () => {
  await fixture(async ({ product, put, change, check }) => {
    await change("protocol/companion-commands.json", (json) => {
      json.contractVersion = 2
      json.commands = json.commands.filter(({ name }) => name !== "ocr_run")
    })
    await change("protocol/companion-request-schemas.json", (json) => {
      delete json.commands.ocr_run
      const submit = json.commands.browser_context_submit
      submit.description = "Starts a task!"
      submit.properties.note = { type: "string" }
      submit.properties.captureMode.enum = ["page", "selection"]
    })
    await change("protocol/companion-response-schemas.json", (json) => {
      const page = json.$defs.Page
      page.required.push("total")
      page.properties.total = { type: "integer" }
      delete page.properties.capabilityRevision
    })
    await put(
      product,
      "crates/cognia-companion/src/api.rs",
      API.replace("    Terminal,\n", "").replace(
        "    device_id: String,\n    server_version",
        "    device_id: String,\n    region: String,\n    server_version"
      )
    )
    await put(product, "Cargo.lock", "changed")
    await check()
  })
})

for (const [change, file, edit, problem] of [
  [
    "a request field that became required",
    "protocol/companion-request-schemas.json",
    (json) => json.commands.browser_context_submit.required.push("captureMode"),
    /browser_context_submit request\.captureMode is now required/,
  ],
  [
    "a request field that is gone",
    "protocol/companion-request-schemas.json",
    (json) => delete json.commands.browser_context_submit.properties.captureMode,
    /browser_context_submit request\.captureMode is gone/,
  ],
  [
    "a request value that is refused",
    "protocol/companion-request-schemas.json",
    (json) => json.commands.browser_context_submit.properties.captureMode.enum.shift(),
    /request\.captureMode: no longer accepts page/,
  ],
  [
    "a tighter limit",
    "protocol/companion-request-schemas.json",
    (json) => (json.commands.browser_context_submit.properties.submissionId.minLength = 8),
    /request\.submissionId: minLength was 1, now 8/,
  ],
  [
    "a response field that may be missing",
    "protocol/companion-response-schemas.json",
    (json) => (json.$defs.Page.required = []),
    /browser_context_list response\.items is no longer always sent/,
  ],
  [
    "a response value it does not know",
    "protocol/companion-response-schemas.json",
    (json) => json.$defs.Status.enum.push("paused"),
    /response\.items\[\]\.status: can now be paused/,
  ],
  [
    "another permission",
    "protocol/companion-commands.json",
    (json) => (json.commands[1].capability = "host.observe"),
    /browser_context_list: capability was browser\.read-own, now host\.observe/,
  ],
  [
    "a command that left HTTP",
    "protocol/companion-commands.json",
    (json) => (json.commands[0].transports = ["websocket"]),
    /browser_context_submit: the Host no longer offers it/,
  ],
  [
    "a route that moved",
    "protocol/companion-api-routes.json",
    (json) => (json.routes[2].path = "/ws/companion"),
    /\/ws\/browser-companion: the Host no longer offers it/,
  ],
]) {
  test(`the check names ${change}`, async () => {
    await fixture(async ({ change: apply, check }) => {
      await apply(file, edit)
      await assert.rejects(check(), problem)
    })
  })
}

test("the sign-in types are read from the Host's own handlers", async () => {
  await fixture(async ({ product, put, check }) => {
    const rust = (edit) => put(product, "crates/cognia-companion/src/api.rs", edit(API))
    await rust((api) => api.replace("    enrollment: String", "    invitation: String"))
    await assert.rejects(check(), /register request\.invitation is now required/)
    await rust((api) => api.replace("    expires_in: i64", "    expires_at: i64"))
    await assert.rejects(check(), /socket-ticket response\.expiresIn is gone/)
    await rust((api) => api.replace('rename = "browser-companion"', 'rename = "companion"'))
    await assert.rejects(check(), /request\.channel: no longer accepts browser-companion/)
    // Never a pass because the source could not be read.
    await rust((api) => api.replace("struct BrowserRegisterRequest {", "struct Enrolment {"))
    await assert.rejects(check(), /no longer defines BrowserRegisterRequest/)
    await rust((api) =>
      api.replace(
        "    device_id: String,\n    #[",
        "    #[serde(flatten)]\n    device: Device,\n    #["
      )
    )
    await assert.rejects(check(), /cannot read: device: Device/)
  })
})

test("a command or route the extension starts to use needs a new record", async () => {
  await fixture(async ({ extension, put, check }) => {
    await put(extension, "src/lib/client.ts", `${CLIENT}\ncall<Run>("ocr_run", {})`)
    await assert.rejects(check(), /host-contract\.json does not record ocr_run/)
    await put(extension, "src/lib/client.ts", CLIENT.replace(/const list[\s\S]*?\n  \)\n/, ""))
    await assert.rejects(check(), /records browser_context_list, which is not used/)
    await put(extension, "src/lib/client.ts", CLIENT.replace(/\bcall</g, "invoke<"))
    await assert.rejects(check(), /none of its commands can be read/)
  })
})

test("a record is never written for something this Host does not offer", async () => {
  await fixture(async ({ product, extension, put }) => {
    await put(extension, "src/lib/client.ts", `${CLIENT}\ncall<Run>("browser_context_pin", {})`)
    await assert.rejects(
      recordHostContract(product, extension, "0".repeat(40)),
      /uses browser_context_pin, which this Host does not offer/
    )
  })
})

test("an error code the extension acts on must still be sent, not only tested", async () => {
  await fixture(async ({ codes, check }) => {
    for (const code of ["origin_mismatch", "device_revoked", "target_gone"]) {
      await codes("unknown_target", code)
      await assert.rejects(check(), new RegExp(`acts on "${code}", which the Host never sends`))
    }
  })
})

test("files both sides run must be the same bytes, and the same list", async () => {
  await fixture(async ({ product, extension, put, check }) => {
    await put(product, "lib/browser/overlay.injected.js", "window.overlay = 2")
    await put(product, "lib/browser/automation-core.injected.js", "window.core = 2")
    await put(product, "packages/companion-client/src/nested/auth.ts", "1")
    await put(extension, "vendor/companion-client/src/old.ts", "1")
    await put(product, "packages/companion-client/src/session.test.ts", "tests may differ")
    // One run names all of them.
    await assert.rejects(check(), (error) => {
      assert.match(error.message, /overlay\.injected\.js changed/)
      assert.match(error.message, /automation-core\.injected\.js changed/)
      assert.match(error.message, /nested\/auth\.ts is not in the extension/)
      assert.match(error.message, /old\.ts is no longer in the Host client/)
      assert.doesNotMatch(error.message, /session/)
      return true
    })
  })
})

test("every input selects the extension's CI job", () => {
  for (const input of HOST_CONTRACT_INPUTS) {
    const file = input.endsWith("/") ? `${input}changed.rs` : input
    assert.equal(classifyCiImpact([file]).browserExtension, true, file)
  }
})
