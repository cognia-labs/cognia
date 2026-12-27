import assert from "node:assert/strict"
import test from "node:test"

import {
  candidatesFor,
  parseRustWireTypes,
  renameWire,
  rustWireSource,
  wireSourceDrift,
} from "./wire-source-fields.mjs"

const typesOf = (sources) => {
  const byName = new Map()
  for (const [file, source] of Object.entries(sources))
    for (const type of parseRustWireTypes(source, file))
      byName.set(type.name, [...(byName.get(type.name) ?? []), type])
  return byName
}

const ISSUE = `
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Issue {
    pub base_url: String,
    pub counts: HashMap<String, Vec<(u32, u32)>>,
    #[serde(rename = "type")]
    pub(crate) kind: Kind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub invitation_kind: Option<&'static str>,
    #[serde(skip)]
    pub local: PathBuf,
    #[serde(skip_deserializing)]
    pub written: bool,
}
`

const contract = (extra) => ({
  type: "object",
  "x-cognia-wire-source": "crates/cognia-rpc/src/issue.rs Issue",
  additionalProperties: false,
  required: ["baseUrl", "counts", "type", "written"],
  properties: { baseUrl: {}, counts: {}, type: {}, invitationKind: {}, written: {} },
  ...extra,
})

test("fields carry their serialized name and whether serde may leave them out", () => {
  const [type] = parseRustWireTypes(ISSUE, "a.rs")
  assert.deepEqual(type.fields, [
    { wire: "baseUrl", omittable: false },
    { wire: "counts", omittable: false },
    { wire: "type", omittable: false },
    { wire: "invitationKind", omittable: true },
    { wire: "written", omittable: false },
  ])
})

test("renameWire follows serde's styles for fields and variants", () => {
  assert.equal(renameWire("expires_at_ms", "camelCase"), "expiresAtMs")
  assert.equal(renameWire("ChatCopilot", "camelCase"), "chatCopilot")
  assert.equal(renameWire("RemoteBranch", "kebab-case"), "remote-branch")
  assert.equal(renameWire("RemoteBranch", "snake_case"), "remote_branch")
  assert.equal(renameWire("RemoteBranch", "lowercase"), "remotebranch")
  assert.equal(renameWire("expires_at", undefined), "expires_at")
})

test("a field the strict contract does not list is drift", () => {
  const types = typesOf({ "crates/cognia-rpc/src/issue.rs": ISSUE })
  assert.deepEqual(wireSourceDrift({ Issue: contract() }, types), [])
  const { invitationKind: _left, ...properties } = contract().properties
  const [drift] = wireSourceDrift({ Issue: contract({ properties }) }, types)
  assert.equal(drift.kind, "response-schema-drift")
  assert.match(drift.detail, /does not allow `invitationKind`/)
  // An open contract delivers a field it does not know.
  assert.deepEqual(
    wireSourceDrift({ Issue: contract({ properties, additionalProperties: true }) }, types),
    []
  )
  // The arm removes this one on purpose.
  assert.deepEqual(
    wireSourceDrift(
      { Issue: contract({ properties, "x-cognia-wire-omits": ["invitationKind"] }) },
      types
    ),
    []
  )
})

test("requiring a field serde may leave out is drift", () => {
  const types = typesOf({ "crates/cognia-rpc/src/issue.rs": ISSUE })
  const [drift] = wireSourceDrift(
    { Issue: contract({ required: ["baseUrl", "invitationKind"] }) },
    types
  )
  assert.match(drift.detail, /requires `invitationKind`/)
})

test("an enum value the contract does not list is drift", () => {
  const types = typesOf({
    "crates/cognia-automation/src/permission.rs": `
      #[serde(rename_all = "camelCase")]
      pub enum Surface { Workflow, #[serde(rename = "box")] Sandbox, ChatCopilot }`,
  })
  const surface = (values) => ({
    type: "string",
    "x-cognia-wire-source": "cognia_automation::permission::Surface",
    enum: values,
  })
  assert.deepEqual(wireSourceDrift({ S: surface(["workflow", "box", "chatCopilot"]) }, types), [])
  const [drift] = wireSourceDrift({ S: surface(["workflow", "box"]) }, types)
  assert.match(drift.detail, /"chatCopilot"/)
})

test("a type whose wire form is not spelled out field by field is left alone", () => {
  const types = typesOf({
    "crates/cognia-rpc/src/issue.rs": `
      #[serde(tag = "status")]
      pub enum Issue { Ok { path: String }, Missing }
      pub struct Flat { #[serde(flatten)] inner: Inner }`,
  })
  assert.deepEqual(wireSourceDrift({ Issue: contract() }, types), [])
  assert.equal(types.get("Flat")[0].opaque, true)
})

test("a contract that names a type nothing defines is reported", () => {
  const source = (text) => ({ X: contract({ "x-cognia-wire-source": text }) })
  assert.equal(
    wireSourceDrift(source("companion_api::commands::Moved"), new Map())[0].kind,
    "wire-source-unresolved"
  )
  // Hand-built JSON names only its file; a TypeScript source is not ours to read.
  assert.deepEqual(wireSourceDrift(source("crates/cognia-rpc/src/list.rs"), new Map()), [])
  assert.deepEqual(wireSourceDrift(source("lib/sync/types.ts SyncDelta"), new Map()), [])
  assert.deepEqual(
    wireSourceDrift(source("cognia_signaling_core::proto::RoomDescriptor"), new Map()),
    []
  )
  // Another type of the same pinned crate has no test that holds it yet.
  assert.equal(
    wireSourceDrift(source("cognia_signaling_core::proto::SubscribeProof"), new Map())[0].kind,
    "wire-source-unresolved"
  )
})

test("the named crate decides between two types of the same name", () => {
  const types = typesOf({
    "crates/cognia-rpc/src/issue.rs": ISSUE,
    "crates/other/src/issue.rs": "pub struct Issue { pub unrelated: u8 }",
  })
  const hinted = rustWireSource({ "x-cognia-wire-source": "cognia_rpc::issue::Issue (note)" }, "X")
  assert.deepEqual(
    candidatesFor(hinted, types).map((type) => type.file),
    ["crates/cognia-rpc/src/issue.rs"]
  )
  assert.equal(candidatesFor({ type: "Issue", hint: "companion_api" }, types).length, 2)
})
