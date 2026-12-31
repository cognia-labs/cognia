import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { pathToFileURL } from "node:url"

import {
  applyLspWorkspaceEdit,
  createDiagnosticPuller,
  registerManagedProtocols,
  SESSION_RENEWAL_MS,
} from "../src/protocol-adapters.ts"

function disposable() {
  return { dispose() {} }
}

function fakeVscode() {
  const registered: any[] = []
  const languages = new Proxy(
    {
      createDiagnosticCollection: () => ({ set() {}, dispose() {} }),
    },
    {
      get(target: any, key: any) {
        if (key in target) return target[key]
        if (String(key).startsWith("register")) {
          return (...args: any[]) => {
            registered.push({ method: key, args })
            return disposable()
          }
        }
      },
    }
  )
  return {
    registered,
    vscode: {
      languages,
      workspace: {
        textDocuments: [] as any[],
        workspaceFolders: [] as any[],
        applyEdit: async () => true,
        fs: { readFile: async () => new Uint8Array() },
        onDidOpenTextDocument: () => disposable(),
        onDidChangeTextDocument: () => disposable(),
        onDidCloseTextDocument: () => disposable(),
      },
      debug: {
        registerDebugAdapterDescriptorFactory: () => disposable(),
        onDidTerminateDebugSession: () => disposable(),
      },
      lm: {
        registerMcpServerDefinitionProvider: () => disposable(),
      },
      window: {
        withProgress: async (_options: any, task: any) =>
          task({ report() {} }, { onCancellationRequested: () => disposable() }),
        showInformationMessage: async () => undefined,
        showWarningMessage: async () => undefined,
        showErrorMessage: async () => undefined,
        showTextDocument: async () => undefined,
      },
      env: { openExternal: async () => true },
      ProgressLocation: { Notification: 15 },
      Disposable: {
        from: (...items: any[]) => ({
          dispose: () => items.forEach((item: any) => item.dispose()),
        }),
      },
      Uri: {
        parse: (value: any) => ({
          value,
          toString: () => value,
        }),
      },
      Range: class {},
      TextEdit: { replace: (range: any, newText: any) => ({ range, newText }) },
      WorkspaceEdit: class {
        set() {}
        createFile() {}
        renameFile() {}
        deleteFile() {}
      },
      Diagnostic: class {},
      EventEmitter: class {
        event = () => disposable()
        fire() {}
        dispose() {}
      },
      DebugAdapterServer: class {},
      DebugAdapterInlineImplementation: class {},
      McpHttpServerDefinition: class {},
      SemanticTokensLegend: class {},
      SemanticTokens: class {},
      SemanticTokensEdits: class {},
      SemanticTokensEdit: class {},
    },
  }
}

test("LSP declarations start a Cognia-owned session and register native Code providers", async () => {
  const { vscode, registered } = fakeVscode()
  const starts: any[] = []
  const startProtocol = async (...args: any[]) => {
    starts.push(args)
    return { capabilityTicket: "ticket" }
  }
  const registration = await registerManagedProtocols(
    vscode,
    {
      protocols: {
        lsp: [
          {
            id: "cognia.acme.language",
            executable: "server",
            transport: "stdio",
            languages: ["typescript"],
          },
        ],
        dap: [] as any[],
        mcp: [] as any[],
      },
    },
    {
      startProtocol,
      requestProtocol: async () => null,
      documentProtocol: async () => null,
      stopProtocol: async () => null,
      onEvent: () => disposable(),
    }
  )
  assert.ok(registered.some((entry: any) => entry.method === "registerHoverProvider"))
  assert.ok(registered.some((entry: any) => entry.method === "registerRenameProvider"))
  assert.ok(registered.some((entry: any) => entry.method === "registerCallHierarchyProvider"))
  assert.equal(starts[0][2], "pro-ide")
  registration.dispose()
})

