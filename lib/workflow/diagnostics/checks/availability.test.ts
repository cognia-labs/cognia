import type { VisualWorkflow, WorkflowNode } from "@cognia/plugin-contract/types/workflow/visual"
import { checkCredentials, checkKindAvailability } from "./availability"

function node(id: string, extra: Partial<WorkflowNode["data"]> = {}): WorkflowNode {
  return {
    id,
    type: "action.connector.send" as WorkflowNode["type"],
    typeVersion: 1,
    position: { x: 0, y: 0 },
    data: { label: id, params: {}, ...extra },
  }
}

function wf(nodes: WorkflowNode[], credentials?: VisualWorkflow["credentials"]): VisualWorkflow {
  return {
    id: "w",
    schemaVersion: 2,
    name: "T",
    createdAt: 0,
    updatedAt: 0,
    nodes,
    edges: [],
    credentials,
    settings: {
      errorPolicy: "stop",
      timeoutMs: 1000,
      concurrency: 1,
      retryDefaults: { attempts: 1, backoff: "fixed", baseMs: 0 },
    },
  }
}

describe("checkCredentials", () => {
  it("returns nothing when a node has no credential refs", () => {
    expect(checkCredentials(wf([node("a")]))).toEqual([])
  })

  it("flags a missing credential and dedupes repeated refs on one node", () => {
    const w = wf([
      node("a", {
        credentialRefs: { key1: "wfcred_aaaaaaaaaaaaaaaa", key2: "wfcred_aaaaaaaaaaaaaaaa" },
      }),
    ])
    const diags = checkCredentials(w)
    expect(diags).toHaveLength(1)
    expect(diags[0]).toMatchObject({ code: "credentialMissing", nodeId: "a" })
  })

  it("flags an HTTP step that signs in without a key", () => {
    const http = (data: Partial<WorkflowNode["data"]>) => {
      const step = node("a", { params: { auth: { type: "bearer" } }, ...data })
      return checkCredentials(
        wf([{ ...step, type: "io.http" }], {
          wfcred_aaaaaaaaaaaaaaaa: { id: "wfcred_aaaaaaaaaaaaaaaa", name: "X" },
        })
      )
    }
    expect(http({})).toEqual([
      expect.objectContaining({ code: "httpKeyMissing", severity: "error", field: "auth" }),
    ])
    expect(http({ credentialRefs: { auth: "wfcred_aaaaaaaaaaaaaaaa" } })).toEqual([])
    expect(http({ params: {} })).toEqual([])
    expect(http({ disabled: true })).toEqual([])
  })

  it("flags a reference to anything but a key of a workflow, declared or not", () => {
    const ref = "keyring:cognia-provider-secrets:main"
    const w = wf([node("a", { credentialRefs: { apiKey: ref } })], {
      [ref]: { id: ref, name: "X" },
    })
    expect(checkCredentials(w)).toEqual([
      expect.objectContaining({
        code: "credentialForeign",
        severity: "error",
        nodeId: "a",
        messageParams: { ref },
      }),
    ])
  })

  it("flags a form field that names a key nobody entered", () => {
    const form = (data: Partial<WorkflowNode["data"]>) =>
      checkCredentials(
        wf(
          [
            {
              ...node("a", {
                params: {
                  fields: [
                    { ref: "e1", value: "me" },
                    { ref: "e2", credentialRef: "password" },
                    { ref: "e3", credentialRef: "pin" },
                  ],
                },
                ...data,
              }),
              type: "action.browser.fillForm",
            },
          ],
          { wfcred_aaaaaaaaaaaaaaaa: { id: "wfcred_aaaaaaaaaaaaaaaa", name: "X" } }
        )
      )
    expect(form({})).toEqual([
      expect.objectContaining({
        code: "formKeyMissing",
        field: "fields",
        messageParams: { slots: "password, pin" },
      }),
    ])
    const bound = "wfcred_aaaaaaaaaaaaaaaa"
    expect(form({ credentialRefs: { password: bound } })).toEqual([
      expect.objectContaining({ messageParams: { slots: "pin" } }),
    ])
    expect(form({ credentialRefs: { password: bound, pin: bound } })).toEqual([])
    expect(form({ disabled: true })).toEqual([])
  })

  it("accepts a credential matched by map key or by id", () => {
    const byKey = wf([node("a", { credentialRefs: { key: "wfcred_aaaaaaaaaaaaaaaa" } })], {
      wfcred_aaaaaaaaaaaaaaaa: { id: "wfcred_aaaaaaaaaaaaaaaa", name: "X" },
    })
    expect(checkCredentials(byKey)).toEqual([])
    const byId = wf([node("a", { credentialRefs: { key: "wfcred_aaaaaaaaaaaaaaaa" } })], {
      slot: { id: "wfcred_aaaaaaaaaaaaaaaa", name: "X" },
    })
    expect(checkCredentials(byId)).toEqual([])
  })
})

