import { registerNodeExecutor } from "../registry"
import { PASSTHROUGH_TRIGGER_KINDS } from "../shared/executor-support"
import { runTriggerPassthrough } from "./passthrough"

for (const kind of PASSTHROUGH_TRIGGER_KINDS) {
  registerNodeExecutor({ kind, typeVersion: 1, execute: runTriggerPassthrough })
}
