import { formKeySlots } from "./form-key-slots"

it("lists each key a form names once", () => {
  const fields = [
    { ref: "e1", value: "me" },
    { ref: "e2", credentialRef: "password" },
    { ref: "e3", credentialRef: "pin" },
    { ref: "e4", credentialRef: "password" },
    { ref: "e5", credentialRef: "" },
    { ref: "e6", credentialRef: 7 },
    null,
  ]
  expect(formKeySlots({ fields })).toEqual(["password", "pin"])
})

it.each([undefined, {}, { fields: "{{ $trigger.payload.fields }}" }])(
  "finds none in %p",
  (params) => {
    expect(formKeySlots(params)).toEqual([])
  }
)
