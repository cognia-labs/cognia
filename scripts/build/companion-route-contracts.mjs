/**
 * What each documented companion route that is not an RPC command takes and
 * answers: request body, headers, status codes, media types.
 *
 * Every route `protocol/companion-api-routes.json` documents and no other part
 * of `gen-companion-api.mjs` describes must have an entry here. The generator
 * refuses a route whose success answer nobody wrote down
 * (`undescribedSuccesses`), so a new route cannot ship as "Successful
 * response.".
 */

const schemaRef = (name) => ({ $ref: `#/components/schemas/${name}` })
const json = (schema, description, extra = {}) => ({
  description,
  ...extra,
  content: {
    "application/json": { schema: typeof schema === "string" ? schemaRef(schema) : schema },
  },
})
const body = (schema) => ({
  required: true,
  content: {
    "application/json": { schema: typeof schema === "string" ? schemaRef(schema) : schema },
  },
})
const string = (description, extra = {}) => ({
  type: "string",
  ...extra,
  ...(description ? { description } : {}),
})
const count = (description) => ({
  type: "integer",
  minimum: 0,
  ...(description ? { description } : {}),
})
/** An object that lists every field the host sends. */
const answer = (properties, optional = [], description) => ({
  type: "object",
  ...(description ? { description } : {}),
  required: Object.keys(properties).filter((name) => !optional.includes(name)),
  properties,
})
/** A request object: the host refuses a field it does not know. */
const request = (properties, required = [], description) => ({
  ...answer(properties, [], description),
  required,
  additionalProperties: false,
})
const list = (items) => ({ type: "array", items })
const orNull = (type) => ({ type: [type, "null"] })
const query = (name, schema, required = false, description) => ({
  in: "query",
  name,
  required,
  schema,
  ...(description ? { description } : {}),
})
const header = (name, schema, required = false, description) => ({
  in: "header",
  name,
  required,
  schema,
  description,
})

const millis = (description) => ({ type: "integer", format: "int64", description })
const millisAt = millis("Unix milliseconds.")

const problems = (...statuses) =>
  Object.fromEntries(
    statuses.map((status) => [
      status,
      {
        $ref:
          status === 401 || status === 403
            ? "#/components/responses/AuthenticationRejected"
            : "#/components/responses/PublicApiError",
      },
    ]),
  )
const serviceProblems = (...statuses) =>
  Object.fromEntries(
    statuses.map((status) => [
      status,
      {
        $ref:
          status === 401 || status === 403
            ? "#/components/responses/ServiceTokenRejected"
            : "#/components/responses/HeadlessRpcError",
      },
    ]),
  )

const SOCKET_UPGRADE = {
  101: { description: "WebSocket upgrade accepted." },
  200: { description: "WebSocket handshake accepted by tooling that models upgrades as success." },
  401: { $ref: "#/components/responses/AuthenticationRejected" },
  403: { $ref: "#/components/responses/AuthenticationRejected" },
  426: { description: "A WebSocket upgrade is required." },
  503: { $ref: "#/components/responses/PublicApiError" },
}
const socketTicket = (channel) =>
  query(
    "ticket",
    { type: "string" },
    true,
    `60-second, path-bound, single-use ticket from POST /api/auth/socket-ticket with channel \`${channel}\`.`,
  )

/**
 * A durable event stream: `id` is the event's sequence, so a client that
 * reconnects sends the last one it saw and misses nothing.
 */
