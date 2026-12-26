import { strict as assert } from "node:assert"
import { test } from "node:test"
import { buildFlags, planeOutputSchema, standaloneSchema } from "./gen-cli-api-index.mjs"

test("nested and circular component refs stay self-contained", () => {
  const schema=standaloneSchema({$ref:"#/components/schemas/A"},{components:{schemas:{A:{type:"object",properties:{next:{$ref:"#/components/schemas/A"},child:{$ref:"#/components/schemas/B"}}},B:{type:"string"}}}})
  assert.equal(schema.$ref,"#/$defs/A")
  assert.equal(schema.$defs.A.properties.next.$ref,"#/$defs/A")
  assert.equal(schema.$defs.B.type,"string")
})
test("a schema that refers back into its own request body carries that definition along", () => {
  const at="#/paths/~1internal~1_rpc~1media/post/requestBody/content/application~1json/schema/$defs/__schema0"
  const body={
    type:"object",
    properties:{params:{type:"object",additionalProperties:{$ref:at}}},
    $defs:{__schema0:{anyOf:[{type:"string"},{type:"array",items:{$ref:at}}]}},
  }
  const spec={paths:{"/internal/_rpc/media":{post:{requestBody:{content:{"application/json":{schema:body}}}}}}}
  const schema=standaloneSchema(body,spec)
  assert.equal(schema.properties.params.additionalProperties.$ref,"#/$defs/__schema0")
  assert.equal(schema.$defs.__schema0.anyOf[1].items.$ref,"#/$defs/__schema0")
  assert.doesNotMatch(JSON.stringify(schema),/#\/paths\//)
})
test("two definitions that share a name keep both, and a reference to nothing fails", () => {
  const spec={a:{$defs:{X:{type:"string"}}},b:{$defs:{X:{type:"integer"}}}}
  const schema=standaloneSchema({properties:{a:{$ref:"#/a/$defs/X"},b:{$ref:"#/b/$defs/X"}}},spec)
  const of=(field)=>schema.$defs[schema.properties[field].$ref.slice("#/$defs/".length)]
  assert.equal(of("a").type,"string")
  assert.equal(of("b").type,"integer")
  assert.throws(()=>standaloneSchema({$ref:"#/components/schemas/Gone"},{}),/unresolved schema reference/)
  assert.throws(()=>standaloneSchema({$ref:"other.yaml#/X"},{}),/unsupported schema reference/)
})
test("body intent keys and global transport keys have distinct flags", () => {
  const shape=buildFlags({type:"object",properties:{idempotencyKey:{type:"string"},timeout:{type:"integer"},muted:{type:["boolean","null"]}}})
  assert.equal(shape.flags.find(flag=>flag.name==="idempotencyKey").flag,"body-idempotency-key")
  assert.equal(shape.flags.find(flag=>flag.name==="timeout").flag,"")
  assert.equal(shape.flags.find(flag=>flag.name==="muted").nullable,true)
})
test("the device plane checks results against the service contract the Host serves it", () => {
  const typed={type:"object",required:["ok"],properties:{ok:{type:"boolean"}}}
  assert.deepEqual(planeOutputSchema({outputSchema:typed},{outputSchema:{}}),typed)
  // A device-only command keeps what its own spec says.
  assert.deepEqual(planeOutputSchema(undefined,{outputSchema:{type:"string"}}),{type:"string"})
  assert.deepEqual(planeOutputSchema({outputSchema:{}},{outputSchema:{type:"string"}}),{type:"string"})
})
