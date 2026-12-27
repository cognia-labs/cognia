import { strict as assert } from "node:assert"
import { test } from "node:test"

import {
  REASONS,
  blankNonCode,
  blankRustNonCode,
  blankRustTestItems,
  buildBaseline,
  diffAgainstAllowlist,
  findConstructorCalls,
  findFetchCalls,
  findGlobalReferences,
  findRustEgress,
  firstTopLevelArgument,
  isScaffolding,
  isShadowedFetch,
  isTypedParameter,
  keyOf,
  parseTypeScript,
  selectScannableFiles,
  validateAllowlist,
} from "./check-network-egress.mjs"

test("finds a plain fetch call", () => {
  const hits = findFetchCalls("const res = await fetch(url)")
  assert.equal(hits.length, 1)
  assert.equal(hits[0].kind, "fetch")
})

test("ignores a property access that ends in fetch", () => {
  assert.deepEqual(findFetchCalls("await plugin.fetch(url)"), [])
  assert.deepEqual(findFetchCalls("await proxyFetch(url)"), [])
  assert.deepEqual(findFetchCalls("await cloudFetch({ url })"), [])
})

test("finds the global reached through globalThis, window or self", () => {
  // `globalThis.fetch(url)` is the same unmanaged call, and it is the form that
  // survives a search-and-replace away from the bare one.
  for (const receiver of ["globalThis", "window", "self"]) {
    const hits = findFetchCalls(`await ${receiver}.fetch(url, init)`)
    assert.equal(hits.length, 1, receiver)
    assert.equal(hits[0].kind, "fetch")
  }
})

test("ignores method and interface declarations named fetch", () => {
  // The three shapes a naive regex reads as calls.
  assert.deepEqual(findFetchCalls("async fetch(ref: RemoteDocRef): Promise<Doc> {"), [])
  assert.deepEqual(findFetchCalls("  fetch(remote?: string, prune?: boolean): Promise<void>"), [])
  assert.deepEqual(findFetchCalls("  fetch(ctx) {\n    return run(ctx)\n  },"), [])
})

test("still finds a call whose options object looks like a typed parameter list", () => {
  // `{ signal: x }` has exactly the shape of an annotation; only the FIRST
  // top-level argument may decide, or this regresses to a silent miss.
  const hits = findFetchCalls("await fetch(egress.url, { method, signal: init.signal })")
  assert.equal(hits.length, 1)
})

test("firstTopLevelArgument stops at the first depth-0 comma", () => {
  assert.equal(firstTopLevelArgument("url, { a: 1, b: 2 }"), "url")
  assert.equal(firstTopLevelArgument("{ a: 1, b: 2 }"), "{ a: 1, b: 2 }")
  assert.equal(firstTopLevelArgument("ref: Ref, opts: Opts"), "ref: Ref")
})

test("isTypedParameter recognizes annotations and not object properties", () => {
  assert.equal(isTypedParameter("ref: RemoteDocRef"), true)
  assert.equal(isTypedParameter("remote?: string"), true)
  assert.equal(isTypedParameter("url"), false)
  assert.equal(isTypedParameter("{ signal: x }"), false)
})

test("finds WebSocket and EventSource constructors", () => {
  const hits = findConstructorCalls("const ws = new WebSocket(u)\nconst es = new EventSource(v)")
  assert.deepEqual(hits.map((hit) => hit.kind).sort(), ["eventsource", "websocket"])
})

test("finds a constructor reached through a global receiver", () => {
  const hits = findConstructorCalls(
    "const ws = new globalThis.WebSocket(u)\nconst es = new window.EventSource(v)"
  )
  assert.deepEqual(hits.map((hit) => hit.kind).sort(), ["eventsource", "websocket"])
})

test("finds unmanaged Rust clients and explicit opt-outs", () => {
  const hits = findRustEgress("let c = reqwest::Client::new();\nlet d = b.no_proxy().build();")
  assert.deepEqual(hits.map((hit) => hit.kind).sort(), ["no-proxy", "reqwest-client-new"])
})

