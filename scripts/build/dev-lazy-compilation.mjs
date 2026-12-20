import { createServer } from "node:http"
import { registryOptionalImports } from "./dev-registry-imports.mjs"

// Only existing import() boundaries are eligible. Keep entrypoints, both
// shell selectors, locale selection, startup probes and worker internals
// eager. In particular, defer the document parser and model manager *before*
// they construct a Worker, whose module graph has no Next HMR client.
const optionalImports = [
  /lib\/audio\/transcode\.ts$/,
  /components\/app-shell-mobile\.tsx$/,
  /components\/providers\/initializers\/(editor-lsp-runtime|browser-downloads|glance-publisher|island|chat-copilot|diagnostic-auto-submit)-initializer\.tsx$/,
  /lib\/(external-bridge\/handlers\/connectors|scheduler\/(executors\/)?index|provider-diagnostics\/(companion|refresh)|twin\/runtime\/apply-twin-context|twin\/distill\/job-runner)\.ts$/,
  /lib\/(ocr\/runtime-renderer|plugin\/wasm-bridge\/index|plugin\/api\/project-api|canvas\/monaco-loader|bot\/runtime\/run|scm\/runtime)\.ts$/,
  /lib\/(plugin\/vscode-shim\/lm-handler|twin\/retrieval-domain|squads\/workflow-nodes\/index|connectors\/ports\/conversation-channel)\.ts$/,
  /packages\/provider-embedding\/src\/embedding-utils\.ts$/,
  /node_modules\/(cheerio|jose|tesseract\.js)\//,
  /lib\/ai\/eval\/(browser-execution|service|team-execution)\.ts$/,
  /lib\/(eval\/(prompt|workflow)-evaluation-port|voice\/live\/controller|retrieval\/ingest\/chunk)\.ts$/,
  /lib\/(companion\/desktop-(message|write)-source|plugin\/core\/vscode-loader|knowledge-base\/ports\/retrieval-domain)\.ts$/,
  /hooks\/browser\/(use-browser-downloads|use-selection-to-chat)\.ts$/,
  // Compile the first search, attachment preview/dispatch and embedding
  // adapters into ordinary async chunks. Keep the actual import() calls:
  // a keystroke or send should not wait for a dev rebuild and HMR round trip.
  // Mistral has an optional realtime peer, so keep its existing SDK preload.
  /packages\/provider-core\/src\/core\/client\.ts$/,
  /node_modules\/(ai\/dist\/index\.js|@ai-sdk\/(?!(?:openai|google|cohere|amazon-bedrock)\/)[^/]+\/dist\/index\.js)$/,
  /lib\/ai\/(provider-consumption|operations\/index|media\/provider-generation|tokens\/fallback-estimator|chat\/standalone-engine|agent\/agent-executor|providers\/bedrock-connection)\.ts$/,
  /lib\/(retrieval\/models|decisions\/providers\/decision-sdk|plugin\/api\/ai-provider-api|chat\/attachments\/media-extraction)\.ts$/,
  /hooks\/chat\/use-template-assist\.ts$/,
  /components\/chat\/composer\/artifact-selection-chips\.tsx$/,
  // Rive and the extension parser are static dependencies of these imports.
  // Match the caller's dynamic boundary, before the compiler walks the tree.
  /components\/ai-elements\/persona\.tsx$/,
  /lib\/plugin\/vscode-shim\/openvsx-install-flow\.ts$/,
  /generated\/built-in-skills\/resources\/[^/]+\.generated\.ts$/,
  /components\/providers\/initializers\/(managed-ide-broker|integration-boot|knowledge-agent-boot|desktop-tools|workflow-automation|router-fusion|local-character)/,
  /components\/(a2ui|artifacts|canvas|file-viewer|plugins|workflow\/editor)\//,
  /components\/chat\/(message-list|companion-transcript-messages|session-insights\/|renderers\/)/,
  /components\/inbox\/(conversation-header|history-load-earlier|notices\/notice-area)\.tsx$/,
  /components\/(agent\/team\/gate-modals|context-workbench\/context-workbench|performance\/perf-sparkline-chart|pet\/skins\/|terminal\/terminal-dock)/,
  /hooks\/plugins\/use-plugin-uninstall/,
  // Stop at the external callers. Deferring every import inside the manager
  // would serialize discovery, registration and activation into separate builds.
  /lib\/plugin\/core\/(manager|policy-runtime|toggle-plugin-enabled|validation)\.ts$/,
  /lib\/plugin\/(api\/config-api|cogset\/actions|lifecycle\/updater|package\/marketplace|security\/account-isolation|vscode-shim\/(configuration|setup)-handlers|index)\.ts$/,
  /lib\/(artifacts\/export|export\/|router-fusion\/|skills\/marketplace|support-agent\/knowledge)/,
  /lib\/(cli-bridge\/handlers|connectors\/(bus|history-recovery|host-writes|bootstrap|adapters\/(?!lark))|workflow\/runtime\/(orchestrator|trigger-bridge))/,
  /packages\/(document\/src\/parsers\/|transformers-runtime\/src\/index)/,
  /sidecar\/src\/platform\/net\/egress-guard/,
  /node_modules\/(@shikijs|@jitl|@rive-app|jspdf|mammoth|elkjs|xlsx|pixi\.js|mermaid|pdfjs-dist|recharts|docx|@babel\/parser)\//,
]
const separator = String.raw`[\\/]`