test("LSP registers only what the server claimed, with the server's trigger characters", async () => {
  const { vscode, registered }: any = fakeVscode()
  const requests: any[] = []
  vscode.Position = class {
    constructor(line: any, character: any) {
      Object.assign(this, { line, character })
    }
  }
  vscode.Hover = class {
    constructor(contents: any, range: any) {
      Object.assign(this, { contents, range })
    }
  }
  vscode.MarkdownString = class {
    declare value: any

    constructor(value: any) {
      this.value = value
    }
  }
  const registration = await registerManagedProtocols(
    vscode,
    {
      protocols: {
        lsp: [{ id: "cognia.acme.language", executable: "server", transport: "stdio" }],
        dap: [] as any[],
        mcp: [] as any[],
      },
    },
    {
      startProtocol: async () => ({
        capabilityTicket: "ticket",
        connection: {
          capabilities: {
            hoverProvider: true,
            completionProvider: { triggerCharacters: [".", ":"], resolveProvider: false },
            renameProvider: false,
          },
        },
      }),
      requestProtocol: async (
        _family: any,
        _server: any,
        _ticket: any,
        method: any,
        payload: any
      ) => {
        requests.push([method, payload])
        return { contents: { kind: "markdown", value: "**hi**" } }
      },
      documentProtocol: async () => null,
      stopProtocol: async () => null,
      onEvent: () => disposable(),
    }
  )
  assert.deepEqual(
    registered.map((entry: any) => entry.method),
    ["registerCompletionItemProvider", "registerHoverProvider"]
  )
  const [completion, hover] = registered
  assert.deepEqual(completion.args.slice(2), [".", ":"])
  assert.equal(completion.args[1].resolveCompletionItem, undefined)
  const answer = await hover.args[1].provideHover(
    { uri: { toString: () => "file:///a.ts" } },
    { line: 1, character: 2 },
    {}
  )
  // A VS Code Hover, not the raw LSP JSON VS Code would silently drop.
  assert.equal(answer.contents[0].value, "**hi**")
  assert.deepEqual(requests.at(-1), [
    "textDocument/hover",
    { textDocument: { uri: "file:///a.ts" }, position: { line: 1, character: 2 } },
  ])
  registration.dispose()
})

test("pull diagnostics: pulled on open and after edits settle, unchanged keeps what is shown", async () => {
  const shown = new Map()
  const collection = {
    set: (uri: any, items: any) => shown.set(uri.toString(), items),
    delete: (uri: any) => shown.delete(uri.toString()),
  }
  const reports = [
    { kind: "full", resultId: "1", items: [{ message: "one" }] },
    { kind: "unchanged", resultId: "1" },
    { kind: "full", resultId: "2", items: [] as any[] },
  ]
  const sent: any[] = []
  const puller = createDiagnosticPuller({
    vscode: { Uri: { parse: (value: any) => ({ toString: () => value }) } },
    convert: { diagnostic: (value: any) => value.message },
    request: async (method: any, params: any) => {
      sent.push([method, params])
      return reports.shift()
    },
    diagnostics: collection,
    server: { identifier: "acme" },
    debounceMs: 5,
  })
  const document = { uri: { toString: () => "file:///a.ts" } }
  await puller.document(document)
  assert.deepEqual(shown.get("file:///a.ts"), ["one"])
  puller.changed(document)
  puller.changed(document)
  await new Promise<any>((resolve: any) => setTimeout(resolve, 30))
  // Two edits, one pull, carrying the last result id; `unchanged` kept "one".
  assert.equal(sent.length, 2)
  assert.deepEqual(sent[1][1], {
    textDocument: { uri: "file:///a.ts" },
    identifier: "acme",
    previousResultId: "1",
  })
  assert.deepEqual(shown.get("file:///a.ts"), ["one"])
  await puller.refreshAll()
  assert.deepEqual(shown.get("file:///a.ts"), [])
  puller.forget(document)
  assert.equal(shown.has("file:///a.ts"), false)
  puller.dispose()
})

