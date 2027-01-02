// Semantic visual states. The renderer ONLY knows these; the pet runtime ONLY
// produces these. A new skin fills the same state slots with zero changes to
// what drives them (ADR-0273: the pet conversation and the activity tray).
// See `components/pet/pet-renderer.tsx`.

/** The looping/resting visual state the pet is in. */
export type PetVisualState =
  | "idle" // default breathing loop
  | "thinking" // a turn of the pet conversation, or other work, is running
  | "waiting" // something needs you: an approval, a question, an answer
  | "review" // finished work is waiting to be seen (unread)
  | "happy" // something the person cares about just went well
  | "error" // work failed
  | "sleeping" // do not disturb
  | "greeting" // the pet was just summoned
  | "interacting" // the person is touching the pet

/** One-shot animations that play once then return to the resting state. */
export type PetOneShot =
  | "wave"
  | "happy"
  | "petted"
  | "tickle"
  // tap flourishes by body zone (`lib/pet/interaction/hit-zones.ts`)
  | "surprised"
  | "love"
  // impact squash + dust after a throw settles (pet figure)
  | "land"
