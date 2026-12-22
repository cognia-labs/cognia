// A message something else put into the pet conversation (ADR-0273 §10).

/** What delivered it. `id` is a plugin id, a workflow id or a chat session id. */
export interface PetDeliverySource {
  kind: "plugin" | "workflow" | "agent"
  id: string
  /** Its name when it delivered. */
  name: string
}

/** As stored in `metadata.petDelivery` and drawn, verbatim, as a source card. */
export interface PetDelivery {
  source: PetDeliverySource
  text: string
  title?: string
  /** An http(s) address the card links to. */
  link?: string
  /** The text was longer than a delivery may be. */
  truncated?: boolean
}

/** A source the person stopped. */
export interface PetStoppedSource {
  /** `<kind>:<id>`. */
  key: string
  name: string
}