test("LSP semantic-token capabilities are projected with the server legend", async () => {
  const { vscode, registered } = fakeVscode()
  const registration = await registerManagedProtocols(
    vscode,
    {
      protocols: {
        lsp: [
          {
            id: "cognia.acme.language",
            executable: "server",
            transport: "stdio",
            languages: ["typescript"],
          },
        ],
        dap: [] as any[],
        mcp: [] as any[],
      },
    },
    {
      startProtocol: async () => ({
        capabilityTicket: "ticket",
        connection: {
          capabilities: {
            semanticTokensProvider: {
              legend: { tokenTypes: ["class"], tokenModifiers: ["declaration"] },
              full: { delta: true },
              range: true,
            },
          },
        },
      }),
      requestProtocol: async () => ({ data: [] as any[] }),
      documentProtocol: async () => null,
      stopProtocol: async () => null,
      onEvent: () => disposable(),
    }
  )
  assert.ok(
    registered.some((entry: any) => entry.method === "registerDocumentSemanticTokensProvider")
  )
  assert.ok(
    registered.some((entry: any) => entry.method === "registerDocumentRangeSemanticTokensProvider")
  )
  registration.dispose()
})

test("DAP and MCP declarations register native surfaces without launching plugin code", async () => {
  const { vscode } = fakeVscode()
  const { broker, calls } = fakeBroker()
  await assert.doesNotReject(
    registerManagedProtocols(
      vscode,
      {
        protocols: {
          lsp: [] as any[],
          dap: [{ id: "cognia.acme.debug" }],
          mcp: [{ id: "cognia.acme.tools" }],
        },
      },
      broker
    )
  )
  assert.deepEqual(calls, [])
})

const server = { id: "cognia.acme.server" }

/** A broker that starts `ticket-1`, `ticket-2`, … and records what it was asked. */
function fakeBroker(overrides: any = {}) {
  const calls: any[] = []
  const listeners = new Set<(event: any) => void>()
  let started = 0
  const record =
    (name: string, answer: (...args: any[]) => any) =>
    async (...args: any[]) => {
      calls.push([name, ...args])
      return answer(...args)
    }
  const broker = {
    startProtocol: record("start", () => {
      started += 1
      return {
        capabilityTicket: `ticket-${started}`,
        sessionId: "session",
        connection: {
          processGeneration: `process-${started}`,
          endpoint: `http://127.0.0.1:${started}/mcp`,
          headers: { Authorization: `Bearer key-${started}` },
        },
      }
    }),
    requestProtocol: record("request", () => null),
    documentProtocol: record("document", () => null),
    renewProtocol: record("renew", () => null),
    stopProtocol: record("stop", () => null),
    onEvent(listener: (event: any) => void) {
      listeners.add(listener)
      return { dispose: () => void listeners.delete(listener) }
    },
    ...overrides,
  }
  return {
    broker,
    calls,
    listeners,
    named: (name: string) => calls.filter(([method]) => method === name),
    ends: (processGeneration: string) => {
      for (const listener of listeners) {
        listener({
          pluginId: "acme",
          providerId: server.id,
          consumerId: "pro-ide",
          event: "state",
          payload: { state: "stopped", processGeneration },
        })
      }
    },
  }
}

/** Registers one MCP server and returns what VS Code would call. */
async function registerMcp(broker: any) {
  const { vscode } = fakeVscode()
  let provider: any
  vscode.lm.registerMcpServerDefinitionProvider = ((_id: string, value: any) => {
    provider = value
    return disposable()
  }) as any
  vscode.McpHttpServerDefinition = function (label: string, uri: any, headers: any) {
    return { label, uri, headers }
  } as any
  const registration = await registerManagedProtocols(
    vscode,
    { protocols: { mcp: [server] } } as any,
    broker
  )
  return { provider, registration }
}

const settle = () => new Promise((resolve) => setImmediate(resolve))