test("finds raw TCP sockets from std and tokio", () => {
  const hits = findRustEgress(
    [
      "let a = tokio::net::TcpStream::connect(addr).await?;",
      "let b = std::net::TcpStream::connect_timeout(&addr, t)?;",
      "let c = TcpStream::connect ((host, port)).await?;",
      "let d = MyTcpStream::connect(addr);",
      "let e = UdpSocket::connect(addr);",
    ].join("\n")
  )
  assert.deepEqual(
    hits.map((hit) => hit.kind),
    ["tcp-connect", "tcp-connect", "tcp-connect"]
  )
})

test("blankNonCode hides strings and comments but preserves line numbers", () => {
  const source = [
    "// await fetch(a)",
    "/* await fetch(b) */",
    'const t = "await fetch(c)"',
    "await fetch(d)",
  ].join("\n")
  const code = blankNonCode(source)
  assert.equal(code.split("\n").length, 4)
  assert.equal(findFetchCalls(code).length, 1)
})

test("blankNonCode leaves a template literal's interpolation out of reach", () => {
  // A generated-code template that contains `async fetch(request, env)` must
  // not be read as product code.
  const source = "const tpl = `export default {\n  async fetch(request, env) {}\n}`"
  assert.deepEqual(findFetchCalls(blankNonCode(source)), [])
})

test("blankRustTestItems removes inline test scaffolding", () => {
  const source = [
    "fn real() { let c = reqwest::Client::new(); }",
    "#[cfg(test)]",
    "mod tests {",
    "    fn t() { let c = reqwest::Client::new(); }",
    "}",
  ].join("\n")
  assert.equal(findRustEgress(blankRustTestItems(blankRustNonCode(source))).length, 1)
})

test("blankRustTestItems covers test-only fns, extra attributes and out-of-line modules", () => {
  const source = [
    "#[cfg(test)]",
    "#[allow(dead_code)]",
    "pub(super) fn with_test_base_url() -> Client { Client::builder().no_proxy().build() }",
    "#[cfg(test)]",
    "mod tests;",
    "fn real() { builder.no_proxy(); }",
  ].join("\n")
  const hits = findRustEgress(blankRustTestItems(blankRustNonCode(source)))
  assert.equal(hits.length, 1)
  assert.equal(blankRustNonCode(source).split("\n").length, 6)
})

test("blankRustTestItems covers a test module limited to a platform, not one tests share", () => {
  const source = [
    "#[cfg(all(test, unix))]",
    "mod tests { fn t() { reqwest::Client::new(); } }",
    '#[cfg(all(unix, any(target_os = "linux", test)))]',
    "fn real() { reqwest::Client::new(); }",
  ].join("\n")
  assert.equal(findRustEgress(blankRustTestItems(blankRustNonCode(source))).length, 1)
})

test("blankRustNonCode keeps code after a lifetime visible", () => {
  // `'static` used to open a "string" that ran to the next apostrophe, hiding
  // every call in between and breaking the test-module brace count.
  const source = [
    "fn guard() -> MutexGuard<'static, ()> { todo!() }",
    "fn leak() { let c = reqwest::Client::new(); }",
    "// the developer's proxy",
  ].join("\n")
  assert.equal(findRustEgress(blankRustNonCode(source)).length, 1)
  assert.equal(findRustEgress(blankNonCode(source)).length, 0, "the TS blanker is the bug")
})

test("blankRustNonCode blanks char, byte and raw string literals", () => {
  const source = [
    "let open = '{'; let quote = '\\''; let smile = '\\u{1F600}';",
    'let raw = r#"reqwest::Client::new() " still raw"#;',
    'let bytes = br"no_proxy()"; let s = "\\"no_proxy()";',
    "#[cfg(test)]",
    "mod tests { fn t() { Client::new(); } }",
    "fn real() { b.no_proxy(); }",
  ].join("\n")
  const code = blankRustTestItems(blankRustNonCode(source))
  assert.deepEqual(
    findRustEgress(code).map((hit) => hit.kind),
    ["no-proxy"]
  )
})

/** Fetch findings in `source` that resolve to the global. */
function globalFetches(source, file = "x.ts") {
  const parsed = parseTypeScript(file, source)
  return findFetchCalls(blankNonCode(source)).filter((hit) => !isShadowedFetch(parsed, hit.index))
}