const eventStream = (description, event) => ({
  description,
  headers: { "Cache-Control": { schema: { type: "string" } } },
  content: {
    "text/event-stream": {
      schema: { type: "string", description: "Server-sent event frames." },
      "x-cognia-sse-data": schemaRef(event),
    },
  },
})
const LAST_EVENT_ID = header(
  "Last-Event-ID",
  { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
  false,
  "The id of the last event the client saw. The stream continues after it; absent or 0 starts at the first event.",
)

const RUN_EVENTS = eventStream(
  "The run's events from the cursor on, then new ones until the run ends. A comment line keeps an idle stream open. When a later read fails, the stream ends with an `error` event under the last delivered id: reconnect with that id to continue.",
  "WorkflowRunEvent",
)

const IDEMPOTENCY_KEY = header(
  "Idempotency-Key",
  { type: "string", minLength: 1, maxLength: 256 },
  true,
  "Opaque key for this request. A repeat with the same key answers with the first request's run instead of starting another.",
)
const CHALLENGE_PROOF = [
  header(
    "x-cognia-challenge-token",
    { type: "string" },
    false,
    "For an anonymous session: the challenge token a 429 `anonymous_challenge_required` answer carried in `details`.",
  ),
  header(
    "x-cognia-challenge-proof",
    { type: "string" },
    false,
    "The solution to that challenge. Sent together with the token.",
  ),
]
const CSV_ANSWER = (description, headers) => ({
  description,
  ...(headers ? { headers } : {}),
  content: { "text/csv": { schema: { type: "string" } } },
})

const APP_TAGS = ["workflow-apps"]
/** Every application route is rate limited and crosses the runtime bridge. */
const appProblems = (...statuses) => problems(400, 401, 403, 404, 429, 500, 502, 503, ...statuses)

const DIFY_TAGS = ["workflow-apps-dify"]
const DIFY_USER = query(
  "user",
  { type: "string", minLength: 1 },
  true,
  "The application's own id for its end user. It scopes conversations and runs; it is not an identity claim.",
)

const BATCH_JOB = {
  202: json("WorkflowAppBatchJob", "The job after the request was accepted."),
  ...appProblems(),
}

const AGENT_BRIDGE_IDENTITY = schemaRef("BridgeIdentity")
const BRAIN_REFUSAL = answer(
  {
    reason: { type: "string", enum: ["protocol_mismatch", "contract_mismatch"] },
    atMs: millisAt,
    brain: AGENT_BRIDGE_IDENTITY,
    server: AGENT_BRIDGE_IDENTITY,
  },
  [],
  "Why the server last refused its brain: the two come from different builds (ADR-0224).",
)
const PARKED_REASON = { type: "string", enum: ["refused", "safeBootFailed"] }

/** Component schemas the operations below refer to. */
export const ROUTE_SCHEMAS = {
  LivenessReport: answer({
    status: { type: "string", const: "live" },
    version: string("The server's version."),
  }),
  HealthReport: answer(
    {
      version: string("The server's version."),
      fingerprint: string("The pinned TLS certificate fingerprint."),
      advertised_port: count(),
      server_id: string("Stable id of this installation. It survives a certificate change."),
      headlessContract: {
        oneOf: [
          answer({
            schemaVersion: { type: "integer" },
            catalogHash: { type: "string", pattern: "^[0-9a-f]{64}$" },
            commandCount: count(),
            enforced: { type: "boolean" },
          }),
          answer({ available: { type: "boolean", const: false } }),
        ],
      },
      personBrains: answer(
        {
          configured: { type: "boolean" },
          count: count("How many person brains are running."),
          persons: list(schemaRef("PersonBrainHealth")),
        },
        ["count", "persons"],
        "Only on a host that serves several people.",
      ),
      brain: schemaRef("BrainHealth"),
      sidecar: answer(
        { ready: { type: "boolean" }, restart_count: count() },
        [],
        "Only on a headless host.",
      ),
      gateway: answer(
        {
          running: { type: "boolean" },
          boundPort: { type: ["integer", "null"] },
          snapshotGeneratedAtMs: { type: ["integer", "null"], format: "int64" },
          snapshotProviderCount: count(),
          profileVersion: { type: ["integer", "null"] },
          activeTickets: count(),
        },
        ["boundPort", "snapshotGeneratedAtMs", "snapshotProviderCount", "profileVersion", "activeTickets"],
        "The LLM gateway. Only on a headless host.",
      ),
      runtimes: answer(
        {
          degraded: { type: "boolean" },
          ready: { type: "boolean" },
          bootstrapped: { type: ["boolean", "null"] },
          failed: list({ type: "string" }),
          failedRequired: list({ type: "string" }),
          restartingRequired: list({ type: "string" }),
          warnings: list({ type: "string" }),
        },
        [],
        "The brain's background runtimes. Only on a headless host.",
      ),
    },
    ["personBrains", "brain", "sidecar", "gateway", "runtimes"],
  ),
  PersonBrainHealth: answer({
    accountId: { type: "string" },
    lastUsedMs: millisAt,
    running: { type: "boolean" },
    parked: { type: "boolean" },
    restartCount: count(),
    ready: { type: "boolean" },
    inFlight: count(),
    rssBytes: count(),
  }),
  BrainHealth: answer(
    {
      configured: { type: "boolean", description: "False on a headless host started without a brain; no other field is then present." },
      running: { type: "boolean" },
      ready: { type: "boolean" },
      restart_count: count("Times a brain was started since the server started."),
      rss_bytes: count("0 when unknown."),
      version: orNull("string"),
      refusal: { oneOf: [BRAIN_REFUSAL, { type: "null" }] },
      parked: { type: "boolean", description: "Nothing starts the brain again until it is replaced or an administrator restarts it." },
      parked_reason: PARKED_REASON,
      startup: {
        ...answer({
          bootId: { type: "string" },
          revision: count(),
          mode: { type: "string", enum: ["normal", "safe", "minimal"] },
          skipUserPlugins: { type: "boolean" },
          plugins: list({ type: "object", additionalProperties: true }),
          replaysHeld: { type: "boolean" },
        }),
        description: "What the brain's start held back (ADR-0260). `/readyz` summarizes it as `recovery`.",
      },
    },
    ["running", "ready", "restart_count", "rss_bytes", "version", "refusal", "parked", "parked_reason", "startup"],
    "The supervised brain. Only on a headless host.",
  ),
  ReadinessReport: answer(
    {
      status: { type: "string", enum: ["ready", "not_ready"] },
      bootId: string("Random id of this server process."),
      configRevision: orNull("string"),
      checks: answer(
        {
          draining: { type: "boolean" },
          acceptingWrites: { type: "boolean" },
          storage: { type: "boolean" },
          brain: { type: "boolean" },
          sidecar: { type: "boolean" },
          gateway: { type: "boolean" },
          configRevision: { type: "boolean" },
          headlessContract: { type: "boolean" },
          personBrains: { type: "boolean", description: "Only on a headless host." },
          bootstrapped: { type: "boolean" },
          requiredRuntimes: { type: "boolean" },
          failedRequiredRuntimes: list({ type: "string" }),
          restartingRequiredRuntimes: list({ type: "string" }),
        },
        ["personBrains"],
      ),
      brainRefusal: BRAIN_REFUSAL,
      reason: string("Why waiting will not make the host ready.", { enum: ["brainParked"] }),
      parkedReason: PARKED_REASON,
      mode: { type: "string", enum: ["normal", "safe", "minimal"] },
      recovery: answer(
        {
          mode: { type: "string", enum: ["normal", "safe", "minimal"] },
          reason: { type: "string" },
          userPluginsSkipped: { type: "boolean" },
          skippedPlugins: list({ type: "string" }),
          heldPlugins: orNull("integer"),
          replaysHeld: { type: "boolean" },
          heldReplays: orNull("integer"),
        },
        [],
        "What this start holds back (ADR-0260). Safe boot is ready, so it is reported here and not as a failed check.",
      ),
      degraded: { type: "boolean" },
      failedRuntimes: list({ type: "string" }),
    },
    ["brainRefusal", "reason", "parkedReason", "mode", "recovery", "degraded", "failedRuntimes"],
  ),

  WorkerRegisterRequest: request(
    {
      tenantId: { type: "string" },
      enrollment: string("Single-use secret from POST /api/worker-enrollments."),
      challengeId: { type: "string" },
      challengeNonce: { type: "string" },
      deviceId: { type: "string" },
      displayName: { type: "string" },
      publicKeyPem: { type: "string" },
      proof: string("Signature over the challenge by the key being registered."),
    },
    ["enrollment", "challengeId", "challengeNonce", "deviceId", "displayName", "publicKeyPem", "proof"],
  ),
  WorkerRegisterResponse: answer({
    deviceId: { type: "string" },
    tenantId: { type: "string" },
    role: { type: "string", const: "member" },
    capabilities: list({ type: "string" }),
    serverVersion: { type: "string" },
  }),
  BrowserRegisterRequest: request(
    {
      tenantId: { type: "string" },
      enrollment: string("Single-use secret the host's pairing screen shows."),
      challengeId: { type: "string" },
      challengeNonce: { type: "string" },
      deviceId: { type: "string" },
      displayName: { type: "string" },
      publicKeyPem: { type: "string" },
      proof: string("Signature over the challenge by the key being registered."),
      extensionOrigin: string("The extension's origin. The device stays bound to it."),
    },
    [
      "enrollment",
      "challengeId",
      "challengeNonce",
      "deviceId",
      "displayName",
      "publicKeyPem",
      "proof",
      "extensionOrigin",
    ],
  ),
  BrowserRegisterResponse: answer({
    deviceId: { type: "string" },
    tenantId: { type: "string" },
    role: { type: "string", const: "member" },
    capabilities: list({ type: "string" }),
    extensionOrigin: { type: "string" },
    serverVersion: { type: "string" },
  }),
  DeviceStateChange: answer({
    deviceId: { type: "string" },
    previousState: { type: "string" },
    state: { type: "string" },
    changed: { type: "boolean", description: "False when the device already was in that state." },
  }),
  DeviceForgotten: answer({ forgottenDeviceId: { type: "string" } }),
  WorkerEnrollmentRequest: request({
    ttlSeconds: { type: "integer", minimum: 1, maximum: 3600, default: 600 },
  }),
  WorkerEnrollmentResponse: answer({
    enrollment: string("Single-use secret for POST /api/auth/worker/register."),
    expiresIn: { type: "integer", format: "int64", description: "Seconds." },
  }),
  SandboxPreviewList: answer({
    items: list(
      answer({
        id: { type: "string" },
        projectId: { type: "string" },
        workspaceId: { type: "string" },
        resolvedPort: { type: "integer", minimum: 1, maximum: 65535 },
        expiresAt: { type: "integer", format: "int64" },
        relayPath: string("Where this device opens the preview. An opaque proxy."),
      }),
    ),
  }),

  WorkflowAppBootstrap: answer({
    app: answer(
      {
        slug: { type: "string" },
        kind: { type: "string", enum: ["workflow", "chatflow"] },
        releaseId: { type: "string" },
        blocks: list({
          type: "object",
          required: ["id", "type"],
          properties: {
            id: { type: "string" },
            type: { type: "string", enum: ["header", "input-form", "chat", "result", "footer"] },
            showDescription: { type: "boolean" },
            submitLabel: { type: "string" },
            showSources: { type: "boolean" },
            allowCopy: { type: "boolean" },
            text: { type: "string" },
          },
        }),
        localized: {
          type: "object",
          description: "Page texts by locale (`en`, `zh-CN`).",
          additionalProperties: answer(
            {
              title: { type: "string" },
              description: { type: "string" },
              welcomeMessage: { type: "string" },
              inputSubmitLabel: { type: "string" },
              legalConsentLabel: { type: "string" },
            },
            ["description", "welcomeMessage", "inputSubmitLabel", "legalConsentLabel"],
          ),
        },
        theme: answer({ primaryColor: { type: "string" }, logoUrl: { type: "string" } }, ["logoUrl"]),
        inputSchema: {
          type: "object",
          additionalProperties: true,
          description: "JSON Schema of the run input, as the published workflow declares it.",
        },
        legal: answer(
          {
            requireConsent: { type: "boolean" },
            termsUrl: { type: "string" },
            privacyUrl: { type: "string" },
          },
          ["termsUrl", "privacyUrl"],
        ),
        resultSharing: answer(
          { enabled: { type: "boolean" }, defaultTtlSeconds: { type: "integer" } },
          ["defaultTtlSeconds"],
        ),
      },
      ["inputSchema"],
    ),
    sessionToken: string("Bearer token for the application's other routes."),
  }),
  WorkflowAppEmbedToken: answer({
    sessionToken: string("Session token bound to the embedding origin."),
  }),
  WorkflowAppRunRequest: request({
    input: { description: "The run input. Its shape is the application's `inputSchema`." },
    legalConsentGranted: { type: "boolean", default: false },
    responseMode: { type: "string", enum: ["blocking", "streaming"], default: "blocking" },
  }),
  WorkflowAppRunAccepted: answer({
    runId: { type: "string" },
    releaseId: { type: "string" },
    status: { type: "string", const: "accepted" },
  }),
  WorkflowAppRunView: {
    allOf: [
      schemaRef("WorkflowRunView"),
      {
        type: "object",
        properties: {
          placement: answer(
            {
              state: { type: "string", enum: ["dispatching", "accepted", "refused", "settled"] },
              reachable: { type: "boolean", const: false },
            },
            ["reachable"],
            "Present when the run executes on another host. `reachable` is false while that host does not answer.",
          ),
        },
      },
    ],
  },
  WorkflowRunCancelled: answer({
    runId: { type: "string" },
    cancelled: { type: "boolean", description: "False when the run had already ended." },
    mode: { type: "string" },
  }),
  WorkflowRunEvent: answer(
    {
      runId: { type: "string" },
      sequence: count("The frame's SSE id."),
      type: string("The frame's SSE event name."),
      timestamp: { type: "string" },
      stepId: { type: "string" },
      level: { type: "string" },
      payload: {
        description:
          "Redacted event details. Their shape depends on `type`. An `error` event, which is the stream's own and not the run's, carries `{code, message, status, requestId}`.",
      },
    },
    ["stepId", "level", "payload"],
  ),
  WorkflowAppChatRequest: request(
    {
      query: { type: "string", minLength: 1 },
      conversationId: string("Omit to start a conversation."),
      expectedRevision: count("The conversation revision the client last saw."),
      legalConsentGranted: { type: "boolean", default: false },
    },
    ["query"],
  ),
  WorkflowAppChatAnswer: answer({
    conversationId: { type: "string" },
    conversationRevision: count(),
    messageId: { type: "string" },
    runId: { type: "string" },
    answer: answer(
      {
        text: { type: "string" },
        content: { description: "Structured answer content, as the workflow produced it." },
        citations: list(
          answer(
            {
              sourceId: { type: "string" },
              documentId: { type: "string" },
              revisionId: { type: "string" },
              chunkId: { type: "string" },
              label: { type: "string" },
              location: { type: "string" },
              previewUrl: { type: "string" },
            },
            ["label", "location", "previewUrl"],
          ),
        ),
        files: list(
          answer(
            { ref: { type: "string" }, name: { type: "string" }, mediaType: { type: "string" } },
            ["name", "mediaType"],
          ),
        ),
        suggestions: list({ type: "string" }),
      },
      ["text", "content"],
    ),
    reused: {
      type: "boolean",
      description: "True when the idempotency key named a message that was already answered.",
    },
  }),
  WorkflowAppFeedbackRequest: request(
    {
      rating: { type: "string", enum: ["like", "dislike"] },
      input: { type: "string", minLength: 1 },
      output: { type: "string", minLength: 1 },
      correction: { type: "string" },
      tags: list({ type: "string" }),
      runId: { type: "string" },
      conversationId: { type: "string" },
      messageId: { type: "string" },
      legalConsentGranted: { type: "boolean", default: false },
    },
    ["rating", "input", "output"],
  ),
  WorkflowAppFeedbackReceipt: answer({ id: { type: "string" }, status: { type: "string" } }),
  WorkflowResultShareRequest: request({
    ttlSeconds: { type: "integer", minimum: 60, maximum: 2592000 },
  }),
  WorkflowResultShare: answer(
    {
      code: { type: "string" },
      url: string("The share link. Its fragment holds the decryption key and never reaches a server."),
      expiresAt: millisAt,
    },
    ["expiresAt"],
  ),
  WorkflowResultShareRevoked: answer({ revoked: { type: "boolean", const: true } }),
  WorkflowAppMcpRequest: {
    type: "object",
    description: "One JSON-RPC 2.0 message of the Model Context Protocol.",
    required: ["jsonrpc", "method"],
    properties: {
      jsonrpc: { type: "string", const: "2.0" },
      id: { type: ["string", "number", "null"], description: "Absent for a notification." },
      method: { type: "string" },
      params: { type: "object", additionalProperties: true },
    },
  },
  WorkflowAppMcpResponse: {
    type: "object",
    required: ["jsonrpc", "id"],
    properties: {
      jsonrpc: { type: "string", const: "2.0" },
      id: { type: ["string", "number", "null"] },
      result: { description: "As MCP defines it for the method." },
      error: answer(
        { code: { type: "integer" }, message: { type: "string" }, data: {} },
        ["data"],
      ),
    },
  },
  WorkflowAppBatchRequest: request(
    {
      csv: string("Header row, then one row per run. GET …/batch-template answers the header.", {
        minLength: 1,
      }),
      concurrency: { type: "integer", minimum: 1, maximum: 16 },
      deadlineMs: { type: "integer", minimum: 60000, maximum: 2592000000 },
      legalConsentGranted: { type: "boolean", default: false },
    },
    ["csv"],
  ),
  WorkflowAppBatchJob: {
    ...answer(
      {
        id: { type: "string" },
        appSlug: { type: "string" },
        appReleaseId: { type: "string" },
        status: {
          type: "string",
          enum: [
            "queued",
            "running",
            "pausing",
            "paused",
            "cancelling",
            "cancelled",
            "completed",
            "failed",
          ],
        },
        concurrency: count(),
        totalRows: count(),
        queuedRows: count(),
        activeRows: count(),
        waitingRows: count(),
        succeededRows: count(),
        failedRows: count(),
        cancelledRows: count(),
        createdAt: millisAt,
        updatedAt: millisAt,
        expiresAt: millisAt,
        totalDeadlineAt: millisAt,
        completedAt: millisAt,
      },
      ["completedAt"],
      "Batch progress. The host may send further fields of its own bookkeeping.",
    ),
  },
  WorkflowAppBatchPage: answer(
    {
      job: schemaRef("WorkflowAppBatchJob"),
      rows: list(
        answer(
          {
            id: { type: "string" },
            rowNumber: count(),
            input: { type: "object", additionalProperties: true },
            status: {
              type: "string",
              enum: ["queued", "running", "waiting", "succeeded", "failed", "cancelled"],
            },
            attempts: count(),
            runId: { type: "string" },
            output: { description: "The run's output. Its shape is the workflow's." },
            error: answer({ code: { type: "string" }, message: { type: "string" } }),
            createdAt: millisAt,
            updatedAt: millisAt,
            expiresAt: millisAt,
          },
          ["runId", "output", "error"],
        ),
      ),
      nextRowNumber: count("Send as `after_row_number` for the next page. Absent on the last page."),
    },
    ["nextRowNumber"],
  ),
  WorkflowAppHumanInputRequest: answer(
    {
      id: { type: "string" },
      title: { type: "string" },
      message: { type: "string" },
      fields: list(
        answer(
          {
            id: { type: "string" },
            type: {
              type: "string",
              enum: [
                "short-text",
                "long-text",
                "number",
                "boolean",
                "single-select",
                "multi-select",
                "file",
                "file-list",
              ],
            },
            label: { type: "string" },
            description: { type: "string" },
            required: { type: "boolean" },
            sensitive: { type: "boolean" },
            options: list(answer({ value: { type: "string" }, label: { type: "string" } })),
            min: { type: "number" },
            max: { type: "number" },
            accept: list({ type: "string" }),
            maxFiles: { type: "integer" },
          },
          ["description", "required", "sensitive", "options", "min", "max", "accept", "maxFiles"],
        ),
      ),
      actions: list(
        answer(
          {
            id: { type: "string" },
            label: { type: "string" },
            tone: { type: "string", enum: ["primary", "secondary", "destructive"] },
          },
          ["tone"],
        ),
      ),
      completionPolicy: answer(
        { mode: { type: "string", enum: ["any", "all", "quorum"] }, count: { type: "integer" } },
        ["count"],
      ),
      submittedCount: count(),
      createdAt: millisAt,
      expiresAt: millisAt,
    },
    ["message"],
  ),
  WorkflowAppHumanInputSubmission: request(
    {
      actionId: { type: "string", minLength: 1 },
      values: {
        type: "object",
        description: "One value per field id. A file field takes the `ref` of an uploaded file.",
        additionalProperties: {
          type: ["string", "number", "boolean", "array", "null"],
          items: { type: "string" },
        },
      },
    },
    ["actionId", "values"],
  ),
  WorkflowAppHumanInputReceipt: answer({
    requestId: { type: "string" },
    completed: { type: "boolean", description: "False while the request waits for other people." },
    submittedAt: millisAt,
  }),
  WorkflowAppUploadedFile: answer({
    ref: string("Use it as the field's value when submitting."),
    name: { type: "string" },
    mediaType: { type: "string" },
    size: count(),
  }),

  DifyWorkflowRunRequest: {
    type: "object",
    required: ["user"],
    properties: {
      inputs: { type: "object", additionalProperties: true },
      response_mode: { type: "string", enum: ["blocking", "streaming"], default: "blocking" },
      user: { type: "string", minLength: 1 },
      files: list({ type: "object", additionalProperties: true }),
    },
  },
  DifyWorkflowRun: answer({
    workflow_run_id: { type: "string" },
    task_id: { type: "string" },
    data: answer({
      id: { type: "string" },
      workflow_id: { type: "string" },
      status: { type: "string" },
      outputs: { description: "The workflow's output." },
      error: orNull("string"),
      elapsed_time: { type: "number", description: "Seconds." },
      total_tokens: count(),
      total_steps: count(),
      created_at: { type: "integer", description: "Unix seconds." },
      finished_at: orNull("integer"),
    }),
  }),
  DifyWorkflowEvent: {
    type: "object",
    description:
      "Dify names the event in the data, not in the SSE `event` field. An `error` event ends a stream whose run could no longer be read, with the `status`, `code` and `message` a blocking call would have answered.",
    required: ["event"],
    properties: {
      event: { type: "string" },
      task_id: { type: "string" },
      workflow_run_id: { type: "string" },
      data: { description: "Event details. Their shape depends on `event`." },
      status: { type: "integer" },
      code: { type: "string" },
      message: { type: "string" },
    },
  },
  DifyUserRequest: {
    type: "object",
    required: ["user"],
    properties: { user: { type: "string", minLength: 1 } },
  },
  DifyStopResult: answer({ result: { type: "string", enum: ["success", "already_finished"] } }),
  DifyChatRequest: {
    type: "object",
    required: ["query", "user"],
    properties: {
      query: { type: "string", minLength: 1 },
      inputs: { type: "object", additionalProperties: true },
      response_mode: { type: "string", enum: ["blocking", "streaming"], default: "blocking" },
      user: { type: "string", minLength: 1 },
      conversation_id: string("Empty or absent starts a conversation."),
      files: list({ type: "object", additionalProperties: true }),
    },
  },
  DifyChatAnswer: answer({
    event: { type: "string", const: "message" },
    task_id: { type: "string" },
    id: { type: "string" },
    message_id: { type: "string" },
    conversation_id: { type: "string" },
    mode: { type: "string" },
    answer: { type: "string" },
    metadata: {
      type: "object",
      additionalProperties: true,
      properties: { citations: list({ type: "object", additionalProperties: true }) },
    },
    created_at: { type: "integer", description: "Unix seconds." },
  }),
  DifyChatEvent: {
    type: "object",
    description:
      "`message` carries the whole answer, `message_end` only the ids. The answer is complete before the stream opens, so no error event can follow.",
    required: ["event"],
    properties: {
      event: { type: "string", enum: ["message", "message_end"] },
      task_id: { type: "string" },
      message_id: { type: "string" },
      conversation_id: { type: "string" },
      answer: { type: "string" },
      metadata: { type: "object", additionalProperties: true },
      created_at: { type: "integer", description: "Unix seconds." },
    },
  },
  DifyConversationPage: answer({
    limit: { type: "integer" },
    has_more: { type: "boolean" },
    data: list(
      answer({
        id: { type: "string" },
        name: { type: "string" },
        inputs: { type: "object", additionalProperties: true },
        status: { type: "string" },
        created_at: { type: "integer", description: "Unix seconds." },
        updated_at: { type: "integer", description: "Unix seconds." },
      }),
    ),
  }),
  DifyMessagePage: answer({
    limit: { type: "integer" },
    has_more: { type: "boolean" },
    data: list(
      answer({
        id: { type: "string" },
        conversation_id: { type: "string" },
        query: { type: "string" },
        answer: { type: "string" },
        created_at: { type: "integer", description: "Unix seconds." },
      }),
    ),
  }),
  DifyRenameRequest: {
    type: "object",
    required: ["user", "name"],
    properties: {
      user: { type: "string", minLength: 1 },
      name: { type: "string", minLength: 1 },
    },
  },
  DifyConversationName: answer({ id: { type: "string" }, name: { type: "string" } }),
  DifyVariablesRequest: {
    type: "object",
    required: ["user", "variables"],
    properties: {
      user: { type: "string", minLength: 1 },
      variables: { type: "object", additionalProperties: true },
    },
  },
  DifyConversationVariables: answer({
    conversation_id: { type: "string" },
    variables: { type: "object", additionalProperties: true },
  }),
  DifyFeedbackRequest: {
    type: "object",
    required: ["user", "rating"],
    properties: {
      user: { type: "string", minLength: 1 },
      rating: { type: ["string", "null"], enum: ["like", "dislike", null] },
      content: { type: "string" },
    },
  },
  DifyFeedbackResult: answer(
    { result: { type: "string", const: "success" }, feedback_id: { type: "string" } },
    ["feedback_id"],
  ),
  DifyUploadedFile: answer({
    id: { type: "string" },
    name: { type: "string" },
    size: count(),
    extension: orNull("string"),
    mime_type: { type: "string" },
    created_by: { type: "string" },
    created_at: { type: "integer", description: "Unix seconds." },
  }),
}

/** Component schemas of the loopback service plane's routes. */
export const HEADLESS_ROUTE_SCHEMAS = {
  ContentHandle: answer({
    $type: { type: "string" },
    id: { type: "string" },
    size: count(),
    sha256: { type: "string" },
    mediaType: { type: "string" },
    expiresAtMs: millisAt,
  }),
}

const CONTENT_CONTEXT = header(
  "x-cognia-content-context",
  { type: "string", contentEncoding: "base64url" },
  true,
  "base64url (no padding) of the JSON object `{root, generation, pluginId, providerId, permission?, mediaType?}` the handle is bound to.",
)
const MULTIPART = (properties, required) => ({
  required: true,
  content: { "multipart/form-data": { schema: { type: "object", required, properties } } },
})
const FILE_PART = { type: "string", contentMediaType: "application/octet-stream" }
const OPAQUE_RELAY = {
  summary: "Open a managed code-server through the host's relay.",
  description:
    "An authenticated, opaque reverse proxy. Every method and the WebSocket upgrade pass to the code-server behind the relay id, and its answers pass back unchanged. Only the refusals below are the host's own.",
  tags: ["rpc-ide"],
  responses: {
    101: { description: "The code-server accepted a WebSocket upgrade." },
    200: {
      description: "Whatever the code-server answered, with its own status and media type.",
      content: {
        "*/*": {
          schema: {
            type: "string",
            format: "binary",
            "x-cognia-opaque-reason": "The relay forwards another server's bytes.",
          },
        },
      },
    },
    ...problems(401, 403, 404, 502, 503),
  },
}

/**
 * Operations by `<method> <path>`. `operationId`, the security requirement and
 * the path parameters come from the route itself.
 */
export const ROUTE_OPERATIONS = {
  "get /livez": {
    tags: ["health"],
    summary: "Tell whether the server process answers.",
    responses: { 200: json("LivenessReport", "The process is running.") },
  },
  "get /healthz": {
    tags: ["health"],
    summary: "Describe the server and the processes it supervises.",
    description:
      "Unauthenticated, and always 200 while the server answers: read the fields, or use /readyz for a verdict. A desktop host reports only the first five fields.",
    responses: { 200: json("HealthReport", "The server's state.") },
  },
  "get /readyz": {
    tags: ["health"],
    summary: "Tell whether the host takes work.",
    parameters: [
      header(
        "x-cognia-expected-config-revision",
        { type: "string" },
        false,
        "Only ready when the server runs this configuration revision.",
      ),
    ],
    responses: {
      200: json("ReadinessReport", "Ready."),
      503: json(
        "ReadinessReport",
        "Not ready. The body is the same report, not a problem document: `checks` names what is missing.",
      ),
    },
  },
  "post /api/auth/worker/register": {
    tags: ["device-auth"],
    summary: "Register a worker host's key with a worker enrollment.",
    description:
      "The enrollment secret and the signed challenge authenticate this request. It takes no bearer token.",
    requestBody: body("WorkerRegisterRequest"),
    responses: {
      200: json("WorkerRegisterResponse", "Worker registered."),
      ...problems(400, 401, 403, 409, 415, 422, 429, 500, 503),
    },
  },
  "post /api/auth/browser/register": {
    tags: ["device-auth"],
    summary: "Register a Browser Companion's key with a browser enrollment.",
    description:
      "The enrollment secret and the signed challenge authenticate this request. It takes no bearer token.",
    requestBody: body("BrowserRegisterRequest"),
    responses: {
      200: json("BrowserRegisterResponse", "Browser registered."),
      ...problems(400, 401, 403, 409, 415, 422, 429, 500, 503),
    },
  },
  "post /api/devices/{device_id}/suspend": {
    summary: "Suspend a device until it is resumed.",
    responses: {
      200: json("DeviceStateChange", "The device's state."),
      ...problems(400, 401, 403, 404, 409, 503),
    },
  },
  "post /api/devices/{device_id}/resume": {
    summary: "Resume a suspended device.",
    responses: {
      200: json("DeviceStateChange", "The device's state."),
      ...problems(400, 401, 403, 404, 409, 503),
    },
  },
  "post /api/devices/{device_id}/forget": {
    summary: "Delete a revoked device's record.",
    responses: {
      200: json("DeviceForgotten", "The record is gone."),
      ...problems(400, 401, 403, 404, 409, 503),
    },
  },
  "post /api/worker-enrollments": {
    summary: "Issue a single-use secret for registering a worker host.",
    requestBody: body("WorkerEnrollmentRequest"),
    responses: {
      200: json("WorkerEnrollmentResponse", "Enrollment issued."),
      ...problems(400, 401, 403, 409, 415, 422, 503),
    },
  },
  "get /ws/worker": {
    summary: "Connect a worker host with a one-time ticket.",
    description:
      "The worker sends `{\"type\":\"worker_hello\",\"v\":1,\"manifest\":{…}}` as its first text frame. The socket closes when the device loses `agent.worker`.",
    parameters: [socketTicket("worker")],
    responses: SOCKET_UPGRADE,
  },
  "get /ws/browser-companion": {
    summary: "Connect a Browser Companion with a one-time ticket.",
    description:
      "The extension sends its hello first; the host answers `{\"t\":\"welcome\", v, connectionId, driveAllowed, agentProfile}`.",
    parameters: [socketTicket("browser-companion")],
    responses: SOCKET_UPGRADE,
  },
  "get /api/sandbox/previews": {
    summary: "List the sandbox previews shared with this device.",
    responses: {
      200: json("SandboxPreviewList", "Live previews of projects the device may reach."),
      ...problems(401, 403, 503),
    },
  },
  "get /api/workflow-runs/{run_id}/events": {
    operationId: "streamWorkflowRunEvents",
    tags: ["workflow-api"],
    summary: "Stream durable redacted run events after a monotonic cursor.",
    parameters: [LAST_EVENT_ID, { $ref: "#/components/parameters/WorkflowRunId" }],
    responses: {
      200: RUN_EVENTS,
      ...Object.fromEntries(
        [400, 401, 403, 404, 502, 503].map((status) => [
          status,
          { $ref: "#/components/responses/WorkflowApiError" },
        ]),
      ),
    },
  },
  "get /ide/relay/{relay_id}": OPAQUE_RELAY,
  "get /ide/relay/{relay_id}/{tail}": OPAQUE_RELAY,

  "get /api/portal/bootstrap": {
    tags: APP_TAGS,
    summary: "Open the application published on the request's custom domain.",
    description:
      "As GET /api/apps/{app_slug}/bootstrap, with the application found by the request's host name.",
    responses: {
      200: json("WorkflowAppBootstrap", "The published application and a session for it."),
      ...appProblems(),
    },
  },
  "get /api/apps/{app_slug}/bootstrap": {
    tags: APP_TAGS,
    summary: "Open a published application.",
    description:
      "Send no credential for an anonymous application, an OIDC token to sign in, or an earlier session token to renew it.",
    responses: {
      200: json("WorkflowAppBootstrap", "The published application and a session for it."),
      ...appProblems(),
    },
  },
  "get /api/apps/{app_slug}/embed-token": {
    tags: APP_TAGS,
    summary: "Issue a session for an application embedded in another site.",
    parameters: [
      header("Origin", { type: "string", format: "uri" }, true, "The embedding site. The application must allow it."),
    ],
    responses: {
      200: json("WorkflowAppEmbedToken", "Session bound to the embedding origin.", {
        headers: { "Access-Control-Allow-Origin": { schema: { type: "string" } } },
      }),
      ...appProblems(),
    },
  },
  "post /api/apps/{app_slug}/runs": {
    tags: APP_TAGS,
    summary: "Run a published workflow application.",
    parameters: [IDEMPOTENCY_KEY, ...CHALLENGE_PROOF],
    requestBody: body("WorkflowAppRunRequest"),
    responses: {
      200: json("WorkflowAppRunView", "`blocking`: the run once it ended or stopped to wait."),
      202: json("WorkflowAppRunAccepted", "`streaming`: the run was accepted. Follow its events."),
      ...appProblems(409, 415, 422),
    },
  },
  "get /api/apps/{app_slug}/runs/{run_id}": {
    tags: APP_TAGS,
    summary: "Read one of this session's runs.",
    responses: { 200: json("WorkflowAppRunView", "The run."), ...appProblems() },
  },
  "post /api/apps/{app_slug}/runs/{run_id}/cancel": {
    tags: APP_TAGS,
    summary: "Ask one of this session's runs to stop.",
    responses: { 202: json("WorkflowRunCancelled", "The request was recorded."), ...appProblems() },
  },
  "get /api/apps/{app_slug}/runs/{run_id}/events": {
    tags: APP_TAGS,
    summary: "Follow one of this session's runs.",
    parameters: [LAST_EVENT_ID],
    responses: {
      200: RUN_EVENTS,
      ...appProblems(),
    },
  },
  "post /api/apps/{app_slug}/chat-messages": {
    tags: APP_TAGS,
    summary: "Send a message to a published chat application.",
    parameters: [IDEMPOTENCY_KEY, ...CHALLENGE_PROOF],
    requestBody: body("WorkflowAppChatRequest"),
    responses: {
      200: json("WorkflowAppChatAnswer", "The complete answer."),
      ...appProblems(409, 415, 422),
    },
  },
  "post /api/apps/{app_slug}/feedback": {
    tags: APP_TAGS,
    summary: "Rate an answer.",
    requestBody: body("WorkflowAppFeedbackRequest"),
    responses: {
      201: json("WorkflowAppFeedbackReceipt", "Feedback stored for review."),
      ...appProblems(415, 422),
    },
  },
  "post /api/apps/{app_slug}/runs/{run_id}/shares": {
    tags: APP_TAGS,
    summary: "Publish a run's result under a link.",
    requestBody: body("WorkflowResultShareRequest"),
    responses: {
      201: json("WorkflowResultShare", "The share."),
      ...appProblems(413, 415, 422),
    },
  },
  "delete /api/apps/{app_slug}/result-shares/{code}": {
    tags: APP_TAGS,
    summary: "End a result share.",
    responses: { 200: json("WorkflowResultShareRevoked", "The link no longer works."), ...appProblems() },
  },
  "post /api/apps/{app_slug}/mcp": {
    tags: APP_TAGS,
    summary: "Call a published application as an MCP server.",
    description: "The bearer is an application API key with MCP access, not a session token.",
    requestBody: body("WorkflowAppMcpRequest"),
    responses: {
      200: json("WorkflowAppMcpResponse", "The JSON-RPC answer, also when it carries an `error`."),
      202: {
        description: "A notification was accepted.",
        "x-cognia-empty-body": "JSON-RPC answers a notification with nothing.",
      },
      ...appProblems(415, 422),
    },
  },
  "get /api/apps/{app_slug}/batch-template": {
    tags: APP_TAGS,
    summary: "Download the CSV header for a batch.",
    responses: { 200: CSV_ANSWER("The header row."), ...appProblems() },
  },
  "post /api/apps/{app_slug}/batches": {
    tags: APP_TAGS,
    summary: "Run an application once per CSV row.",
    parameters: [IDEMPOTENCY_KEY, ...CHALLENGE_PROOF],
    requestBody: body("WorkflowAppBatchRequest"),
    responses: { ...BATCH_JOB, ...problems(409, 413, 415, 422) },
  },
  "get /api/apps/{app_slug}/batches/{job_id}": {
    tags: APP_TAGS,
    summary: "Read a batch and one page of its rows.",
    parameters: [
      query("after_row_number", count(), false, "`nextRowNumber` of the page before."),
      query("limit", { type: "integer", minimum: 1, maximum: 200 }),
    ],
    responses: { 200: json("WorkflowAppBatchPage", "The batch."), ...appProblems() },
  },
  "post /api/apps/{app_slug}/batches/{job_id}/pause": {
    tags: APP_TAGS,
    summary: "Start no further rows of a batch.",
    responses: BATCH_JOB,
  },
  "post /api/apps/{app_slug}/batches/{job_id}/resume": {
    tags: APP_TAGS,
    summary: "Continue a paused batch.",
    responses: BATCH_JOB,
  },
  "post /api/apps/{app_slug}/batches/{job_id}/cancel": {
    tags: APP_TAGS,
    summary: "End a batch.",
    responses: BATCH_JOB,
  },
  "get /api/apps/{app_slug}/batches/{job_id}/export": {
    tags: APP_TAGS,
    summary: "Download a batch's rows and results as CSV.",
    responses: {
      200: CSV_ANSWER("One line per row.", {
        "Content-Disposition": { schema: { type: "string" } },
      }),
      ...appProblems(),
    },
  },
  "get /api/apps/{app_slug}/human-input": {
    tags: APP_TAGS,
    summary: "List what this session's runs ask the person.",
    responses: {
      200: json(list(schemaRef("WorkflowAppHumanInputRequest")), "Requests that wait for an answer."),
      ...appProblems(),
    },
  },
  "post /api/apps/{app_slug}/human-input/{request_id}/submit": {
    tags: APP_TAGS,
    summary: "Answer a human-input request.",
    requestBody: body("WorkflowAppHumanInputSubmission"),
    responses: {
      200: json("WorkflowAppHumanInputReceipt", "The answer was stored."),
      ...appProblems(409, 415, 422),
    },
  },
  "post /api/apps/{app_slug}/human-input/{request_id}/files": {
    tags: APP_TAGS,
    summary: "Upload a file for a file field.",
    requestBody: MULTIPART(
      { fieldId: { type: "string" }, file: FILE_PART },
      ["fieldId", "file"],
    ),
    responses: {
      201: json("WorkflowAppUploadedFile", "The stored file."),
      ...appProblems(413, 415),
    },
  },

  "post /v1/workflows/run": {
    tags: DIFY_TAGS,
    summary: "Run a workflow application (Dify-compatible).",
    parameters: [IDEMPOTENCY_KEY],
    requestBody: body("DifyWorkflowRunRequest"),
    responses: {
      200: {
        description:
          "`blocking`: the finished run as JSON. `streaming`: its events as they happen. The stream cannot be resumed.",
        content: {
          "application/json": { schema: schemaRef("DifyWorkflowRun") },
          "text/event-stream": {
            schema: { type: "string", description: "Server-sent event frames." },
            "x-cognia-sse-data": schemaRef("DifyWorkflowEvent"),
          },
        },
      },
      ...appProblems(409, 415, 422),
    },
  },
  "get /v1/workflows/run/{run_id}": {
    tags: DIFY_TAGS,
    summary: "Read a workflow run (Dify-compatible path).",
    description: "The body is Cognia's run view, not Dify's.",
    parameters: [DIFY_USER],
    responses: { 200: json("WorkflowAppRunView", "The run."), ...appProblems() },
  },
  "post /v1/workflows/tasks/{task_id}/stop": {
    tags: DIFY_TAGS,
    summary: "Stop a workflow run (Dify-compatible).",
    requestBody: body("DifyUserRequest"),
    responses: { 200: json("DifyStopResult", "The request was recorded."), ...appProblems(415, 422) },
  },
  "post /v1/chat-messages": {
    tags: DIFY_TAGS,
    summary: "Send a chat message (Dify-compatible).",
    parameters: [IDEMPOTENCY_KEY],
    requestBody: body("DifyChatRequest"),
    responses: {
      200: {
        description: "`blocking`: the answer as JSON. `streaming`: a `message` and a `message_end` event.",
        content: {
          "application/json": { schema: schemaRef("DifyChatAnswer") },
          "text/event-stream": {
            schema: { type: "string", description: "Server-sent event frames." },
            "x-cognia-sse-data": schemaRef("DifyChatEvent"),
          },
        },
      },
      ...appProblems(409, 415, 422),
    },
  },
  "post /v1/chat-messages/{task_id}/stop": {
    tags: DIFY_TAGS,
    summary: "Stop a chat answer (Dify-compatible).",
    requestBody: body("DifyUserRequest"),
    responses: { 200: json("DifyStopResult", "The request was recorded."), ...appProblems(415, 422) },
  },
  "get /v1/conversations": {
    tags: DIFY_TAGS,
    summary: "List a user's conversations (Dify-compatible).",
    parameters: [
      DIFY_USER,
      query("last_id", { type: "string" }, false, "The last conversation of the page before."),
      query("limit", { type: "integer", minimum: 1, maximum: 100 }),
    ],
    responses: { 200: json("DifyConversationPage", "Conversations, newest first."), ...appProblems() },
  },
  "get /v1/messages": {
    tags: DIFY_TAGS,
    summary: "List a conversation's messages (Dify-compatible).",
    parameters: [
      query("conversation_id", { type: "string", minLength: 1 }, true),
      DIFY_USER,
      query("first_id", { type: "string" }, false, "The first message of the page before."),
      query("limit", { type: "integer", minimum: 1, maximum: 100 }),
    ],
    responses: { 200: json("DifyMessagePage", "Messages."), ...appProblems() },
  },
  "post /v1/conversations/{conversation_id}/name": {
    tags: DIFY_TAGS,
    summary: "Rename a conversation (Dify-compatible).",
    requestBody: body("DifyRenameRequest"),
    responses: {
      200: json("DifyConversationName", "The conversation's name."),
      ...appProblems(415, 422),
    },
  },
  "delete /v1/conversations/{conversation_id}": {
    tags: DIFY_TAGS,
    summary: "Delete a conversation (Dify-compatible).",
    parameters: [DIFY_USER],
    responses: { 204: { description: "The conversation is gone." }, ...appProblems() },
  },
  "post /v1/conversations/{conversation_id}/variables": {
    tags: DIFY_TAGS,
    summary: "Set a conversation's variables (Dify-compatible).",
    requestBody: body("DifyVariablesRequest"),
    responses: {
      200: json("DifyConversationVariables", "The conversation's variables."),
      ...appProblems(415, 422),
    },
  },
  "post /v1/messages/{message_id}/feedbacks": {
    tags: DIFY_TAGS,
    summary: "Rate a message (Dify-compatible).",
    requestBody: body("DifyFeedbackRequest"),
    responses: { 200: json("DifyFeedbackResult", "Rating stored."), ...appProblems(415, 422) },
  },
  "post /v1/files/upload": {
    tags: DIFY_TAGS,
    summary: "Upload a file for a later run or message (Dify-compatible).",
    requestBody: MULTIPART({ user: { type: "string" }, file: FILE_PART }, ["user", "file"]),
    responses: {
      201: json("DifyUploadedFile", "The stored file."),
      ...appProblems(413, 415),
    },
  },

  "post /ide/content": {
    tags: ["ide-content"],
    summary: "Store provider bytes and get a handle to them.",
    parameters: [CONTENT_CONTEXT],
    requestBody: {
      required: true,
      content: { "*/*": { schema: { type: "string", format: "binary", maxLength: 67108864 } } },
    },
    responses: {
      200: json("ContentHandle", "The handle. Only the same context can read it."),
      ...serviceProblems(400, 401, 403, 409, 413),
    },
  },
  "get /ide/content/{handle_id}": {
    tags: ["ide-content"],
    summary: "Read the bytes behind a content handle.",
    parameters: [CONTENT_CONTEXT],
    responses: {
      200: {
        description: "The stored bytes, with the media type given when they were stored.",
        content: { "*/*": { schema: { type: "string", format: "binary" } } },
      },
      ...serviceProblems(400, 401, 403, 404),
    },
  },
}

const SUCCESS_WITHOUT_BODY = new Set(["204", "205", "304"])
const SAYS_NOTHING = new Set(["description", "title", "$comment", "examples", "default"])

/** Whether `schema` accepts any value (or any object) and gives no reason. */
function saysNothing(schema, components, seen = new Set()) {
  if (!schema || typeof schema !== "object") return true
  if (typeof schema["x-cognia-opaque-reason"] === "string") return false
  if (typeof schema.$ref === "string") {
    if (seen.has(schema.$ref)) return false
    const name = schema.$ref.match(/^#\/components\/schemas\/(.+)$/)?.[1]
    return saysNothing(components.schemas?.[name], components, new Set([...seen, schema.$ref]))
  }
  const constraints = Object.keys(schema).filter((key) => !SAYS_NOTHING.has(key))
  if (constraints.length === 0) return true
  return (
    schema.type === "object" &&
    constraints.every(
      (key) => key === "type" || (key === "additionalProperties" && saysNothing(schema[key], components)),
    )
  )
}

/**
 * Every documented operation whose success answer a client could not parse:
 * no body and no stated reason for that, or a body the document says nothing
 * about. An RPC answer is judged by its `result`, not by the envelope around
 * it. One sentence per problem.
 */
export function undescribedSuccesses(spec) {
  const components = spec.components ?? {}
  const response = (value) =>
    value?.$ref ? components.responses?.[value.$ref.split("/").pop()] : value
  const errors = []
  for (const [path, item] of Object.entries(spec.paths ?? {})) {
    for (const [method, operation] of Object.entries(item)) {
      if (!operation?.responses) continue
      const where = `${method.toUpperCase()} ${path}`
      // A WebSocket handshake answers 101; its 200 is there for tools only.
      const handshake = operation.responses[101] !== undefined
      const successes = Object.entries(operation.responses).filter(([status]) => /^2/.test(status))
      if (successes.length === 0 && !handshake) errors.push(`${where} documents no success answer`)
      for (const [status, declared] of successes) {
        const answered = response(declared)
        if (!answered?.content) {
          if (
            handshake ||
            SUCCESS_WITHOUT_BODY.has(status) ||
            typeof answered?.["x-cognia-empty-body"] === "string"
          ) {
            continue
          }
          errors.push(
            `${where} answers ${status} with no described body. Describe it in ` +
              `scripts/build/companion-route-contracts.mjs, or say with x-cognia-empty-body why there is none.`,
          )
          continue
        }
        for (const [mediaType, { schema }] of Object.entries(answered.content)) {
          const result =
            path.startsWith("/api/_rpc/") && schema?.properties ? schema.properties.result : schema
          if (saysNothing(result, components)) {
            errors.push(
              `${where} answers ${status} ${mediaType} with a schema that accepts anything. Describe it, ` +
                `or say with x-cognia-opaque-reason why it cannot be described.`,
            )
          }
        }
      }
    }
  }
  return errors
}
