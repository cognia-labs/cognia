export {
  DEFAULT_SEMANTIC_TOOL_ROUTING,
  type SemanticToolRoutingSettings,
  type ToolRouteRecord,
} from "@cognia/provider-types/tool-route"

/** Local, keyless default shared by settings-driven preloading and routing. */
export const DEFAULT_SEMANTIC_EMBEDDING = {
  provider: "transformersjs",
  model: "Xenova/all-MiniLM-L6-v2",
} as const

export {
  DEFAULT_AUTO_ROUTING,
  DEFAULT_DIFFICULTY_ROUTING,
  type AutoRoutingSettings,
  type DifficultyRoutingSettings,
} from "@cognia/provider-types/auto-router"