test("a fetch parameter, destructured dep or local transport is not the global", () => {
  assert.equal(globalFetches("function a(fetch: F) { return fetch(url) }").length, 0)
  assert.equal(globalFetches("const a = ({ fetch }: Deps) => fetch(url)").length, 0)
  assert.equal(
    globalFetches("async function a() { const fetch: F = make(); await fetch(url, { a }) }").length,
    0
  )
  assert.equal(globalFetches('import { fetch } from "undici"\nfetch(url)').length, 0)
  assert.equal(globalFetches("for (const fetch of fetchers) fetch(url)").length, 0)
})

test("a shadow in another scope does not hide the global call", () => {
  const source = "function a(fetch: F) { return fetch(x) }\nfunction b() { return fetch(y) }"
  assert.equal(globalFetches(source).length, 1)
})

test("an alias of the global is still the global", () => {
  assert.equal(globalFetches("const fetch = globalThis.fetch\nfetch(url)").length, 1)
  assert.equal(globalFetches("function a(fetch = window.fetch) { fetch(url) }").length, 1)
  assert.equal(globalFetches("function a() { return globalThis.fetch(url) }", "x.tsx").length, 1)
})

const handedOn = (source) =>
  findGlobalReferences(parseTypeScript("lib/x.ts", source)).map((hit) => hit.kind)

test("a global handed on under another name is an egress", () => {
  assert.deepEqual(
    handedOn(
      "const Socket = (globalThis as { WebSocket?: new (u: string) => S }).WebSocket\nnew Socket(url)"
    ),
    ["websocket"]
  )
  assert.deepEqual(handedOn("const Source = EventSource\nnew Source(url)"), ["eventsource"])
  assert.deepEqual(handedOn("const send = deps.fetchImpl ?? fetch"), ["fetch"])
  assert.deepEqual(handedOn("function load(url: string, send: typeof fetch = fetch) {}"), ["fetch"])
  assert.deepEqual(handedOn("this.send = globalThis.fetch.bind(globalThis)"), ["fetch"])
  assert.deepEqual(handedOn("await (deps.fetch ?? fetch)(url)"), ["fetch"])
  assert.deepEqual(handedOn("open({ fetch })"), ["fetch"])
})

test("types, probes, constants and a caller's own transport are not handed-on globals", () => {
  for (const source of [
    "let send: typeof fetch",
    'if (typeof WebSocket === "undefined") return',
    "if (!globalThis.fetch) return",
    "socket.readyState === WebSocket.OPEN",
    "globalThis.fetch = instrumented",
    "const { fetch } = deps\nopen({ fetch })",
    "const send = deps.fetch ?? this.fetch",
    "await fetch(url)",
    "new WebSocket(url)",
  ]) {
    assert.deepEqual(handedOn(source), [], source)
  }
})

test("isScaffolding excludes tests, stories, mocks and integration dirs", () => {
  assert.equal(isScaffolding("lib/network/proxy-fetch.test.ts"), true)
  assert.equal(isScaffolding("components/a/b.stories.tsx"), true)
  assert.equal(isScaffolding("lib/__mocks__/thing.ts"), true)
  assert.equal(isScaffolding("crates/cognia-gateway/tests/phase2.rs"), true)
  assert.equal(isScaffolding("crates/cognia-gateway/benches/e2e.rs"), true)
  assert.equal(isScaffolding("lib/network/proxy-fetch.ts"), false)
})

test("keyOf is file+kind, not line — an edit above an exception must not fail the build", () => {
  assert.equal(keyOf({ file: "a.ts", line: 10, kind: "fetch" }), "a.ts::fetch")
  assert.equal(keyOf({ file: "a.ts", line: 99, kind: "fetch" }), "a.ts::fetch")
})

test("validateAllowlist requires a known reason and a real note", () => {
  const errors = validateAllowlist({
    exceptions: [{ file: "a.ts", kind: "fetch", reason: "because", note: "short" }],
  })
  assert.ok(errors.some((error) => error.includes("reason")))
  assert.ok(errors.some((error) => error.includes("note")))
})

test("validateAllowlist rejects wildcards and directory prefixes", () => {
  for (const file of ["lib/**", "lib/*.ts", "lib/network/"]) {
    const errors = validateAllowlist({
      exceptions: [
        { file, kind: "fetch", reason: "loopback", note: "a sufficiently long explanation" },
      ],
    })
    assert.ok(
      errors.some((error) => error.includes("wildcards")),
      `expected ${file} to be rejected`
    )
  }
})