test("a session is renewed for as long as the extension holds it", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] })
  const { vscode } = fakeVscode()
  let factory: any
  vscode.debug.registerDebugAdapterDescriptorFactory = ((_id: string, value: any) => {
    factory = value
    return disposable()
  }) as any
  const { broker, named } = fakeBroker()
  const registration = await registerManagedProtocols(
    vscode,
    { protocols: { lsp: [server], dap: [server], mcp: [server] } } as any,
    broker
  )
  await factory.createDebugAdapterDescriptor({ id: "debug-1" })
  t.mock.timers.tick(SESSION_RENEWAL_MS)
  await settle()
  assert.deepEqual(
    named("renew").map(([, family, , ticket, consumer]) => [family, ticket, consumer]),
    [
      ["lsp", "ticket-1", "pro-ide"],
      ["dap", "ticket-2", "debug-1"],
    ]
  )
  registration.dispose()
  assert.deepEqual(
    named("stop")
      .map(([, family]) => family)
      .sort(),
    ["dap", "lsp"]
  )
  t.mock.timers.tick(10 * SESSION_RENEWAL_MS)
  await settle()
  assert.equal(named("renew").length, 2)
})

test("a renewal goes on after a failed one, and ends with the session", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] })
  const answers = ["Managed IDE broker is not ready", "IDE_PROTOCOL_SESSION_NOT_RUNNING: x"]
  let renewals = 0
  const { broker } = fakeBroker({
    renewProtocol: async () => {
      throw new Error(answers[renewals++])
    },
  })
  const { provider } = await registerMcp(broker)
  await provider.provideMcpServerDefinitions()
  for (let round = 0; round < 5; round += 1) {
    t.mock.timers.tick(SESSION_RENEWAL_MS)
    await settle()
  }
  assert.equal(renewals, 2)
})

test("an MCP server whose process ended gets a new process and its endpoint", async () => {
  const { broker, named, ends, listeners } = fakeBroker()
  const { provider, registration } = await registerMcp(broker)
  const [[definition]] = await Promise.all([
    provider.provideMcpServerDefinitions(),
    provider.provideMcpServerDefinitions(),
  ])
  assert.equal(named("start").length, 1, "callers that ask together share one start")
  assert.equal(String(definition.uri), "http://127.0.0.1:1/mcp")
  assert.equal(
    String((await provider.resolveMcpServerDefinition(definition)).uri),
    "http://127.0.0.1:1/mcp"
  )
  assert.equal(named("start").length, 1)

  ends("process-1")
  await settle()
  const resolved = await provider.resolveMcpServerDefinition(definition)
  assert.equal(String(resolved.uri), "http://127.0.0.1:2/mcp")
  assert.deepEqual(resolved.headers, { Authorization: "Bearer key-2" })
  assert.equal(resolved.label, definition.label)

  ends("process-1")
  await settle()
  await provider.resolveMcpServerDefinition(definition)
  assert.equal(named("start").length, 2, "the late end of the first changes nothing")

  registration.dispose()
  assert.equal(listeners.size, 0)
  await settle()
  assert.deepEqual(
    named("stop").map(([, , , ticket]) => ticket),
    ["ticket-2"]
  )
})

test("an MCP server the Host has ended is started again before it is used", async () => {
  let ended = false
  const { broker, named } = fakeBroker({
    renewProtocol: async () => {
      if (ended) throw new Error("IDE_PROTOCOL_SESSION_NOT_RUNNING: cognia.acme.server")
      return null
    },
  })
  const { provider } = await registerMcp(broker)
  const [definition] = await provider.provideMcpServerDefinitions()
  await provider.resolveMcpServerDefinition(definition)
  assert.equal(named("start").length, 1)
  ended = true
  const resolved = await provider.resolveMcpServerDefinition(definition)
  assert.equal(String(resolved.uri), "http://127.0.0.1:2/mcp")
})

