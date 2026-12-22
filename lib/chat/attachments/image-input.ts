import type { ExternalAgentCapabilityLevel } from "@cognia/agent-config-types/external-agent-capability"

/**
 * Whether the images (and video) staged for a conversation will reach its
 * model, and why not (`useComposerImageInput` decides it).
 */
export type ComposerImageInput =
  | { accepted: true }
  | { accepted: false; reason: "agent-no-images"; agentName: string | null }
  | {
      accepted: false
      reason: "model-no-vision"
      modelName: string
      /** The external agent running the model; `null` on the built-in lane. */
      agentName: string | null
    }
  | { accepted: false; reason: "host-outdated"; agentName: string | null }

const ACCEPTED: ComposerImageInput = Object.freeze({ accepted: true })

/** The external lane's verdict from what is known now. Pure, for the hook. */
export function externalImageInputVerdict(input: {
  agentName: string | null
  /** The turn runs on a paired Host's agent. */
  hostLane: boolean
  /** That Host takes images on a turn. */
  hostTakesImages: boolean
  /** The agent's `images` capability level, when known. */
  agentImages: ExternalAgentCapabilityLevel | undefined
  /** The running model's vision, when reported. */
  modelVision: boolean | undefined
  modelName: string | undefined
}): ComposerImageInput {
  const { agentName } = input
  if (input.hostLane && !input.hostTakesImages) {
    return { accepted: false, reason: "host-outdated", agentName }
  }
  if (input.agentImages === "unsupported") {
    return { accepted: false, reason: "agent-no-images", agentName }
  }
  if (input.modelVision === false && input.modelName) {
    return { accepted: false, reason: "model-no-vision", modelName: input.modelName, agentName }
  }
  return ACCEPTED
}