test("validateAllowlist rejects duplicates", () => {
  const entry = { file: "a.ts", kind: "fetch", reason: "loopback", note: "a long enough reason" }
  const errors = validateAllowlist({ exceptions: [entry, { ...entry }] })
  assert.ok(errors.some((error) => error.includes("duplicate")))
})

test("validateAllowlist accepts a well-formed entry", () => {
  assert.deepEqual(
    validateAllowlist({
      exceptions: [
        {
          file: "lib/network/proxy-fetch.ts",
          kind: "fetch",
          count: 1,
          reason: "transport-impl",
          note: "The browser arm of the transport itself.",
        },
      ],
    }),
    []
  )
})

test("every reason in the vocabulary is documented as a constant", () => {
  assert.ok(REASONS.has("loopback"))
  assert.ok(REASONS.has("transport-impl"))
  assert.ok(!REASONS.has("legacy"))
})

test("diff reports unlisted findings and stale exceptions", () => {
  const allowlist = {
    exceptions: [
      { file: "old.ts", kind: "fetch", reason: "loopback", note: "a long enough reason" },
    ],
  }
  const { unlisted, stale } = diffAgainstAllowlist(
    [{ file: "new.ts", line: 3, kind: "fetch" }],
    allowlist
  )
  assert.deepEqual(
    unlisted.map((finding) => finding.file),
    ["new.ts"]
  )
  // A stale exception silently re-opens the next bare call in that file.
  assert.deepEqual(stale, ["old.ts::fetch"])
})

test("one more site of a listed kind is reported, and so is one fewer", () => {
  const entry = { file: "a.ts", kind: "fetch", reason: "loopback", note: "a long enough reason" }
  const sites = [3, 9].map((line) => ({ file: "a.ts", line, kind: "fetch" }))
  const diff = (count) => diffAgainstAllowlist(sites, { exceptions: [{ ...entry, count }] })
  assert.deepEqual(diff(2), { unlisted: [], stale: [], miscounted: [] })
  assert.deepEqual(diff(1).miscounted, [{ key: "a.ts::fetch", count: 1, lines: [3, 9] }])
  assert.equal(diff(3).miscounted.length, 1)
})

test("a rewritten baseline keeps what was reviewed and marks what was not", () => {
  const entry = { file: "a.ts", kind: "fetch", reason: "loopback", note: "a long enough reason" }
  const { exceptions } = buildBaseline(
    [
      { file: "a.ts", line: 1, kind: "fetch" },
      { file: "a.ts", line: 2, kind: "fetch" },
      { file: "b.ts", line: 1, kind: "fetch" },
    ],
    {
      exceptions: [
        { ...entry, count: 1 },
        { ...entry, file: "gone.ts", count: 1 },
      ],
    }
  )
  assert.deepEqual(exceptions[0], { ...entry, count: 2 })
  assert.equal(exceptions.length, 2)
  assert.match(validateAllowlist({ exceptions }).join(), /b\.ts::fetch: `reason`/)
})

test("selectScannableFiles drops a tracked file that is no longer on disk", () => {
  // `git ls-files` lists a deletion until it is staged. Opening one threw
  // ENOENT out of collectFindings, so the gate crashed rather than reporting —
  // and while it crashed it said nothing at all about the 20 unmanaged call
  // sites in the files that DO exist.
  const gone = "components/plugins/detail/plugin-detail-logs.tsx"
  const kept = "lib/collab/client.ts"
  const files = selectScannableFiles([kept, gone, ""], [".ts", ".tsx"], (f) => f !== gone)
  assert.deepEqual(files, [kept])
})

test("selectScannableFiles still applies the extension and scaffolding filters", () => {
  const files = selectScannableFiles(
    ["lib/a.ts", "lib/a.test.ts", "lib/a.md", "  lib/b.ts  "],
    [".ts"],
    () => true
  )
  assert.deepEqual(files, ["lib/a.ts", "lib/b.ts"])
})

test("global destructuring, interpolation and regular expressions preserve executable calls", () => {
  for (const code of [
    "const {fetch}=globalThis; fetch(url)",
    "const value=`ok ${fetch(url)}`",
    "const pattern=/['\\\"]/; fetch(url)",
  ]) {
    assert.equal(globalFetches(code).length, 1, code)
  }
  assert.equal(globalFetches("const {fetch}=deps; fetch(url)").length, 0)
})
