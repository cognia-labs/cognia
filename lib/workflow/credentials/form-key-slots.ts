/**
 * The keys an `action.browser.fillForm` step types: a field names one with
 * `credentialRef`, which is a slot of the step's `credentialRefs`.
 */
export function formKeySlots(params: unknown): string[] {
  const fields = (params as { fields?: unknown } | undefined)?.fields
  if (!Array.isArray(fields)) return []
  const slots = fields.map((field) => (field as { credentialRef?: unknown } | null)?.credentialRef)
  return [
    ...new Set(slots.filter((slot): slot is string => typeof slot === "string" && slot !== "")),
  ]
}