test("a failed MCP start is not kept, and one that is disposed of meanwhile is stopped", async () => {
  let answer!: (value: any) => void
  const starts = [
    () => Promise.reject(new Error("no")),
    () => new Promise((resolve) => (answer = resolve)),
  ]
  const { broker, named } = fakeBroker({ startProtocol: () => starts.shift()!() })
  const { provider, registration } = await registerMcp(broker)
  await assert.rejects(provider.provideMcpServerDefinitions(), /no/)
  const pending = provider.provideMcpServerDefinitions()
  registration.dispose()
  answer({ capabilityTicket: "late", connection: { endpoint: "http://127.0.0.1:9/mcp" } })
  await pending
  await settle()
  assert.deepEqual(
    named("stop").map(([, , , ticket]) => ticket),
    ["late"]
  )
})

test("workspace edits require matching version and content-hash preconditions", async () => {
  const root = await mkdtemp(join(tmpdir(), "cognia-lsp-edit-"))
  const previousRoot = process.env.COGNIA_CS_WORKSPACE
  process.env.COGNIA_CS_WORKSPACE = root
  const file = join(root, "a.ts")
  const text = "const value = 1\n"
  await writeFile(file, text)
  const uri = pathToFileURL(file).toString()
  const { vscode } = fakeVscode()
  vscode.workspace.textDocuments.push({
    uri: { toString: () => uri },
    version: 3,
    getText: () => text,
  })
  let applied = 0
  vscode.workspace.applyEdit = async () => {
    applied += 1
    return true
  }
  try {
    await assert.doesNotReject(
      applyLspWorkspaceEdit(
        vscode,
        {
          edit: {
            changes: {
              [uri]: [
                {
                  range: {
                    start: { line: 0, character: 14 },
                    end: { line: 0, character: 15 },
                  },
                  newText: "2",
                },
              ],
            },
          },
        },
        {
          [uri]: {
            exists: true,
            version: 3,
            contentHash: createHash("sha256").update(text).digest("hex"),
          },
        }
      )
    )
    assert.equal(applied, 1)
    await assert.rejects(
      applyLspWorkspaceEdit(
        vscode,
        { edit: { changes: { [uri]: [] as any[] } } },
        {
          [uri]: {
            exists: true,
            version: 2,
            contentHash: createHash("sha256").update(text).digest("hex"),
          },
        }
      ),
      /IDE_WORKSPACE_EDIT_VERSION_CONFLICT/
    )
    assert.equal(applied, 1)
  } finally {
    if (previousRoot === undefined) delete process.env.COGNIA_CS_WORKSPACE
    else process.env.COGNIA_CS_WORKSPACE = previousRoot
    await rm(root, { recursive: true, force: true })
  }
})

test("workspace edit confinement rejects a symlink escape", async () => {
  const root = await mkdtemp(join(tmpdir(), "cognia-lsp-root-"))
  const outside = await mkdtemp(join(tmpdir(), "cognia-lsp-outside-"))
  const previousRoot = process.env.COGNIA_CS_WORKSPACE
  process.env.COGNIA_CS_WORKSPACE = root
  const outsideFile = join(outside, "secret.ts")
  await writeFile(outsideFile, "secret\n")
  await symlink(outside, join(root, "escape"))
  const uri = pathToFileURL(join(root, "escape", "secret.ts")).toString()
  const { vscode } = fakeVscode()
  try {
    await assert.rejects(
      applyLspWorkspaceEdit(
        vscode,
        { edit: { changes: { [uri]: [] as any[] } } },
        {
          [uri]: {
            exists: true,
            contentHash: createHash("sha256").update("secret\n").digest("hex"),
          },
        }
      ),
      /IDE_PATH_OUTSIDE_WORKSPACE/
    )
  } finally {
    if (previousRoot === undefined) delete process.env.COGNIA_CS_WORKSPACE
    else process.env.COGNIA_CS_WORKSPACE = previousRoot
    await rm(root, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})