const prefix = "/_cognia/dev/compile"

// Next owns the public dev server, so proxy just Rspack's activation POST to
// its middleware on an ephemeral loopback socket. The browser never connects
// to a second origin. No listener is opened just by reading next.config.ts.
export function createDevLazyCompilation() {
  const patterns = [...optionalImports, ...registryOptionalImports()]
  const test = new RegExp(
    separator + "(?:" + patterns.map((re) => re.source.replaceAll("\\/", separator)).join("|") + ")"
  )
  let middleware
  let server
  let listening

  // Rspack invalidates its watcher for each activation POST. An invalidation
  // during a rebuild can race the module graph used by Next in another tab.
  // Merge the newline-delimited requests into one middleware call per batch.
  let compiling = false
  let timer
  const pending = new Map()

  function schedule() {
    if (!compiling && !timer && pending.size) timer = setTimeout(flush, 16)
  }

  async function flush() {
    timer = undefined
    if (compiling || !pending.size) return
    const [[request, response], ...rest] = pending
    const modules = new Set()
    for (const req of pending.keys()) {
      for (const id of req.body) modules.add(id)
    }
    pending.clear()
    request.body = [...modules]
    try {
      await middleware(request, response, () => response.writeHead(404).end())
    } catch {
      if (!response.headersSent) response.writeHead(500)
      response.end()
    }
    for (const [, other] of rest) other.writeHead(response.statusCode).end()
  }

  function resume() {
    compiling = false
    schedule()
  }

  function listen() {
    server = createServer(async (request, response) => {
      const site = request.headers["sec-fetch-site"]
      if (request.method !== "POST" || request.url !== prefix || (site && site !== "same-origin")) {
        response.writeHead(403).end()
        return
      }
      if (!middleware) {
        response.writeHead(503).end()
        return
      }
      const length = Number(request.headers["content-length"])
      if (!Number.isSafeInteger(length) || length <= 0 || length > 2 ** 20) {
        response.writeHead(413).end()
        return
      }
      const chunks = []
      try {
        for await (const chunk of request) chunks.push(chunk)
      } catch {
        response.writeHead(400).end()
        return
      }
      if (!middleware) {
        response.writeHead(503).end()
        return
      }
      // Rspack keeps an activated import for the life of the compiler. A
      // window closed during a rebuild should leave only live tabs' requests.
      if (response.destroyed) return
      request.body = Buffer.concat(chunks).toString("utf8").split("\n").filter(Boolean)
      pending.set(request, response)
      response.once("close", () => pending.delete(request))
      schedule()
    })
    return new Promise((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", () => {
        server.unref()
        resolve(server.address().port)
      })
    })
  }

  function close() {
    clearTimeout(timer)
    timer = undefined
    compiling = false
    for (const response of pending.values()) response.writeHead(503).end()
    pending.clear()
    middleware = undefined
    server?.close()
    server = undefined
    listening = undefined
  }

  return {
    async rewrites() {
      const port = await (listening ??= listen())
      return [{ source: prefix, destination: `http://127.0.0.1:${port}${prefix}` }]
    },
    configure(config) {
      // Next constructs a second client compiler just for the fallback error
      // page. Binding the middleware to it strands imports in the real app.
      if (config.output.filename?.includes("fallback/")) return
      config.lazyCompilation = { entries: false, imports: true, prefix, test }
      config.plugins.push({
        apply(compiler) {
          middleware = compiler.webpack.lazyCompilationMiddleware(compiler)
          compiler.hooks.watchRun.tap("CogniaDevLazyCompilation", () => {
            compiling = true
          })
          compiler.hooks.afterDone.tap("CogniaDevLazyCompilation", resume)
          compiler.hooks.failed.tap("CogniaDevLazyCompilation", resume)
          compiler.hooks.watchClose.tap("CogniaDevLazyCompilation", close)
          compiler.hooks.shutdown.tap("CogniaDevLazyCompilation", close)
        },
      })
    },
  }
}