describe("checkKindAvailability", () => {
  it("warns only for unavailable kinds", () => {
    const w = wf([node("a")])
    expect(checkKindAvailability(w, () => true)).toEqual([])
    const diags = checkKindAvailability(w, () => false)
    expect(diags[0]).toMatchObject({
      code: "pluginUnavailable",
      nodeId: "a",
      messageParams: { kind: "action.connector.send" },
    })
  })

  it("reports an unavailable retired kind as an error naming the removal version", () => {
    const retired = node("a")
    retired.type = "action.github.runIssueLoop" as WorkflowNode["type"]
    const diags = checkKindAvailability(wf([retired]), () => false)
    expect(diags).toHaveLength(1)
    expect(diags[0]).toMatchObject({
      severity: "error",
      code: "kindRetired",
      nodeId: "a",
      messageParams: {
        kind: "action.github.runIssueLoop",
        removedIn: "0.2.0",
        hasCompatPlugin: "yes",
      },
    })
  })

  it("reports retired ai.council as kindReplaced and ai.ensemble as kindRetired without a compat plugin", () => {
    const council = node("c")
    council.type = "ai.council" as WorkflowNode["type"]
    const ensemble = node("e")
    ensemble.type = "ai.ensemble" as WorkflowNode["type"]
    const diags = checkKindAvailability(wf([council, ensemble]), () => false)
    expect(diags).toHaveLength(2)
    expect(diags[0]).toMatchObject({
      severity: "error",
      code: "kindReplaced",
      nodeId: "c",
      messageParams: { kind: "ai.council", removedIn: "1.0.0", replacedBy: "ai.prompt" },
    })
    expect(diags[1]).toMatchObject({
      severity: "error",
      code: "kindRetired",
      nodeId: "e",
      messageParams: { kind: "ai.ensemble", removedIn: "1.0.0", hasCompatPlugin: "no" },
    })
  })

  it("names the replacement of a retired kind that a built-in kind replaces", () => {
    const retired = node("a")
    retired.type = "knowledge.retrieve" as WorkflowNode["type"]
    const diags = checkKindAvailability(wf([retired]), () => false)
    expect(diags).toHaveLength(1)
    expect(diags[0]).toMatchObject({
      severity: "error",
      code: "kindReplaced",
      nodeId: "a",
      messageParams: {
        kind: "knowledge.retrieve",
        removedIn: "1.0.0",
        replacedBy: "retrieval.search",
      },
    })
  })

  it("stays silent for a retired kind whose compatibility plugin is installed", () => {
    // The compat plugin re-registers the same kind strings, so availability
    // must win — this workflow is not broken and must not be reported as such.
    const retired = node("a")
    retired.type = "action.github.runIssueLoop" as WorkflowNode["type"]
    expect(checkKindAvailability(wf([retired]), () => true)).toEqual([])
  })

  it("reports a node whose version its installed plugin no longer serves", () => {
    const old = node("a")
    old.type = "acme.action.doThing" as WorkflowNode["type"]
    old.typeVersion = 1
    const current = { ...old, id: "b", typeVersion: 2 }
    const diags = checkKindAvailability(
      wf([old, current]),
      () => true,
      (_kind, typeVersion) => typeVersion === 2
    )
    expect(diags).toEqual([
      expect.objectContaining({
        severity: "error",
        code: "pluginVersionUnavailable",
        nodeId: "a",
        messageParams: { kind: "acme.action.doThing", typeVersion: 1 },
      }),
    ])
  })

  it("still warns rather than erroring for an unavailable non-retired plugin kind", () => {
    const third = node("a")
    third.type = "action.acme.doThing" as WorkflowNode["type"]
    const diags = checkKindAvailability(wf([third]), () => false)
    expect(diags[0]).toMatchObject({ severity: "warning", code: "pluginUnavailable" })
  })
})
